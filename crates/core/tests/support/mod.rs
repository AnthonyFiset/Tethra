//! Real shells for tests: interactive zsh and bash on a real pty.
//!
//! A [`Lab`] starts one shell the way the app starts a local one (same hook
//! text, same launch arguments) but with nothing of the machine it runs on:
//! the environment is cleared, HOME is a temporary directory, and tmux, when
//! asked for, is a private server whose socket lives in that directory. The
//! developer's dotfiles, history and tmux servers are never touched.
//!
//! Waiting is by prompt mark, never by sleeping: [`Lab::run_line`] returns
//! once the shell has drawn its next prompt.
//!
//! A shell that is not installed makes [`Lab::start`] print `skipped: ...`
//! and return `None`; with `TETHRA_REQUIRE_SHELLS=1` it panics instead, so a
//! machine that is supposed to have them cannot pass by skipping.
//!
//! Only one lab exists at a time, across all test threads: drop one before
//! starting the next on the same thread, or the second start waits for ever.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use platform::{LocalPty, LocalPtySession, PtySize, ShellSpec};
use platform_desktop::DesktopLocalPty;
use ssh_client_core::terminal::{
    BASH_INTEGRATION, ZSH_INTEGRATION, ssh_persistent_wrapper_command,
};

/// Terminal size of every lab.
pub const COLS: u16 = 100;
pub const ROWS: u16 = 24;

/// How long a prompt may take before the test gives up.
const PROMPT_TIMEOUT: Duration = Duration::from_secs(10);

/// Label of the lab's tmux socket. Together with a private `TMUX_TMPDIR` it
/// keeps every lab on a server of its own; it is never the app's `tethra`.
const TMUX_LABEL: &str = "tethra-sh";
const TMUX_SESSION: &str = "lab";

/// Where tmux is looked for.
const TMUX_DIRS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

/// Labs run one at a time: a loaded machine is the main source of flaky
/// terminal timing.
static SERIAL: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Zsh,
    Bash,
}

impl Shell {
    pub const ALL: [Shell; 2] = [Shell::Zsh, Shell::Bash];

    pub fn name(self) -> &'static str {
        match self {
            Shell::Zsh => "zsh",
            Shell::Bash => "bash",
        }
    }

    /// The prompt the lab's rc file sets, as it appears on screen.
    pub fn prompt(self) -> &'static str {
        match self {
            Shell::Zsh => "zp% ",
            Shell::Bash => "bp$ ",
        }
    }
}

/// Where the shell runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// On the pty itself, as in a local tab or an SSH tab without tmux.
    Direct,
    /// In a pane of a tmux server configured like the app's persistent tabs.
    Tmux,
}

impl Place {
    pub const ALL: [Place; 2] = [Place::Direct, Place::Tmux];
}

/// The integration scripts a lab shell loads.
#[derive(Debug, Clone, Copy)]
pub struct Hooks {
    pub zsh: &'static str,
    pub bash: &'static str,
}

impl Hooks {
    /// What this build ships.
    pub const CURRENT: Hooks = Hooks {
        zsh: ZSH_INTEGRATION,
        bash: BASH_INTEGRATION,
    };

    /// The hooks of release 0.5.1, kept verbatim. Shells started by that
    /// release keep running them inside tmux sessions that outlive an update,
    /// and their exit cleanup erased command output: they are the positive
    /// control for the checks in this module.
    pub const V0_5_1: Hooks = Hooks {
        zsh: include_str!("v0_5_1/integration.zsh"),
        bash: include_str!("v0_5_1/integration.bash"),
    };
}

/// One OSC 133 or OSC 7 string found in the output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    /// The text between `ESC ]` and the terminator, for example `133;D;0`.
    pub body: String,
    /// Offsets of the whole sequence in the bytes it was found in.
    pub start: usize,
    pub end: usize,
}

impl Mark {
    fn is(&self, kind: &str) -> bool {
        self.body == kind || self.body.starts_with(&format!("{kind};"))
    }
}

