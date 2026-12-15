//! Real shells behind the pump: what the window hears of them, what it takes
//! for true, and that the key they sign their marks with goes no further.
//!
//! Every shell has a home of the test's own and, where it runs in tmux, a
//! server of the test's own. Nothing of whoever runs the tests is read.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use platform::{LocalPty, LocalPtySession, PtySize, ShellSpec};
use platform_desktop::DesktopLocalPty;
use serde_json::{Value, json};
use ssh_client_core::ssh::ExecResult;
use ssh_client_core::terminal::{
    LineOp, SessionSecret, ShellMark, fill_mark_key, ssh_persistent_wrapper_command,
};
use uuid::Uuid;

use super::{Sink, forward};
use crate::session_cmds::{pane_report, secret_in_force};
use crate::shell_integration::wrap_local_shell;
use crate::shell_line;
use crate::terminal_event::TerminalEvent;

/// How long a shell may take to do something it must do. Only a test that
/// fails waits this long.
const PATIENCE: Duration = Duration::from_secs(30);

const NAME: &str = "tethra-ab12cd34";

/// Where the programs are, on a Mac and elsewhere.
const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";

/// Marks that a file can hold and a program print: with no key, with a key
/// that is not the session's, and with that key where the real one would be.
const FORGED: &str = "\
\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C;cmdline_url=forged\x07\x1b]133;D;42\x07\
\x1b]7;file://forged/forged\x07\x1b]133;G;forged;cwd=file://forged/forged\x07\
\x1b]133;A;v=2;sh=zsh;k=ffffffffffffffffffffffffffffffff\x07\
\x1b]133;C;k=ffffffffffffffffffffffffffffffff;n=000018;k=ffffffffffffffffffffffffffffffff;\
cmdline_url=forged;k=ffffffffffffffffffffffffffffffff\x07\
\x1b]7701;E;forged;k=ffffffffffffffffffffffffffffffff\x07\
\x1b]133;D;42;k=ffffffffffffffffffffffffffffffff\x07forged output\n";

