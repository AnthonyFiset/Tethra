//! The key of a shell's marks on its way: from the app into the command that
//! starts a shell on a host, and back in what that shell prints.
//!
//! The SSH server is the one of the other tests. Here it has real shells, on
//! terminals of this machine, with a home and a tmux of their own.

use std::path::{Path, PathBuf};
use std::time::Duration;

use platform::{LocalPty, ShellSpec};
use platform_desktop::DesktopLocalPty;
use uuid::Uuid;

use super::session_end_tests::LIMIT;
use super::test_server::TestServer;
use super::{PtyOpenResult, SessionManager};
use crate::model::{PtySize, ShellIntegration};
use crate::terminal::{KeyCutter, MarkKey, ShellMark, ShellMarkParser};

const NAME: &str = "tethra-ab12cd34";

/// Where the programs of the host are.
const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";

/// The program, or `None` (said out loud) on a machine without it.
fn installed(name: &str) -> Option<PathBuf> {
    let found = PATH.split(':').map(|dir| Path::new(dir).join(name));
    let found = found.into_iter().find(|path| path.is_file());
    if found.is_none() {
        let required = std::env::var_os("TETHRA_REQUIRE_SHELLS").is_some_and(|value| value == "1");
        assert!(
            !required,
            "{name} is not installed and TETHRA_REQUIRE_SHELLS=1"
        );
        eprintln!("skipped: {name} is not installed");
    }
    found
}

/// A host whose login shell is `shell`.
struct ShellHost {
    server: TestServer,
    manager: SessionManager,
    host_id: Uuid,
    home: String,
    shell: PathBuf,
}

impl ShellHost {
    async fn start(shell: PathBuf) -> Self {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let home = manager.exec(host_id, "printf %s \"$HOME\"").await;
        let home = String::from_utf8(home.expect("ask for the home").stdout).expect("a path");
        // A shell reports its directory with symlinks resolved.
        let home = std::fs::canonicalize(home).expect("the home");
        let home = home.to_str().expect("a path").to_owned();
        // Without a start-up file zsh asks a new user what to put in one.
        for file in [".zshrc", ".bash_profile"] {
            std::fs::write(Path::new(&home).join(file), "PS1='ready> '\n").expect("a file");
        }
        // Ubuntu's zshrc runs compinit unless this is set, and asks a question
        // when a completion directory is writable by others. That question
        // blocks the prompt and eats the first character typed at it. The
        // file is where zshrc says to set it: a login shell reads .zshenv
        // before that.
        std::fs::write(Path::new(&home).join(".zshenv"), "skip_global_compinit=1\n")
            .expect("a file");
        Self {
            server,
            manager,
            host_id,
            home,
            shell,
        }
    }