/// Everything the terminal received between a typed line and the next prompt.
#[derive(Debug, Clone)]
pub struct Turn {
    pub bytes: Vec<u8>,
    pub marks: Vec<Mark>,
    /// Time from the write of the line to the arrival of the prompt mark.
    pub prompt_after: Duration,
}

impl Turn {
    /// The first mark of one kind: `133;A`, `133;C`, `133;D`, `133;G`, `7`.
    pub fn mark(&self, kind: &str) -> Option<&Mark> {
        self.marks.iter().find(|mark| mark.is(kind))
    }

    /// The kinds of the OSC 133 marks in order, for example `CDAB`.
    pub fn sequence(&self) -> String {
        self.marks
            .iter()
            .filter_map(|mark| mark.body.strip_prefix("133;"))
            .filter_map(|rest| rest.chars().next())
            .collect()
    }

    /// The exit status the shell reported for the command of this turn.
    pub fn exit_status(&self) -> Option<i32> {
        self.mark("133;D")?
            .body
            .strip_prefix("133;D;")?
            .parse()
            .ok()
    }

    /// The branch the shell reported at the prompt; empty when it reported
    /// none or an empty one.
    pub fn branch(&self) -> String {
        self.mark("133;G")
            .and_then(|mark| mark.body.strip_prefix("133;G;"))
            .map(|rest| rest.split(';').next().unwrap_or_default().to_owned())
            .unwrap_or_default()
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    /// What the shell and its hooks wrote on their own between the end of a
    /// command's output and the prompt mark. `last_output` is the tail of the
    /// program's output as the terminal receives it (`\r\n` for a newline).
    pub fn after_output(&self, last_output: &[u8]) -> &[u8] {
        let prompt = self.prompt_mark();
        let before = &self.bytes[..prompt.start];
        let at = rfind(before, last_output).unwrap_or_else(|| {
            panic!(
                "output tail {} is not in the turn:\n{}",
                show(last_output),
                show(&self.bytes)
            )
        });
        &before[at + last_output.len()..]
    }

    /// As [`Turn::after_output`], for a command whose output does not end in
    /// bytes the test knows (the shell adds a line about a killed job) or
    /// that wrote nothing: everything after the last line feed, or after the
    /// mark that starts the command's output if that comes later.
    pub fn after_last_line(&self) -> &[u8] {
        let prompt = self.prompt_mark();
        let before = &self.bytes[..prompt.start];
        let line_end = before
            .iter()
            .rposition(|&byte| byte == b'\n')
            .map_or(0, |at| at + 1);
        let output_start = self
            .marks
            .iter()
            .filter(|mark| mark.is("133;C") && mark.end <= prompt.start)
            .map(|mark| mark.end)
            .next_back()
            .unwrap_or(0);
        &before[line_end.max(output_start)..]
    }

    fn prompt_mark(&self) -> &Mark {
        self.mark("133;A").expect("a turn ends with a prompt mark")
    }
}

/// A tmux pane the lab's shell does not run in: see [`Lab::pane_elsewhere`].
#[derive(Debug, Clone)]
pub struct OtherPane {
    /// What `TMUX` is inside the pane: socket path, server pid, session.
    pub tmux: String,
    /// What `TMUX_PANE` is inside the pane.
    pub id: String,
}

pub struct Lab {
    shell: Shell,
    place: Place,
    root: PathBuf,
    tmux: Option<PathBuf>,
    session: Option<Box<dyn LocalPtySession>>,
    output: mpsc::Receiver<Vec<u8>>,
    seen: Vec<u8>,
    // Dropped after the fields above: the directory goes when the shell is
    // gone, and the next lab starts only then.
    _dir: tempfile::TempDir,
    _serial: MutexGuard<'static, ()>,
}

impl Lab {
    /// A shell with the hooks this build ships, at its first prompt.
    pub fn start(shell: Shell, place: Place) -> Option<Lab> {
        Lab::start_with(shell, place, Hooks::CURRENT)
    }