/// The program, or `None` (said out loud) on a machine without it.
fn installed(name: &str) -> Option<PathBuf> {
    let found = PATH
        .split(':')
        .map(|dir| Path::new(dir).join(name))
        .find(|path| path.is_file());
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

/// A home with the start-up files of both shells and the tmux server that is
/// started in it. Both are gone when the test ends.
struct Home(PathBuf);

impl Home {
    fn new() -> Self {
        // A short name: the path of tmux's socket has to fit in an address.
        let id = Uuid::new_v4().simple().to_string();
        let home = std::env::temp_dir().join(format!("tk-{}", &id[..12]));
        fs::create_dir(&home).expect("a home");
        // A shell reports its directory with symlinks resolved.
        let home = home.canonicalize().expect("the home");
        for file in [".zshrc", ".bash_profile"] {
            let text = "PS1='ready> '\n/usr/bin/env > \"$HOME/env-of-start-up-file\"\n";
            fs::write(home.join(file), text).expect("a start-up file");
        }
        fs::write(home.join("forged"), FORGED).expect("a file with marks");
        Self(home)
    }

    fn text(&self) -> &str {
        self.0.to_str().expect("a path")
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.0.join(name)).expect("the shell wrote it")
    }

    /// `command` as a host with this home runs it.
    fn host(&self, shell: &Path, command: &str) -> ShellSpec {
        let home = self.text();
        let mut args = vec!["-i".to_owned()];
        args.extend([
            format!("HOME={home}"),
            format!("TMPDIR={home}"),
            format!("TMUX_TMPDIR={home}"),
            format!("SHELL={}", shell.display()),
            format!("PATH={PATH}"),
            "TERM=xterm-256color".into(),
            "BASH_SILENCE_DEPRECATION_WARNING=1".into(),
            // Ubuntu's zshrc runs compinit, and asks a question when a
            // completion directory is writable by others. The question blocks
            // the prompt. The variable is how that file says to leave it out.
            "skip_global_compinit=1".into(),
        ]);
        args.extend(["/bin/sh", "-c", command].map(str::to_owned));
        ShellSpec {
            program: "/usr/bin/env".into(),
            args,
            cwd: Some(self.0.clone()),
            env: Vec::new(),
        }
    }

    /// Run `command` there without a terminal and return what it printed.
    fn run(&self, shell: &Path, command: &str) -> Vec<u8> {
        let spec = self.host(shell, command);
        let done = Command::new(spec.program).args(spec.args).output();
        done.expect("run a command").stdout
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        self.run(Path::new("/bin/sh"), "tmux -L tethra kill-server 2>&1");
        // A shell that is on its way out may write its history in between.
        for _ in 0..50 {
            if fs::remove_dir_all(&self.0).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// What the window got: the output, and every other event.
#[derive(Default)]
struct Shown {
    output: Vec<u8>,
    events: Vec<Value>,
}

#[derive(Clone, Default)]
struct Window(Arc<Mutex<Shown>>, Option<Arc<shell_line::Registration>>);

impl Sink for Window {
    fn is_native(&self) -> bool {
        false
    }

    fn feed_native(&mut self, _data: &[u8]) {}

    fn native_mark(&mut self, _mark: &ShellMark) {}

    fn emit(&mut self, event: TerminalEvent) {
        use base64::Engine;
        if let Some(line) = &self.1 {
            line.heard(&event);
        }
        let mut shown = self.0.lock().expect("the window");
        let event = serde_json::to_value(event).expect("it can be sent");
        if event["kind"] == "data" {
            let data = event["data"].as_str().expect("text");
            let data = base64::engine::general_purpose::STANDARD.decode(data);
            shown.output.extend(data.expect("base64"));
        } else {
            shown.events.push(event);
        }
    }

    fn is_shown_in(&self, _window: &str) -> Option<bool> {
        Some(true)
    }
}

/// A terminal as the app has it: a shell, the pump, and the window.
struct Tab {
    id: Uuid,
    shell: Box<dyn LocalPtySession>,
    window: Window,
}

impl Tab {
    /// Start `spec`, find out which secret its shell has, and only then read
    /// what it prints.
    async fn open(spec: ShellSpec, secret: impl Future<Output = Option<SessionSecret>>) -> Self {
        let (mut shell, output) = DesktopLocalPty
            .spawn(spec, PtySize::new(120, 30))
            .expect("a terminal");
        let end = shell.take_end();
        let secret = secret.await;
        let key = secret.as_ref().map(|secret| secret.mark_key().clone());
        let id = Uuid::now_v7();
        let line = secret.map(|secret| Arc::new(shell_line::Registration::new(id, secret)));
        let window = Window(Arc::default(), line);
        tokio::spawn(forward(id, output, end, key, window.clone(), None));
        Self { id, shell, window }
    }

    fn events(&self) -> Vec<Value> {
        self.window.0.lock().expect("the window").events.clone()
    }

    fn output(&self) -> String {
        let shown = self.window.0.lock().expect("the window");
        String::from_utf8_lossy(&shown.output).into_owned()
    }

    /// Wait until `told` finds what it looks for in the events after the first
    /// `from`.
    async fn until<T>(&self, from: usize, told: impl Fn(&[Value]) -> Option<T>) -> T {
        let started = Instant::now();
        loop {
            let events = self.events();
            if let Some(found) = told(&events[from..]) {
                return found;
            }
            let shown = self.output().replace('\u{1b}', "ESC");
            assert!(started.elapsed() < PATIENCE, "{events:#?} after:\n{shown}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn write(&mut self, text: &str) {
        self.shell.write(text.as_bytes()).expect("type");
    }

    /// The first prompt: where the window hears that the shell is. The first
    /// signed mark makes the pump believe the shell, and that one is behind
    /// the OSC 7 that says the same to every other terminal.
    async fn prompt(&self, signed: bool) -> Value {
        let is_it = |event: &&Value| event["kind"] == "cwd" && event["verified"] == signed;
        self.until(0, |events| events.iter().find(is_it).cloned())
            .await
    }

    /// Wait until tmux has drawn the pane. Before that nothing can be typed
    /// into it.
    async fn pane(&self) {
        let started = Instant::now();
        while !self.output().contains("ready>") {
            assert!(started.elapsed() < PATIENCE, "{}", self.output());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Type a line at the prompt and wait for the next one. The events from
    /// the start of the command to the directory of that prompt.
    async fn run(&mut self, line: &str) -> Vec<Value> {
        let from = self.events().len();
        self.write(&format!("{line}\r"));
        self.until(from, |events| {
            let start = events.iter().position(|event| is(event, "outputStart"))?;
            let end = events.iter().rposition(|event| is(event, "commandEnd"))?;
            let cwd = events[end..].iter().position(|one| one["kind"] == "cwd")?;
            (start < end).then(|| events[start..=end + cwd].to_vec())
        })
        .await
    }
}

fn is(event: &Value, phase: &str) -> bool {
    event["kind"] == "block" && event["phase"] == phase
}

fn first(events: &[Value], kind: &str) -> Option<Value> {
    events.iter().find(|event| event["kind"] == kind).cloned()
}

/// The text of the command that started, and whether all of it is there.
fn command(events: &[Value]) -> (Option<&str>, bool) {
    let command = &events[0]["command"];
    let flaws = ["truncated", "partial", "late"];
    let whole = flaws.iter().all(|flaw| command[flaw] == false);
    (command["text"].as_str(), whole)
}

/// What a shell that signs says it ran. From any other the window hears
/// nothing that it could show for the command.
fn told(line: &str, signed: bool) -> (Option<&str>, bool) {
    (signed.then_some(line), signed)
}

fn exit_code(events: &[Value]) -> &Value {
    let end = events.iter().find(|event| is(event, "commandEnd"));
    &end.expect("the command ended")["exit_code"]
}

fn directory(event: &Value) -> (&str, bool) {
    let path = event["path"].as_str().expect("a path");
    (path, event["verified"] == true)
}

/// No part of the secret that would help anybody is in `text`.
fn assert_holds_no_key(text: &str, digits: &str, place: &str) {
    for half in digits.as_bytes().chunks(16) {
        let half = std::str::from_utf8(half).expect("digits");
        assert!(!text.contains(half), "{place} holds a part of the key");
    }
}

/// Run the test `name` again in a process of its own, with a home of its own:
/// the app reads the environment of its process, and the shell inherits it.
/// Returns whether this is that process.
fn in_a_process_of_its_own(name: &str, shell: &Path) -> bool {
    const RUNS: &str = "IN_A_PROCESS_OF_ITS_OWN";
    if std::env::var_os(RUNS).is_some() {
        return true;
    }
    let home = Home::new();
    let run = Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            &format!("output_pump::shells::{name}"),
            "--nocapture",
        ])
        .env_clear()
        .env("HOME", &home.0)
        .env("TMPDIR", &home.0)
        .env("PATH", PATH)
        .env("SHELL", shell)
        // For the system's own start-up files: no session is saved, no notice
        // printed and no question asked.
        .env("SHELL_SESSIONS_DISABLE", "1")
        .env("BASH_SILENCE_DEPRECATION_WARNING", "1")
        .env("skip_global_compinit", "1")
        .env(RUNS, "1")
        .output()
        .expect("run this test again");
    let report = String::from_utf8_lossy(&run.stdout);
    assert!(
        run.status.success() && report.contains(" 1 passed"),
        "{report}{}",
        String::from_utf8_lossy(&run.stderr)
    );
    false
}

/// A local tab as `open_local_terminal` starts it.
async fn a_local_tab(test: &str, shell: &str) {
    let Some(shell) = installed(shell) else {
        return;
    };
    if !in_a_process_of_its_own(test, &shell) {
        return;
    }
    let home = std::env::var("HOME").expect("a home");
    let read = |name: &str| fs::read_to_string(Path::new(&home).join(name)).expect("a file");

    let mut spec = DesktopLocalPty.default_shell().expect("a shell");
    assert_eq!(spec.program, shell);
    spec.args = vec!["-l".into()];
    spec.cwd = Some(home.clone().into());
    let spec = wrap_local_shell(spec, true);
    let secret = SessionSecret::in_environment(&spec.env).expect("a secret");
    let own = spec.env.iter().find(|(name, _)| name == "TETHRA_MARK_KEY");
    let digits = own.expect("the variable").1.clone();

    let mut tab = Tab::open(spec, std::future::ready(Some(secret))).await;
    let at_home = tab.prompt(true).await;
    assert_eq!(directory(&at_home), (&*home, true));
    let prompt = tab.until(0, |events| first(events, "block")).await;
    assert_eq!(prompt["integration"]["version"], 2, "{prompt}");

    let line = r#"echo "one;two 100%" \\ 'three' | cat; true"#;
    let events = tab.run(line).await;
    assert_eq!(command(&events), told(line, true));
    assert_eq!(*exit_code(&events), json!(0));

    let line = "mkdir 'a dir; 100% é' && cd 'a dir; 100% é' && false";
    let events = tab.run(line).await;
    assert_eq!(command(&events), told(line, true));
    assert_eq!(*exit_code(&events), json!(1));
    let there = format!("{home}/a dir; 100% é");
    assert_eq!(directory(&events[events.len() - 1]), (&*there, true));

    // What a file holds is output and nothing else, marks included.
    let line = "cat ../forged";
    let events = tab.run(line).await;
    let text = events
        .iter()
        .map(Value::to_string)
        .collect::<String>()
        .replace(line, "");
    assert_eq!(command(&events), told(line, true));
    assert_eq!(*exit_code(&events), json!(0));
    assert!(!text.contains("forged"), "{events:#?}");
    for phase in ["outputStart", "commandEnd"] {
        let count = events.iter().filter(|event| is(event, phase)).count();
        assert_eq!(count, 1, "{events:#?}");
    }
    assert!(tab.output().contains("forged output"));

    // No program gets the key, not even one of the start-up files.
    tab.run("/usr/bin/env > ../env-of-child; sh -c env > ../env-of-grandchild")
        .await;
    for name in ["env-of-start-up-file", "env-of-child", "env-of-grandchild"] {
        let env = read(name);
        assert!(env.contains("TERM_PROGRAM=Tethra"), "{name}: {env}");
        assert!(!env.contains("MARK_KEY"), "{name}: {env}");
        assert_holds_no_key(&env, &digits, name);
    }

    tab.write("exit 3\r");
    let closed = tab.until(0, |events| first(events, "closed")).await;
    assert_eq!(closed["end"]["status"], 3, "{closed}");
    assert_holds_no_key(&tab.output(), &digits, "the output");
    let events = tab
        .events()
        .iter()
        .map(Value::to_string)
        .collect::<String>();
    assert_holds_no_key(&events, &digits, "an event");
}

#[tokio::test]
async fn a_local_zsh_says_what_it_runs_and_proves_it() {
    a_local_tab("a_local_zsh_says_what_it_runs_and_proves_it", "zsh").await;
}

#[tokio::test]
async fn a_local_bash_says_what_it_runs_and_proves_it() {
    a_local_tab("a_local_bash_says_what_it_runs_and_proves_it", "bash").await;
}

/// Open the tab of the tmux session on a host with this home, as
/// `open_terminal` does. Returns the secret in its command as well.
async fn tab_on_host(home: &Home, shell: &Path) -> (Tab, SessionSecret) {
    let wrapper = ssh_persistent_wrapper_command(NAME);
    let given = SessionSecret::generate().expect("random bytes");
    let command = fill_mark_key(&wrapper, Some(&given));
    assert_ne!(*command, wrapper, "there is a place for the secret");
    let report = pane_report(Some(NAME), |script, _limit| async move {
        Ok(ExecResult {
            stdout: home.run(shell, &script),
            stderr: Vec::new(),
            exit_code: 0,
        })
    });
    let offered = Some(given.clone());
    let secret = async { secret_in_force(report.await, offered) };
    (Tab::open(home.host(shell, &command), secret).await, given)
}

/// The tab of a tmux session is closed and opened again, as after a restart of
/// the app. The shell in it still signs with the key it got when the session
/// was made, and the host is the only one that knows it.
async fn a_tab_that_comes_back(shell: &str) {
    let (Some(shell), Some(_)) = (installed(shell), installed("tmux")) else {
        return;
    };
    let home = Home::new();
    let mut secrets = Vec::new();
    for line in ["echo first-visit", "echo second-visit", "cd /; echo third"] {
        let (mut tab, given) = tab_on_host(&home, &shell).await;
        tab.pane().await;
        let events = tab.run(line).await;
        assert_eq!(command(&events), told(line, true));
        assert_eq!(*exit_code(&events), json!(0));
        let there = if line.starts_with("cd /") {
            "/"
        } else {
            home.text()
        };
        let cwd = &events[events.len() - 1];
        assert_eq!(directory(cwd), (there, true));
        secrets.push(given);
        // Everybody on the host can read the command lines of all processes,
        // and one that waits for the tab to end would show its own all along.
        let processes = home.run(&shell, "ps -A -ww -o args=");
        let processes = String::from_utf8_lossy(&processes);
        assert!(processes.contains(NAME), "{processes}");
        for secret in &secrets {
            let key = secret.mark_key().expose();
            assert_holds_no_key(&processes, key, "a command line");
            assert_holds_no_key(&tab.output(), key, "the output");
        }
        tokio::task::spawn_blocking(move || tab.shell.close().expect("close"))
            .await
            .expect("closed");
    }
    // It was one session all the time.
    let sessions = home.run(&shell, "tmux -L tethra list-sessions -F '#{session_name}'");
    assert_eq!(String::from_utf8_lossy(&sessions).trim(), NAME);
    let first = secrets[0].mark_key().expose();
    // Nor is the key in the environment that the shell's programs get, or in
    // the one that tmux gives to the next pane.
    let env = home.read("env-of-start-up-file");
    assert!(!env.contains("MARK_KEY"), "{env}");
    assert_holds_no_key(&env, first, "a start-up file");
    for scope in ["-g", &format!("-t ={NAME}")] {
        let env = home.run(&shell, &format!("tmux -L tethra show-environment {scope}"));
        let env = String::from_utf8_lossy(&env);
        assert!(!env.is_empty() && !env.contains("MARK_KEY"), "{env}");
        assert_holds_no_key(&env, first, "tmux");
    }
}

#[tokio::test]
async fn a_zsh_in_tmux_is_believed_again_when_its_tab_comes_back() {
    a_tab_that_comes_back("zsh").await;
}

#[tokio::test]
async fn a_bash_in_tmux_is_believed_again_when_its_tab_comes_back() {
    a_tab_that_comes_back("bash").await;
}

/// The app asks a shell what there is to complete and has it put one of that
/// on the line, also after the tab was closed and opened again: the shell still
/// listens to the token it got when the session was made.
#[tokio::test]
async fn a_zsh_in_tmux_is_asked_what_there_is_to_complete() {
    let (Some(shell), Some(_)) = (installed("zsh"), installed("tmux")) else {
        return;
    };
    let home = Home::new();
    let rc = "autoload -Uz compinit && compinit -u -D\nPS1='ready> '\n";
    fs::write(home.0.join(".zshrc"), rc).expect("a start-up file");
    for name in ["first.txt", "first one.txt"] {
        fs::write(home.0.join(name), "").expect("a file");
    }
    for comes_back in [false, true] {
        let (mut tab, _) = tab_on_host(&home, &shell).await;
        tab.pane().await;
        if comes_back {
            // The pane can still show the prompt it had. What this shell
            // offers is said with its own prompt. That prompt can already
            // have been heard by the time the old text is on screen; only
            // a screen that has not said so yet cannot be asked.
            let heard = tab.events().iter().any(|event| {
                event["kind"] == "lineReport"
                    && event["body"]
                        .as_str()
                        .is_some_and(|body| body.starts_with("I;"))
            });
            if !heard {
                assert!(shell_line::ask(tab.id, LineOp::Complete).is_none());
            }
        }
        let from = tab.events().len();
        tab.run("true").await;
        tab.until(from, |events| {
            let end = events.iter().rposition(|one| is(one, "commandEnd"))?;
            events[end..]
                .iter()
                .find(|one| is(one, "commandStart"))
                .cloned()
        })
        .await;

        let answer = async |tab: &mut Tab, op| {
            let asked = shell_line::ask(tab.id, op).expect("the shell reads its line");
            let from = tab.events().len();
            tab.shell.write(&asked).expect("ask");
            let report = |one: &Value| {
                let body = one["body"].as_str()?.strip_prefix("C;")?;
                Some(body.to_owned())
            };
            tab.until(from, |events| events.iter().find_map(report))
                .await
        };
        tab.write("cat fir");
        let said = answer(&mut tab, LineOp::Complete).await;
        let (line, mut names) = ("2;4;9;9;cat first;", ["first one.txt;", "first.txt;"]);
        if comes_back {
            // It was run before, in the same session.
            names.reverse();
        }
        assert!(said.starts_with(line), "{said}");
        let at = names.map(|name| said[line.len()..].find(name));
        assert!(at[0].is_some() && at[0] < at[1], "{said}");
        let said = answer(&mut tab, LineOp::Choose(if comes_back { 1 } else { 2 })).await;
        assert!(said.starts_with("1;4;14;14;cat first.txt "), "{said}");

        // Nobody else reads the token: not once the line is entered.
        shell_line::typed(tab.id, b"\r");
        assert!(shell_line::ask(tab.id, LineOp::Complete).is_none());
        let output = tab.output();
        assert!(!output.contains("7701~"), "{output}");
        tab.write("\r");
        tokio::task::spawn_blocking(move || tab.shell.close().expect("close"))
            .await
            .expect("closed");
    }
}

/// A session that release 0.5.1 made. Its shell has that release's hook, which
/// signs nothing, and no secret is kept. It stays, and it works as it did.
#[tokio::test]
async fn a_session_older_than_the_key_works_as_before() {
    const HOOK: &str =
        include_str!("../../../../../crates/core/tests/support/v0_5_1/integration.zsh");
    let (Some(shell), Some(_)) = (installed("zsh"), installed("tmux")) else {
        return;
    };
    let home = Home::new();
    fs::write(home.0.join("hook"), HOOK).expect("the old hook");
    let rc = "source ~/hook\nPS1='ready> '\n";
    fs::write(home.0.join(".zshrc"), rc).expect("a start-up file");
    let make = format!(
        "tmux -L tethra -f /dev/null new-session -d -x 120 -y 30 -c ~ -s {NAME} '{} -l -i' \\; \
         set-option -g allow-passthrough on \\; set-option -t {NAME} @tethra_iv 4",
        shell.display()
    );
    home.run(&shell, &make);

    let (mut tab, _) = tab_on_host(&home, &shell).await;
    tab.pane().await;
    for (line, status) in [("echo old", 0), ("false", 1)] {
        let events = tab.run(line).await;
        assert_eq!(command(&events), (None, false));
        assert_eq!(*exit_code(&events), json!(status));
        let cwd = &events[events.len() - 1];
        assert_eq!(directory(cwd), (home.text(), false));
    }
    assert!(tab.output().contains("old"));
}