    /// Open a terminal, and say what the command that starts its shell is.
    async fn open(&self, name: Option<&str>) -> (PtyOpenResult, String) {
        let before = self.server.seen().commands().await.len();
        let size = PtySize::new(80, 24);
        let opened = self.manager.open_pty_named(self.host_id, size, name).await;
        let asked = async {
            loop {
                if let Some(command) = self.server.seen().commands().await.get(before) {
                    return command.clone();
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let command = tokio::time::timeout(LIMIT, asked).await;
        (opened.expect("open"), command.expect("a command"))
    }

    /// Run `command` on a terminal, as the host does: what it prints goes to
    /// the client, and what the client types goes to it. The client is `work`,
    /// and the terminal ends with it.
    async fn serve<T>(&self, command: &str, work: impl Future<Output = T>) -> T {
        let place = |name: &str, value: &str| format!("{name}={value}");
        let spec = ShellSpec {
            program: "/usr/bin/env".into(),
            args: vec![
                "-i".into(),
                place("HOME", &self.home),
                place("TMPDIR", &self.home),
                place("TMUX_TMPDIR", &self.home),
                place("SHELL", self.shell.to_str().expect("a path")),
                place("PATH", PATH),
                place("TERM", "xterm-256color"),
                place("BASH_SILENCE_DEPRECATION_WARNING", "1"),
                // The same switch as .zshenv, for a shell that does not read it.
                place("skip_global_compinit", "1"),
                "/bin/sh".into(),
                "-c".into(),
                command.into(),
            ],
            cwd: Some(PathBuf::from(&self.home)),
            env: Vec::new(),
        };
        let terminal = self.server.terminal().await;
        let mut typed = self.server.seen().typed().await.len();
        let (mut shell, mut printed) = DesktopLocalPty
            .spawn(spec, platform::PtySize::new(80, 24))
            .expect("a terminal of this machine");
        let host = async {
            loop {
                tokio::select! {
                    output = printed.recv() => match output {
                        Some(output) => terminal.print(output.to_vec()).await,
                        None => std::future::pending().await,
                    },
                    () = tokio::time::sleep(Duration::from_millis(5)) => {
                        let all = self.server.seen().typed().await;
                        if all.len() > typed {
                            shell.write(&all[typed..]).expect("type");
                            typed = all.len();
                        }
                    }
                }
            }
        };
        tokio::select! {
            done = work => done,
            () = host => unreachable!("the host serves until the client is done"),
        }
    }

    /// tmux on the host. What it printed.
    async fn tmux(&self, arguments: &str) -> String {
        let command = format!(
            "PATH={PATH} TMUX_TMPDIR='{}' tmux -L tethra {arguments}",
            self.home
        );
        let done = self.manager.exec(self.host_id, &command).await;
        String::from_utf8(done.expect("run tmux").stdout).expect("text")
    }
}

impl Drop for ShellHost {
    fn drop(&mut self) {
        // The server ends with the test, passed or not.
        let _ = std::process::Command::new("tmux")
            .args(["-L", "tethra", "kill-server"])
            .env("PATH", PATH)
            .env("TMUX_TMPDIR", &self.home)
            .env_remove("TMUX")
            .output();
    }
}

/// What the app reads from a terminal.
pub(super) struct Reader {
    marks: ShellMarkParser,
    key: Option<KeyCutter>,
    seen: Vec<ShellMark>,
    /// The output as the window gets it.
    shown: Vec<u8>,
}

impl Reader {
    pub(super) fn new(key: Option<&MarkKey>) -> Self {
        Self {
            marks: ShellMarkParser::with_key(key.cloned()),
            key: key.map(KeyCutter::new),
            seen: Vec::new(),
            shown: Vec::new(),
        }
    }

    /// Read on until `told` finds what it looks for in the marks that came
    /// after the first `from`.
    async fn until<T>(
        &mut self,
        pty: &mut PtyOpenResult,
        from: usize,
        told: impl Fn(&[ShellMark]) -> Option<T>,
    ) -> T {
        loop {
            if let Some(found) = told(&self.seen[from..]) {
                return found;
            }
            let more = tokio::time::timeout(LIMIT, pty.output.recv()).await;
            let Ok(Some(more)) = more else {
                let text = String::from_utf8_lossy(&self.shown).replace('\u{1b}', "ESC");
                panic!("{:?} after:\n{text}", self.seen);
            };
            let shown = &mut self.shown;
            match &mut self.key {
                Some(key) => key.push(&more, |piece| shown.extend_from_slice(piece)),
                None => shown.extend_from_slice(&more),
            }
            self.seen.extend(self.marks.push(&more));
        }
    }

    /// Wait for the first prompt: where it says the shell is.
    pub(super) async fn prompt(&mut self, pty: &mut PtyOpenResult) -> (String, bool) {
        self.until(pty, 0, directory).await
    }

    /// Type a line at the prompt and read on until the next one: the command
    /// that the marks told, and where they say the shell is afterwards.
    pub(super) async fn run(
        &mut self,
        pty: &mut PtyOpenResult,
        line: &str,
    ) -> (Option<String>, (String, bool)) {
        let from = self.seen.len();
        let typed = format!("{line}\r");
        pty.handle.write(typed.as_bytes()).await.expect("type");
        self.until(pty, from, |marks| {
            let started = marks.iter().position(is_start)?;
            let ShellMark::OutputStart { command } = &marks[started] else {
                return None;
            };
            let ended = marks[started..].iter().position(is_end)?;
            let cwd = directory(&marks[started + ended..])?;
            Some((command.as_ref().map(|line| line.text.clone()), cwd))
        })
        .await
    }
}

fn is_start(mark: &ShellMark) -> bool {
    matches!(mark, ShellMark::OutputStart { .. })
}

fn is_end(mark: &ShellMark) -> bool {
    matches!(mark, ShellMark::CommandEnd { .. })
}

/// The first directory that `marks` tell, and whether it is verified.
fn directory(marks: &[ShellMark]) -> Option<(String, bool)> {
    marks.iter().find_map(|mark| match mark {
        ShellMark::Cwd { path, verified, .. } => Some((path.clone(), *verified)),
        _ => None,
    })
}

async fn a_shell_says_what_it_runs_and_proves_it(shell: &str) {
    let Some(shell) = installed(shell) else {
        return;
    };
    let host = ShellHost::start(shell).await;
    let (mut pty, command) = host.open(None).await;
    let secret = pty.secret.take().expect("a secret");
    assert!(command.contains(secret.mark_key().expose()));

    let mut reader = Reader::new(Some(secret.mark_key()));
    let client = async {
        reader.prompt(&mut pty).await;
        let line = "mkdir 'a dir; 100%' && cd 'a dir; 100%' && echo $((6*7))";
        let (told, cwd) = reader.run(&mut pty, line).await;
        assert_eq!(told.as_deref(), Some(line));
        let there = format!("{}/a dir; 100%", host.home);
        assert_eq!(cwd, (there, true));
    };
    host.serve(&command, client).await;
    let shown = String::from_utf8_lossy(&reader.shown);
    assert!(!shown.contains(secret.mark_key().expose()));
    assert!(reader.marks.is_verified());
}

#[tokio::test]
async fn zsh_on_a_host_says_what_it_runs_and_proves_it() {
    a_shell_says_what_it_runs_and_proves_it("zsh").await;
}

#[tokio::test]
async fn bash_on_a_host_says_what_it_runs_and_proves_it() {
    a_shell_says_what_it_runs_and_proves_it("bash").await;
}

/// The command of every terminal has a key of its own, whether a shell is
/// there for it or not. The one in a tmux session keeps the key it began with.
#[tokio::test]
async fn a_tmux_session_keeps_its_key_and_tells_it() {
    let (Some(shell), Some(_)) = (installed("zsh"), installed("tmux")) else {
        return;
    };
    let host = ShellHost::start(shell).await;
    let question = format!("show-options -qv -t '={NAME}:' @tethra_k");
    let mut first = None;
    for visit in 0..2 {
        let (mut pty, command) = host.open(Some(NAME)).await;
        let given = pty.secret.take().expect("a secret");
        let client = async {
            // tmux sends none of a pane's marks when it draws the pane anew.
            let up = tokio::time::timeout(LIMIT, pty.output.recv()).await;
            up.expect("in time").expect("the tab opens");
            let mut kept = String::new();
            while first.is_none() && kept.trim().is_empty() {
                kept = host.tmux(&question).await;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let kept = host.tmux(&question).await;
            let kept = crate::terminal::SessionSecret::from_hex(kept.trim()).expect("a key");
            if visit == 0 {
                assert_eq!(kept, given);
                first = Some(kept.clone());
            } else {
                assert_ne!(kept, given);
                assert_eq!(Some(&kept), first.as_ref());
            }

            let mut reader = Reader::new(Some(kept.mark_key()));
            let line = format!("echo visit-{visit}");
            let (told, cwd) = reader.run(&mut pty, &line).await;
            assert_eq!(told, Some(line));
            assert_eq!(cwd, (host.home.clone(), true));
        };
        host.serve(&command, client).await;
        assert_eq!(
            host.tmux("list-sessions -F '#{session_name}'").await.trim(),
            NAME
        );
    }
}

/// A host whose shells get no hooks has nothing to sign with a key.
#[tokio::test]
async fn a_host_without_hooks_is_sent_no_key() {
    let server = TestServer::start().await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    let mut host = super::HostStore::get(&*hosts, host_id)
        .await
        .expect("the host");
    host.shell_integration = ShellIntegration::Disabled;
    hosts.insert(host).await;
    for name in [None, Some(NAME)] {
        let size = PtySize::new(80, 24);
        let opened = manager.open_pty_named(host_id, size, name).await;
        assert!(opened.expect("open").secret.is_none(), "{name:?}");
    }
    // The terminal without a name is a plain shell, and no command.
    let commands = server.seen().commands_once(1).await;
    assert!(commands.iter().all(|one| !one.contains("MARK_KEY")));
}

/// The row between two commands is asked for with the shell's start.
#[tokio::test]
async fn a_host_is_asked_for_the_empty_row() {
    for row in [false, true] {
        let server = TestServer::start().await;
        let (manager, host_id, _hosts) = server.client_and_hosts().await;
        for name in [None, Some(NAME)] {
            let size = PtySize::new(80, 24);
            let opened = manager
                .open_pty_spaced(host_id, size, name, row, None)
                .await;
            opened.expect("open");
        }
        let mut shells = 0;
        for command in server.seen().commands_once(2).await {
            // Its quotes are written as numbers, and one for tmux stands in
            // quotes of its own. The line is several quoted words: a word
            // may end between a quote and the row, and the shell joins them
            // with an empty IFS.
            let plain = command
                .replace("' '", "")
                .replace("\\047", "")
                .replace(['\'', '\\'], "");
            let pieces = plain.split("TETHRA_PROMPT_ROW=").skip(1);
            // The hook has one of its own, for a shell in its place.
            for piece in pieces.filter(|piece| !piece.starts_with('2')) {
                let asked = piece.starts_with(if row { '1' } else { '0' });
                assert!(asked, "{row}: {command}");
                shells += 1;
            }
        }
        assert!(shells >= 2, "{shells}");
    }
}