    pub fn start_with(shell: Shell, place: Place, hooks: Hooks) -> Option<Lab> {
        let program = installed(shell.name(), &["/bin", "/usr/bin", "/usr/local/bin"])?;
        let tmux = match place {
            Place::Direct => None,
            Place::Tmux => Some(installed("tmux", &TMUX_DIRS)?),
        };
        let serial = SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let dir = tempfile::tempdir().expect("temp dir");
        // The shell reports its directory with symlinks resolved.
        let root = dir.path().canonicalize().expect("temp dir path");
        let home = root.join("home");
        let bin = root.join("bin");
        fs::create_dir_all(&home).expect("lab home");
        fs::create_dir_all(&bin).expect("lab bin");

        let mut path = format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", bin.display());
        if let Some(dir) = tmux.as_deref().and_then(Path::parent) {
            path.push_str(&format!(":{}", dir.display()));
        }
        let mut env = vec![
            ("HOME", home.display().to_string()),
            ("PATH", path),
            ("TERM", "xterm-256color".to_owned()),
            ("LANG", "en_US.UTF-8".to_owned()),
            ("TMUX_TMPDIR", root.display().to_string()),
            ("SHELL_SESSIONS_DISABLE", "1".to_owned()),
            ("BASH_SILENCE_DEPRECATION_WARNING", "1".to_owned()),
            // The hooks may ask git for the branch: keep it away from the
            // machine's configuration and from a repository above the lab.
            ("GIT_CONFIG_NOSYSTEM", "1".to_owned()),
            ("GIT_CONFIG_GLOBAL", "/dev/null".to_owned()),
            ("GIT_CEILING_DIRECTORIES", root.display().to_string()),
        ];

        // Start-up files as the app's local wrapper writes them: the hook
        // first, then what stands in for the user's own rc file. The launch
        // arguments are the wrapper's too.
        let user_rc = |prompt: &str| {
            format!(
                "PS1={}\nPATH={}:\"$PATH\"\n",
                sh_quote(prompt),
                sh_quote(&bin.display().to_string())
            )
        };
        let shell_args = match shell {
            Shell::Zsh => {
                let hook = home.join(".tethra_si");
                fs::write(&hook, hooks.zsh).expect("zsh hook");
                let rc = format!(
                    "source {}\n{}",
                    sh_quote(&hook.display().to_string()),
                    user_rc("zp%% ")
                );
                fs::write(home.join(".zshrc"), rc).expect("zshrc");
                env.push(("ZDOTDIR", home.display().to_string()));
                vec!["-l".to_owned(), "-i".to_owned()]
            }
            Shell::Bash => {
                let rc = format!(
                    "{}\n{}type __tethra_hook >/dev/null 2>&1 && __tethra_hook\n",
                    hooks.bash,
                    user_rc("bp\\$ ")
                );
                let rcfile = home.join(".tethra_bashrc");
                fs::write(&rcfile, rc).expect("bash rcfile");
                vec![
                    "--rcfile".to_owned(),
                    rcfile.display().to_string(),
                    "-i".to_owned(),
                ]
            }
        };

        let mut args = vec!["-i".to_owned()];
        args.extend(env.iter().map(|(key, value)| format!("{key}={value}")));
        if let Some(tmux) = &tmux {
            let conf = root.join("tmux.conf");
            // The lab's one line of its own. tmux is a daemon, and a test run
            // that is killed drops no lab: with this the server ends when its
            // only client, the lab's terminal, is gone.
            let lines = format!("{}set -s exit-unattached on\n", persistent_tab_tmux_conf());
            fs::write(&conf, lines).expect("tmux conf");
            args.push(tmux.display().to_string());
            args.extend(["-L", TMUX_LABEL, "-f"].map(str::to_owned));
            args.push(conf.display().to_string());
            args.extend(["new-session", "-s", TMUX_SESSION, "--"].map(str::to_owned));
        }
        args.push(program.display().to_string());
        args.extend(shell_args);

        let spec = ShellSpec {
            program: PathBuf::from("/usr/bin/env"),
            args,
            cwd: Some(home),
            env: Vec::new(),
        };
        let (session, mut chunks) = DesktopLocalPty
            .spawn(spec, PtySize::new(COLS.into(), ROWS.into()))
            .expect("spawn the lab shell");
        // The pty hands out a tokio channel; tests are plain threads and want
        // a receive with a deadline.
        let (forward, output) = mpsc::channel();
        std::thread::spawn(move || {
            while let Some(chunk) = chunks.blocking_recv() {
                if forward.send(chunk.to_vec()).is_err() {
                    break;
                }
            }
        });

        let mut lab = Lab {
            shell,
            place,
            root,
            tmux,
            session: Some(session),
            output,
            seen: Vec::new(),
            _dir: dir,
            _serial: serial,
        };
        if let Err(problem) = lab.wait_for_prompt(0, Instant::now(), PROMPT_TIMEOUT) {
            panic!("{} never reached its first prompt: {problem}", shell.name());
        }
        Some(lab)
    }

    /// The lab's HOME, which is also the directory the shell starts in.
    pub fn home(&self) -> PathBuf {
        self.root.join("home")
    }

    /// Put an executable `sh` script on the shell's PATH, ahead of every
    /// real program of the same name.
    pub fn add_program(&self, name: &str, script: &str) {
        let path = self.root.join("bin").join(name);
        fs::write(&path, format!("#!/bin/sh\n{script}\n")).expect("write program");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod program");
    }

    /// Type a line, press Enter and wait for the next prompt.
    pub fn run_line(&mut self, line: &str) -> Turn {
        self.try_run_line(line, PROMPT_TIMEOUT)
            .unwrap_or_else(|problem| panic!("`{line}` in {}: {problem}", self.shell.name()))
    }

    /// As [`Lab::run_line`], with the caller's time limit and no panic.
    pub fn try_run_line(&mut self, line: &str, limit: Duration) -> Result<Turn, String> {
        let from = self.seen.len();
        let started = Instant::now();
        self.session
            .as_mut()
            .expect("lab is running")
            .write(format!("{line}\r").as_bytes())
            .map_err(|error| format!("write failed: {error}"))?;
        self.wait_for_prompt(from, started, limit)
    }

    /// Collect output until a prompt mark that starts at or after `from` has
    /// arrived and the prompt has been drawn. `limit` counts from `started`.
    ///
    /// Drawn means: on the pty itself, the prompt text follows the mark in
    /// the stream. Inside tmux the client's stream proves nothing (tmux
    /// forwards a mark at once and repaints text when it likes), so the pane
    /// is asked instead, every few milliseconds, whether the cursor sits
    /// right behind the prompt text.
    fn wait_for_prompt(
        &mut self,
        from: usize,
        started: Instant,
        limit: Duration,
    ) -> Result<Turn, String> {
        const PANE_POLL: Duration = Duration::from_millis(5);
        let prompt = self.shell.prompt().as_bytes();
        let mut prompt_after = None;
        loop {
            let marks = scan_marks(&self.seen[from..]);
            if let Some(mark) = marks.iter().find(|mark| mark.is("133;A")) {
                let prompt_after = *prompt_after.get_or_insert(started.elapsed());
                let end = match self.place {
                    Place::Direct => find(&self.seen[from + mark.end..], prompt)
                        .map(|at| mark.end + at + prompt.len()),
                    Place::Tmux => self.pane_shows_prompt().then(|| self.seen.len() - from),
                };
                if let Some(end) = end {
                    return Ok(Turn {
                        bytes: self.seen[from..from + end].to_vec(),
                        marks: marks.into_iter().filter(|m| m.end <= end).collect(),
                        prompt_after,
                    });
                }
            }
            let left = limit.checked_sub(started.elapsed());
            let patience = match self.place {
                Place::Direct => left,
                Place::Tmux => left.map(|left| left.min(PANE_POLL)),
            };
            let chunk = match patience {
                Some(patience) => self.output.recv_timeout(patience),
                None => Err(RecvTimeoutError::Timeout),
            };
            match chunk {
                Ok(chunk) => self.seen.extend_from_slice(&chunk),
                Err(RecvTimeoutError::Timeout) if started.elapsed() < limit => {}
                Err(error) => {
                    let why = match error {
                        RecvTimeoutError::Timeout => "no prompt within",
                        RecvTimeoutError::Disconnected => "the terminal closed after",
                    };
                    return Err(format!(
                        "{why} {:?}; received:\n{}",
                        started.elapsed(),
                        show(&self.seen[from..])
                    ));
                }
            }
        }
    }

    /// Whether the pane's cursor sits right behind the prompt text. The text
    /// may start at the end of the row above: a prompt drawn at the right
    /// edge wraps.
    fn pane_shows_prompt(&self) -> bool {
        let Some(position) = self.try_tmux(&[
            "display-message",
            "-p",
            "-t",
            TMUX_SESSION,
            "#{cursor_x} #{cursor_y}",
        ]) else {
            return false;
        };
        let mut position = position.split_whitespace().map(str::parse::<usize>);
        let (Some(Ok(x)), Some(Ok(y))) = (position.next(), position.next()) else {
            return false;
        };
        let Some(visible) = self.try_tmux(&["capture-pane", "-p", "-t", TMUX_SESSION]) else {
            return false;
        };
        let rows: Vec<Vec<char>> = visible.lines().map(|row| row.chars().collect()).collect();
        // The first `width` cells of a row; tmux leaves trailing blanks out.
        let cells = |row: usize, width: usize| -> String {
            (0..width)
                .map(|column| {
                    rows.get(row)
                        .and_then(|row| row.get(column))
                        .copied()
                        .unwrap_or(' ')
                })
                .collect()
        };
        let mut before_cursor = match y.checked_sub(1) {
            Some(above) => cells(above, COLS.into()),
            None => String::new(),
        };
        before_cursor.push_str(&cells(y, x));
        before_cursor.ends_with(self.shell.prompt())
    }

    /// The pane as tmux holds it: every row of its history and screen, with
    /// trailing blanks removed and without the blank rows at either end.
    /// tmux is a real terminal engine and the one persistent tabs run in.
    ///
    /// (A blank row at the top is zsh's doing: its first prompt clears the
    /// screen from the home position, and tmux scrolls the row zsh had
    /// filled with its end-of-line mark into the history.)
    pub fn screen(&self) -> Vec<String> {
        let text = self.tmux(&[
            "capture-pane",
            "-p",
            "-t",
            TMUX_SESSION,
            "-S",
            "-",
            "-E",
            "-",
        ]);
        let rows: Vec<&str> = text.lines().map(str::trim_end).collect();
        let first = rows
            .iter()
            .position(|row| !row.is_empty())
            .unwrap_or(rows.len());
        let last = rows
            .iter()
            .rposition(|row| !row.is_empty())
            .map_or(first, |at| at + 1);
        rows[first..last]
            .iter()
            .map(|&row| row.to_owned())
            .collect()
    }

    /// One tmux format of the pane, for example `#{alternate_on}`.
    pub fn pane(&self, format: &str) -> String {
        self.pane_of(TMUX_SESSION, format)
    }

    fn pane_of(&self, target: &str, format: &str) -> String {
        self.tmux(&["display-message", "-p", "-t", target, format])
            .trim()
            .to_owned()
    }

    /// Start a second session on the lab's own tmux server, detached and
    /// running `script` with `sh`, and put `tmux` on the shell's PATH. The
    /// lab's shell is not in that session's pane; the values returned are
    /// what `TMUX` and `TMUX_PANE` are inside it. A shell has such values
    /// without being in the pane when the program that started it ran there:
    /// an app started from a tmux pane hands them to every shell it starts.
    ///
    /// Returns once the tmux format `ready` is `1` in that pane. `None`
    /// (after saying so) when tmux is not installed.
    ///
    /// Let the script end by itself after a while. The server goes with the
    /// lab, but a test run that is killed drops no lab.
    pub fn pane_elsewhere(&mut self, script: &str, ready: &str) -> Option<OtherPane> {
        const SESSION: &str = "elsewhere";
        const POLL: Duration = Duration::from_millis(5);
        if self.tmux.is_none() {
            // From here on the lab has a server to stop when it is dropped.
            self.tmux = Some(installed("tmux", &TMUX_DIRS)?);
        }
        let tmux = self.tmux.clone().expect("set above");
        self.add_program(
            "tmux",
            &format!("exec {} \"$@\"", sh_quote(&tmux.display().to_string())),
        );
        let (columns, rows) = (COLS.to_string(), ROWS.to_string());
        self.tmux(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            SESSION,
            "-x",
            &columns,
            "-y",
            &rows,
            "--",
            "/bin/sh",
            "-c",
            script,
        ]);
        let started = Instant::now();
        while self.pane_of(SESSION, ready) != "1" {
            assert!(
                started.elapsed() < PROMPT_TIMEOUT,
                "the pane elsewhere never reached {ready}"
            );
            std::thread::sleep(POLL);
        }
        // The variable ends in the session's number: its id without the `$`.
        let session = self.pane_of(SESSION, "#{session_id}");
        let tmux = format!(
            "{},{}",
            self.pane_of(SESSION, "#{socket_path},#{pid}"),
            session.trim_start_matches('$')
        );
        let id = self.pane_of(SESSION, "#{pane_id}");
        Some(OtherPane { tmux, id })
    }

    /// Close the lab's terminal and stop nothing else: what the end of a
    /// test run that is killed does to a lab.
    pub fn close_terminal(&mut self) {
        if let Some(session) = self.session.take() {
            let _ = session.close();
        }
    }

    /// Whether the lab's tmux server stops answering within `limit`.
    pub fn tmux_server_ends_within(&self, limit: Duration) -> bool {
        const POLL: Duration = Duration::from_millis(5);
        let started = Instant::now();
        while self.try_tmux(&["list-sessions"]).is_some() {
            if started.elapsed() >= limit {
                return false;
            }
            std::thread::sleep(POLL);
        }
        true
    }

    fn tmux(&self, args: &[&str]) -> String {
        self.try_tmux(args)
            .unwrap_or_else(|| panic!("tmux {args:?} failed"))
    }

    /// Output of a tmux command on the lab's own server; `None` if it fails.
    fn try_tmux(&self, args: &[&str]) -> Option<String> {
        let tmux = self.tmux.as_ref().expect("this lab does not run in tmux");
        let output = Command::new(tmux)
            .env_clear()
            .env("TMUX_TMPDIR", &self.root)
            .args(["-L", TMUX_LABEL])
            .args(args)
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        if let Some(tmux) = &self.tmux {
            // The server is a daemon: it would outlive the pty.
            let _ = Command::new(tmux)
                .env_clear()
                .env("TMUX_TMPDIR", &self.root)
                .args(["-L", TMUX_LABEL, "kill-server"])
                .output();
        }
        if let Some(session) = self.session.take() {
            let _ = session.close();
        }
    }
}

/// The tmux configuration the persistent wrapper gives a new server, taken
/// from the wrapper itself so the lab cannot drift from what ships. Lines
/// that name the app's socket are pointed at the lab's.
fn persistent_tab_tmux_conf() -> String {
    let wrapper = ssh_persistent_wrapper_command(TMUX_SESSION);
    let open = "<<'TETHRA_TMUX_EOF'\n";
    let start = wrapper.find(open).expect("wrapper writes a tmux conf") + open.len();
    let end = start
        + wrapper[start..]
            .find("\nTETHRA_TMUX_EOF")
            .expect("tmux conf ends");
    wrapper[start..=end].replace("-L tethra ", &format!("-L {TMUX_LABEL} "))
}

/// The program's path, or `None` (after saying so) when it is not installed.
fn installed(name: &str, dirs: &[&str]) -> Option<PathBuf> {
    let found = dirs
        .iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|path| path.is_file());
    if found.is_none() {
        if std::env::var_os("TETHRA_REQUIRE_SHELLS").is_some_and(|value| value == "1") {
            panic!("{name} is not installed and TETHRA_REQUIRE_SHELLS=1");
        }
        eprintln!("skipped: {name} not installed");
    }
    found
}

fn sh_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn rfind(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

/// Every complete OSC 133 and OSC 7 string in `bytes`, in order. Inside tmux
/// the hooks wrap them in a passthrough envelope, which tmux removes: the
/// client's stream carries them bare, as here.
pub fn scan_marks(bytes: &[u8]) -> Vec<Mark> {
    let mut marks = Vec::new();
    let mut at = 0;
    while let Some(offset) = find(&bytes[at..], b"\x1b]") {
        let start = at + offset;
        let body_start = start + 2;
        let Some(length) = bytes[body_start..]
            .iter()
            .position(|&byte| byte == 0x07 || byte == 0x1b)
        else {
            break; // unterminated so far: the rest has not arrived
        };
        let body_end = body_start + length;
        let end = match bytes[body_end..] {
            [0x07, ..] => body_end + 1,
            [0x1b, b'\\', ..] => body_end + 2,
            [0x1b] => break,
            _ => {
                at = body_end; // a bare ESC ends the string unfinished
                continue;
            }
        };
        let body = String::from_utf8_lossy(&bytes[body_start..body_end]).into_owned();
        if body.starts_with("133;") || body.starts_with("7;") {
            marks.push(Mark { body, start, end });
        }
        at = end;
    }
    marks
}

/// What a hook may write before a prompt besides marks.
#[derive(Debug, Clone, Copy, Default)]
pub struct ResetRules {
    /// One erase from the cursor to the end of the screen (`ESC[J`). Only
    /// bash sends it, and only after a command that died from a signal:
    /// readline, unlike zsh, never clears below its prompt.
    pub erase_below: bool,
}

/// Check that the bytes a hook wrote before a prompt cannot move the cursor
/// or erase anything: outside OSC and DCS strings they may only reset modes.
///
/// Allowed: SGR reset, show cursor, the mouse and focus reporting modes off,
/// the two keyboard protocol resets, synchronized output off, the triple
/// save cursor / reset scroll region / restore cursor, and the erase of
/// [`ResetRules`]. Everything else is an error that names the first
/// offender: a carriage return, any other cursor movement or erase, leaving
/// the alternate screen, printable text.
///
/// zsh prints its end-of-line mark and returns the carriage itself before it
/// runs any hook; those bytes are zsh's, so they are skipped first.
pub fn check_prompt_reset(shell: Shell, bytes: &[u8], rules: ResetRules) -> Result<(), String> {
    const MODE_RESETS: [&[u8]; 11] = [
        b"[0m", b"[?25h", b"[?1000l", b"[?1002l", b"[?1003l", b"[?1006l", b"[?1015l", b"[?1004l",
        b"[>4m", b"[<u", b"[?2026l",
    ];
    let bytes = match shell {
        Shell::Zsh => skip_zsh_end_of_line_mark(bytes),
        Shell::Bash => bytes,
    };
    let fail = |what: &str| Err(format!("{what} in {}", show(bytes)));
    let mut erases = 0;
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        if rest[0] != 0x1b {
            return match rest[0] {
                b'\r' => fail("a carriage return"),
                b'\n' => fail("a line feed"),
                byte if byte < 0x20 => fail(&format!("control byte {byte:#04x}")),
                _ => fail("printable text"),
            };
        }
        match rest.get(1) {
            // OSC and DCS strings: marks, alone or in a tmux envelope.
            Some(b']') | Some(b'P') => {
                let Some(length) = string_length(rest) else {
                    return fail("an unterminated string");
                };
                at += length;
            }
            Some(b'7') => {
                const SCROLL_REGION_RESET: &[u8] = b"\x1b7\x1b[r\x1b8";
                if !rest.starts_with(SCROLL_REGION_RESET) {
                    return fail("a cursor save outside the scroll-region reset");
                }
                at += SCROLL_REGION_RESET.len();
            }
            Some(b'8') => return fail("a cursor restore outside the scroll-region reset"),
            Some(b'[') => {
                let Some(length) = rest[2..]
                    .iter()
                    .position(|byte| (0x40..=0x7e).contains(byte))
                else {
                    return fail("an unterminated control sequence");
                };
                let sequence = &rest[1..2 + length + 1];
                if sequence == b"[J" {
                    erases += 1;
                    if !rules.erase_below || erases > 1 {
                        return fail("an erase below the cursor (ESC[J)");
                    }
                } else if sequence == b"[?1049l" {
                    return fail("an alternate-screen exit (ESC[?1049l)");
                } else if !MODE_RESETS.contains(&sequence) {
                    return fail(&format!("the control sequence ESC{}", show(sequence)));
                }
                at += 1 + sequence.len();
            }
            _ => return fail("an escape sequence that is not a mode reset"),
        }
    }
    Ok(())
}

/// Length of the OSC or DCS string that starts `bytes`, terminator included.
fn string_length(bytes: &[u8]) -> Option<usize> {
    let osc = bytes[1] == b']';
    let mut at = 2;
    while at < bytes.len() {
        match bytes[at] {
            0x07 if osc => return Some(at + 1),
            // Inside a tmux envelope every ESC of the payload is doubled.
            0x1b if !osc && bytes.get(at + 1) == Some(&0x1b) => at += 2,
            0x1b if bytes.get(at + 1) == Some(&b'\\') => return Some(at + 2),
            _ => at += 1,
        }
    }
    None
}

/// With `prompt_sp` and `prompt_cr` on (the defaults) zsh writes, before its
/// prompt hooks run: the end-of-line mark in bold reverse video, blanks to
/// the end of the row, a carriage return, a blank over the mark and another
/// carriage return. Returns what follows; `bytes` unchanged if it does not
/// start that way.
fn skip_zsh_end_of_line_mark(bytes: &[u8]) -> &[u8] {
    let mut at = 0;
    let mut mark_seen = false;
    // Attributes around one visible character.
    loop {
        let rest = &bytes[at..];
        if rest.starts_with(b"\x1b[") {
            match rest[2..].iter().position(|byte| !byte.is_ascii_digit()) {
                Some(digits) if rest[2 + digits] == b'm' => at += 2 + digits + 1,
                _ => return bytes,
            }
        } else if !mark_seen && matches!(rest.first(), Some(b'%' | b'#')) {
            mark_seen = true;
            at += 1;
        } else {
            break;
        }
    }
    if !mark_seen {
        return bytes;
    }
    let blanks = |from: usize| {
        bytes[from..]
            .iter()
            .take_while(|&&byte| byte == b' ')
            .count()
    };
    let fill = blanks(at);
    at += fill;
    if fill == 0 || bytes.get(at) != Some(&b'\r') {
        return bytes;
    }
    at += 1;
    at += blanks(at);
    if bytes.get(at) != Some(&b'\r') {
        return bytes;
    }
    &bytes[at + 1..]
}

/// Bytes as a person can read them: `ESC` for 0x1b, `\r`, `\n`, `\a`, hex for
/// the other controls.
pub fn show(bytes: &[u8]) -> String {
    let mut text = String::new();
    for chunk in String::from_utf8_lossy(bytes).chars() {
        match chunk {
            '\u{1b}' => text.push_str("ESC"),
            '\r' => text.push_str("\\r"),
            '\n' => text.push_str("\\n\n"),
            '\u{7}' => text.push_str("\\a"),
            other if other.is_control() => text.push_str(&format!("\\x{:02x}", other as u32)),
            other => text.push(other),
        }
    }
    text
}
