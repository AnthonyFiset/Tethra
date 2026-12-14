//! Real shells for tests: interactive zsh and bash on a real pty.
//!
//! A [`Lab`] starts one shell the way the app starts one, as a local tab
//! (by the app's own plan: start-up files, launch arguments, variables) or as
//! a tab on an SSH host (the wrapper command the app sends, run by the login
//! shell), but with nothing of the machine it runs on: the environment is
//! cleared, HOME and TMPDIR are in a temporary directory, and tmux, when
//! asked for, is a private server whose socket lives in that directory. The
//! developer's dotfiles, history and tmux servers are never touched.
//!
//! What a lab cannot keep out is the machine itself: the programs, the files
//! under `/etc` that every shell reads before the user's own, the locales.
//! Every lab prints a line about them, see [`machine`], and cargo shows it
//! with a test that fails.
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
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use platform::{LocalPty, LocalPtySession, PtySize, ShellSpec};
use platform_desktop::DesktopLocalPty;
use ssh_client_core::terminal::{
    BASH_INTEGRATION, HookShell, KeyCutter, MarkKey, ShellMark, ShellMarkParser, ZSH_INTEGRATION,
    local_shell_plan, ssh_default_wrapper_script, ssh_persistent_plain_script,
    ssh_persistent_wrapper_script, stage0_encode, with_prompt_row,
};

/// Terminal size of every lab.
pub const COLS: u16 = 100;
pub const ROWS: u16 = 24;

/// How long something that must happen may take before the test gives up: a
/// prompt, a key that comes back, a state of tmux. Only a test that fails
/// waits this long. A busy machine needs some of it: the hooks run git at a
/// prompt, and the first git in a new TMPDIR, as every lab has, makes macOS
/// look for the tool behind its stub, which has taken 6 s.
pub const PATIENCE: Duration = Duration::from_secs(30);

/// Label of the lab's tmux socket. Together with a private `TMUX_TMPDIR` it
/// keeps every lab on a server of its own; it is never the app's `tethra`.
pub const TMUX_LABEL: &str = "tethra-sh";
pub const TMUX_SESSION: &str = "lab";

/// Where the shells and tmux are looked for.
const SHELL_DIRS: [&str; 3] = ["/bin", "/usr/bin", "/usr/local/bin"];
const TMUX_DIRS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

/// What the shells read before the user's own files, on a Mac and where
/// Debian and Ubuntu keep it. No lab can switch these off without starting
/// its shell in another way than the app does.
const SYSTEM_FILES: [&str; 11] = [
    "/etc/profile",
    "/etc/bashrc",
    "/etc/bash.bashrc",
    "/etc/zshenv",
    "/etc/zprofile",
    "/etc/zshrc",
    "/etc/zlogin",
    "/etc/zsh/zshenv",
    "/etc/zsh/zprofile",
    "/etc/zsh/zshrc",
    "/etc/zsh/zlogin",
];

/// Labs run one at a time: a loaded machine is the main source of flaky
/// terminal timing.
static SERIAL: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Zsh,
    Bash,
    /// The `sh` of a host where that is dash, as Debian and what is built on
    /// it have it. The app has no hooks for it: see [`Setup::ssh_dash`].
    Dash,
}

impl Shell {
    /// The shells the app has hooks for.
    pub const ALL: [Shell; 2] = [Shell::Zsh, Shell::Bash];

    /// The program, by the name it is installed under.
    pub fn name(self) -> &'static str {
        match self {
            Shell::Zsh => "zsh",
            Shell::Bash => "bash",
            Shell::Dash => "dash",
        }
    }

    /// Where it is, or `None` (after saying so) when it is not installed.
    pub fn program(self) -> Option<PathBuf> {
        installed(self.name(), &SHELL_DIRS)
    }

    /// For what a lab can do only with a shell that has hooks.
    fn has_no_hooks(self) -> ! {
        panic!("the app has no hooks for {}", self.name())
    }

    /// The user's rc file in a lab where the shell is a login shell.
    fn login_rc_file(self) -> &'static str {
        match self {
            Shell::Zsh => ".zshrc",
            Shell::Bash => ".bash_profile",
            Shell::Dash => ".profile",
        }
    }

    /// The prompt the lab's rc file sets, as it appears on screen.
    pub fn prompt(self) -> &'static str {
        match self {
            Shell::Zsh => "zp% ",
            Shell::Bash => "bp$ ",
            Shell::Dash => "dp$ ",
        }
    }

    /// What the rc file assigns to `PS1` to get that prompt.
    fn ps1(self) -> &'static str {
        match self {
            Shell::Zsh => "zp%% ",
            Shell::Bash => "bp\\$ ",
            Shell::Dash => "dp$ ",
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

/// How a lab's shell is started.
#[derive(Debug, Clone, Copy)]
pub enum Tab {
    /// As the app starts a local shell, a login shell, but with these hooks.
    /// The user's rc file is in HOME.
    Local(Hooks),
    /// As the app starts a shell on an SSH host: the user's login shell runs
    /// the command the app sends, the persistent one for [`Place::Tmux`].
    /// That command carries the hooks of this build and, for tmux, the
    /// server's configuration and the options set before every attach. The
    /// user's rc file is in HOME, as on a host.
    Ssh,
    /// As [`Tab::Ssh`] in [`Place::Tmux`], on a host whose shell integration
    /// is switched off: the same tmux and no hooks. The lab waits for prompt
    /// marks, so the user's prompt must send its own: [`Setup::ssh_plain`].
    SshPlain,
}

/// What is on the lab's tmux server before the lab's own tab opens: a tab
/// that release 0.5.1 opened and that is still attached. A server lives as
/// long as any session on it, so after an update the next tab meets the
/// options, the sessions and the shells of the build that started it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Earlier {
    /// A tab on this host. The server has that release's configuration for
    /// host tabs, and the session the lab's tab opens is already there,
    /// stamped as that release stamped it, with a shell at its prompt that
    /// runs that release's hooks. The lab's tab attaches to it.
    Host,
    /// A project tab. The server has that release's configuration for
    /// project tabs and one session, which is not the lab's: the lab's tab
    /// is a new session on that server. The program in it stands in for an
    /// agent that waits: it prints nothing until it reads a line, and then
    /// rings the bell.
    Project,
    /// A tab on this host while its shell integration was switched off. That
    /// release started the server without any configuration, so it has
    /// tmux's own defaults. One session, which is not the lab's, with the
    /// program of [`Earlier::Project`] in it.
    Plain,
}

impl Earlier {
    /// The configuration file release 0.5.1 started a server with, verbatim;
    /// nothing where it gave none.
    fn conf(self) -> &'static str {
        match self {
            Earlier::Host => include_str!("v0_5_1/host-tab.tmux.conf"),
            Earlier::Project => include_str!("v0_5_1/project-tab.tmux.conf"),
            Earlier::Plain => "\n",
        }
    }

    /// The tmux session of that tab.
    pub fn session(self) -> &'static str {
        match self {
            Earlier::Host => TMUX_SESSION,
            Earlier::Project => "project",
            Earlier::Plain => "plain",
        }
    }
}

/// What a lab is asked for.
#[derive(Debug, Clone, Copy)]
pub struct Setup {
    pub shell: Shell,
    pub place: Place,
    pub tab: Tab,
    /// Only for a tab on a host in [`Place::Tmux`].
    pub earlier: Option<Earlier>,
    /// Lines of the user's own rc file, after the ones that set the lab's
    /// prompt and PATH. A prompt they set must still end in
    /// [`Shell::prompt`].
    pub rc: &'static str,
    /// `LANG` where the tab starts. `None` is a host without any locale.
    pub lang: Option<&'static str>,
    /// Options this tmux does not know, as an older one does not: in all the
    /// app tells it they have a name that no tmux knows. Only for a tab on a
    /// host that starts its server.
    pub unknown_options: &'static [&'static str],
    /// The secret the app gives the session, as 64 hex digits. Empty for a
    /// session without one; any other text for what must not pass as one.
    pub secret: &'static str,
    /// Whether the shell leaves an empty row between a command and the next
    /// prompt, as the app asks for unless the user has said otherwise.
    pub row: bool,
}

impl Setup {
    /// A local tab with the hooks this build ships.
    pub fn new(shell: Shell, place: Place) -> Setup {
        Setup {
            shell,
            place,
            tab: Tab::Local(Hooks::CURRENT),
            earlier: None,
            rc: "",
            lang: Some(utf8_locale()),
            unknown_options: &[],
            secret: "",
            row: true,
        }
    }

    /// A tab on an SSH host, opened by this build.
    pub fn ssh(shell: Shell, place: Place) -> Setup {
        Setup {
            tab: Tab::Ssh,
            ..Setup::new(shell, place)
        }
    }

    /// A persistent tab on an SSH host whose shell integration is switched
    /// off. The user's own prompt sends the prompt mark the lab waits for, in
    /// the envelope that takes it through tmux; no other mark can come.
    pub fn ssh_plain(shell: Shell) -> Setup {
        Setup {
            tab: Tab::SshPlain,
            rc: match shell {
                Shell::Zsh => "PS1=$'%{\\ePtmux;\\e\\e]133;A\\a\\e\\\\%}zp%% '\n",
                Shell::Bash => "PS1='\\[\\ePtmux;\\e\\e]133;A\\a\\e\\\\\\]bp\\$ '\n",
                Shell::Dash => DASH_PROMPT_IN_TMUX,
            },
            ..Setup::new(shell, Place::Tmux)
        }
    }

    /// A tab on an SSH host where the login shell of the account is `/bin/sh`
    /// and that is dash. There are no hooks for it, so here too the user's
    /// own prompt sends the mark.
    pub fn ssh_dash(place: Place) -> Setup {
        Setup {
            rc: match place {
                Place::Direct => DASH_PROMPT,
                Place::Tmux => DASH_PROMPT_IN_TMUX,
            },
            ..Setup::ssh(Shell::Dash, place)
        }
    }
}

/// Prompts of dash that send the prompt mark themselves.
const DASH_PROMPT: &str = "PS1=$(printf '\\033]133;A\\007dp$ ')\n";
const DASH_PROMPT_IN_TMUX: &str =
    "PS1=$(printf '\\033Ptmux;\\033\\033]133;A\\007\\033\\134dp$ ')\n";

/// The integration scripts a lab shell loads.
#[derive(Clone, Copy)]
pub struct Hooks {
    pub zsh: &'static str,
    pub bash: &'static str,
}

/// The scripts are pages long: a failed assertion names them instead.
impl std::fmt::Debug for Hooks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let which = if self.zsh == Hooks::CURRENT.zsh && self.bash == Hooks::CURRENT.bash {
            "of this build"
        } else if self.zsh == Hooks::V0_5_1.zsh && self.bash == Hooks::V0_5_1.bash {
            "of release 0.5.1"
        } else {
            "of the test's own"
        };
        write!(f, "hooks {which}")
    }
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

/// How many times the bytes ring the terminal's bell: BEL on its own, not
/// the BEL that ends an OSC string.
pub fn bells(bytes: &[u8]) -> usize {
    let mut count = 0;
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        match rest {
            [0x1b, b']' | b'P', ..] => match string_length(rest) {
                Some(length) => at += length,
                None => break, // unterminated so far: the rest has not arrived
            },
            [0x07, ..] => {
                count += 1;
                at += 1;
            }
            _ => at += 1,
        }
    }
    count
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
            .split(';')
            .next()?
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
        // bash 5 writes bracketed-paste on after the empty row. The line end
        // of that row is none of the command's.
        let searching = before.strip_suffix(BASH_PASTE_ON).unwrap_or(before);
        let line_end = searching
            .strip_suffix(b"\r\n")
            .unwrap_or(searching)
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

/// One pty, with everything its program has written so far.
pub struct Terminal {
    session: Box<dyn LocalPtySession>,
    output: mpsc::Receiver<Vec<u8>>,
    seen: Vec<u8>,
}

impl Terminal {
    /// Run `command` on a new pty, with `env` as its whole environment.
    pub fn open(env: &[(&str, String)], command: Vec<String>, cwd: &Path) -> Terminal {
        let mut args = vec!["-i".to_owned()];
        args.extend(env.iter().map(|(key, value)| format!("{key}={value}")));
        args.extend(command);
        let spec = ShellSpec {
            program: PathBuf::from("/usr/bin/env"),
            args,
            cwd: Some(cwd.to_owned()),
            env: Vec::new(),
        };
        let (session, mut chunks) = DesktopLocalPty
            .spawn(spec, PtySize::new(COLS.into(), ROWS.into()))
            .expect("spawn on a pty");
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
        Terminal {
            session,
            output,
            seen: Vec::new(),
        }
    }

    /// Where the output received so far ends: what comes next starts here.
    pub fn position(&self) -> usize {
        self.seen.len()
    }

    /// What has been received from `from` on.
    pub fn heard_since(&self, from: usize) -> &[u8] {
        &self.seen[from..]
    }

    /// Types at whatever runs on this terminal.
    pub fn type_keys(&mut self, keys: &[u8]) {
        self.session.write(keys).expect("write to the pty");
    }

    /// Everything that arrives during `time`, and what had arrived unread
    /// before. For what must not arrive: only a stretch of time can show
    /// that.
    pub fn listen(&mut self, time: Duration) -> Vec<u8> {
        /// How much longer to take what is waiting once the time is up: a
        /// program that never stops writing must not hold the test.
        const REST: Duration = Duration::from_secs(1);
        let from = self.seen.len();
        let started = Instant::now();
        // With no time left this still takes what is waiting.
        while let Ok(chunk) = self
            .output
            .recv_timeout(time.saturating_sub(started.elapsed()))
        {
            self.seen.extend_from_slice(&chunk);
            if started.elapsed() > time + REST {
                break;
            }
        }
        self.seen[from..].to_vec()
    }

    /// Whether, within `limit`, what has been received from `from` on
    /// satisfies `heard`. For what tmux sends when it likes: a prompt can be
    /// on screen before the client has been sent the rows above it, and a
    /// bell is no part of any screen.
    pub fn hears(&mut self, from: usize, limit: Duration, heard: impl Fn(&[u8]) -> bool) -> bool {
        let started = Instant::now();
        while !heard(&self.seen[from..]) {
            let Some(left) = limit.checked_sub(started.elapsed()) else {
                return false;
            };
            self.listen(left.min(Duration::from_millis(5)));
        }
        true
    }
}

pub struct Lab {
    shell: Shell,
    place: Place,
    root: PathBuf,
    tmux: Option<PathBuf>,
    /// What starts the shell of a local tab, as arguments of `env`.
    local_start: Vec<String>,
    /// The terminal of the lab's tab.
    terminal: Option<Terminal>,
    /// The terminal of the tab that was there first: see [`Earlier`].
    earlier: Option<Terminal>,
    // Dropped after the fields above: the directory goes when the shell is
    // gone, and the next lab starts only then.
    _dir: tempfile::TempDir,
    _serial: MutexGuard<'static, ()>,
}

impl Lab {
    /// A local tab with the hooks this build ships, at its first prompt.
    pub fn start(shell: Shell, place: Place) -> Option<Lab> {
        Lab::open(Setup::new(shell, place))
    }

    /// As [`Lab::start`], with other hooks.
    pub fn start_with(shell: Shell, place: Place, hooks: Hooks) -> Option<Lab> {
        Lab::open(Setup {
            tab: Tab::Local(hooks),
            ..Setup::new(shell, place)
        })
    }

    /// The tab `setup` describes, with its shell at a prompt.
    pub fn open(setup: Setup) -> Option<Lab> {
        let Setup {
            shell,
            place,
            tab,
            earlier,
            rc,
            lang,
            unknown_options,
            secret,
            row,
        } = setup;
        assert!(
            earlier.is_none() || (place == Place::Tmux && matches!(tab, Tab::Ssh | Tab::SshPlain)),
            "only a tab on a host, in tmux, can meet an earlier tab"
        );
        assert!(
            unknown_options.is_empty()
                || (place == Place::Tmux && matches!(tab, Tab::Ssh) && earlier.is_none()),
            "only a tab on a host that starts its server tells tmux its options"
        );
        assert!(
            rc.is_empty() || rc.ends_with('\n'),
            "the rc lines of a lab end their last line"
        );
        println!("{}", machine());
        let program = shell.program()?;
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
        // Ubuntu's /etc/bash.bashrc prints a sudo hint when this file is
        // missing and the account can use sudo. A lab has no use for it.
        fs::write(home.join(".hushlogin"), "").expect("hushlogin");

        let mut path = format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", bin.display());
        if let Some(dir) = tmux.as_deref().and_then(Path::parent) {
            path.push_str(&format!(":{}", dir.display()));
        }
        let mut env = vec![
            ("HOME", home.display().to_string()),
            ("PATH", path),
            ("TERM", "xterm-256color".to_owned()),
            ("TMUX_TMPDIR", root.display().to_string()),
            // The system's files, see SYSTEM_FILES: on a Mac they save the
            // shell's session and warn about the old bash. Ubuntu's start
            // zsh's completion system, which asks a question at the terminal
            // when others can write to one of its directories.
            ("SHELL_SESSIONS_DISABLE", "1".to_owned()),
            ("BASH_SILENCE_DEPRECATION_WARNING", "1".to_owned()),
            ("skip_global_compinit", "1".to_owned()),
            // Ubuntu's /etc/zsh/zshrc otherwise writes keypad sequences to
            // stdout, including into a file a command's output was sent to.
            ("DEBIAN_PREVENT_KEYBOARD_CHANGES", "1".to_owned()),
            // The hooks may ask git for the branch: keep it away from the
            // machine's configuration and from a repository above the lab.
            ("GIT_CONFIG_NOSYSTEM", "1".to_owned()),
            ("GIT_CONFIG_GLOBAL", "/dev/null".to_owned()),
            ("GIT_CEILING_DIRECTORIES", root.display().to_string()),
        ];
        if let Some(lang) = lang {
            env.push(("LANG", lang.to_owned()));
        }

        // What stands in for the user's own rc file.
        // Ubuntu 26.04's /etc/profile sources systemd's OSC 3008 prompt. It
        // writes those sequences into the terminal and into a file a
        // command's output was sent to, and it leaves PROMPT_COMMAND an
        // array. The lab is about this app's own marks, so that prompt goes
        // before the test's own lines.
        let quiet_distro = match shell {
            Shell::Bash => {
                // Only while systemd's functions are still defined, so a
                // start-up file that is read again does not throw away the
                // prompt command it just added to.
                "if declare -F __systemd_osc_context_precmdline >/dev/null 2>&1; then\n\
  unset -f __systemd_osc_context_precmdline __systemd_osc_context_ps0 \\\n\
    __systemd_osc_context_common __systemd_osc_context_escape\n\
  case ${PS0-} in *__systemd_osc_context_ps0*) PS0= ;; esac\n\
  case $(declare -p PROMPT_COMMAND 2>/dev/null) in 'declare -a'*)\n\
    __tethra_sd_kept=()\n\
    for __tethra_sd_part in \"${PROMPT_COMMAND[@]}\"; do\n\
      [ \"$__tethra_sd_part\" = __systemd_osc_context_precmdline ] && continue\n\
      __tethra_sd_kept+=(\"$__tethra_sd_part\")\n\
    done\n\
    if [ \"${#__tethra_sd_kept[@]}\" -eq 0 ]; then unset PROMPT_COMMAND\n\
    else PROMPT_COMMAND=(\"${__tethra_sd_kept[@]}\")\n\
    fi\n\
    unset __tethra_sd_kept __tethra_sd_part\n\
  esac\n\
fi\n"
            }
            _ => "",
        };
        let user_rc = format!(
            "PS1={}\nPATH={}:\"$PATH\"\n{quiet_distro}{rc}",
            sh_quote(shell.ps1()),
            sh_quote(&bin.display().to_string())
        );
        let program = match shell {
            Shell::Zsh | Shell::Bash => program,
            // The command goes by the name of the login shell.
            Shell::Dash => {
                let sh = bin.join("sh");
                std::os::unix::fs::symlink(&program, &sh).expect("link to dash");
                sh
            }
        };
        let program = program.display().to_string();
        let mut local_start = Vec::new();
        let command = match tab {
            Tab::Local(hooks) => {
                let kind = match shell {
                    Shell::Zsh => HookShell::Zsh,
                    Shell::Bash => HookShell::Bash,
                    Shell::Dash => shell.has_no_hooks(),
                };
                fs::write(home.join(shell.login_rc_file()), &user_rc).expect("user rc");
                let start_up = root.join("start-up");
                fs::create_dir(&start_up).expect("directory for start-up files");
                let mut plan = local_shell_plan(kind, &start_up.display().to_string(), None, true);
                if row {
                    plan = plan.with_prompt_row();
                }
                for (name, content) in plan.files {
                    let content = match content {
                        ZSH_INTEGRATION => hooks.zsh,
                        BASH_INTEGRATION => hooks.bash,
                        other => other,
                    };
                    fs::write(start_up.join(name), content).expect("start-up file");
                }
                let secret =
                    (!secret.is_empty()).then(|| ("TETHRA_MARK_KEY".to_owned(), secret.to_owned()));
                let variables = plan.env.into_iter().chain(secret);
                local_start.extend(variables.map(|(name, value)| format!("{name}={value}")));
                local_start.push(program.clone());
                local_start.extend(plan.args);

                let mut command = Vec::new();
                if let Some(tmux) = &tmux {
                    let conf = root.join("tmux.conf");
                    fs::write(&conf, lab_conf(&persistent_tab_tmux_conf())).expect("tmux conf");
                    command.push(tmux.display().to_string());
                    command.extend(["-L", TMUX_LABEL, "-f"].map(str::to_owned));
                    command.push(conf.display().to_string());
                    command.extend(["new-session", "-s", TMUX_SESSION, "--"].map(str::to_owned));
                }
                command.push("/usr/bin/env".to_owned());
                command.extend(local_start.iter().cloned());
                command
            }
            Tab::Ssh | Tab::SshPlain => {
                fs::write(home.join(shell.login_rc_file()), &user_rc).expect("user rc");
                env.push(("SHELL", program.clone()));
                // The command and the shells it starts make temporary files:
                // those stay in the lab too.
                env.push(("TMPDIR", root.display().to_string()));
                env.push(("TMPPREFIX", root.join("zsh").display().to_string()));
                let script = match (tab, place) {
                    (Tab::SshPlain, Place::Tmux) => plain_tab_script(),
                    (Tab::SshPlain, Place::Direct) => {
                        panic!("without tmux and without hooks a host gets no command")
                    }
                    (_, Place::Direct) => ssh_default_wrapper_script(),
                    (_, Place::Tmux) => on_an_older_tmux(persistent_tab_script(), unknown_options),
                };
                // The line the app sends, with the secret where it belongs.
                let wrapper = with_prompt_row(&stage0_encode(&script), row)
                    .replace("__TETHRA_MARK_KEY__", secret);
                // sshd hands the command to the user's login shell.
                vec![program.clone(), "-c".to_owned(), wrapper]
            }
        };

        let Some(earlier) = earlier else {
            let terminal = Terminal::open(&env, command, &home);
            let mut lab = Lab {
                shell,
                place,
                root,
                tmux,
                local_start,
                terminal: Some(terminal),
                earlier: None,
                _dir: dir,
                _serial: serial,
            };
            if let Err(problem) = lab.first_prompt() {
                panic!("{} never reached its first prompt: {problem}", shell.name());
            }
            return Some(lab);
        };

        // The earlier tab first, on a terminal of its own that stays open:
        // it started the server and its client keeps the server alive.
        let old = root.join("earlier");
        fs::create_dir_all(&old).expect("earlier tab files");
        let conf = old.join("tmux.conf");
        fs::write(&conf, lab_conf(&on_lab_socket(earlier.conf()))).expect("earlier tmux conf");
        let tmux_program = tmux.as_ref().expect("checked above").display().to_string();
        let mut first = vec![tmux_program];
        first.extend(["-L", TMUX_LABEL, "-f"].map(str::to_owned));
        first.push(conf.display().to_string());
        first.extend(["new-session", "-s", earlier.session(), "--", "/bin/sh"].map(str::to_owned));
        match earlier {
            Earlier::Host => {
                // What that release's command did inside the first pane:
                // stamp the session, then start the user's shell with the
                // hooks in a directory of the app's own.
                let start_shell = match shell {
                    Shell::Zsh => {
                        let hook = old.join(".tethra_si");
                        fs::write(&hook, Hooks::V0_5_1.zsh).expect("zsh hook");
                        let rc = format!(
                            "source {}\n[ -f \"$HOME/.zshrc\" ] && source \"$HOME/.zshrc\"\n",
                            sh_quote(&hook.display().to_string())
                        );
                        fs::write(old.join(".zshrc"), rc).expect("zshrc");
                        format!(
                            "ZDOTDIR={} exec {} -l -i",
                            sh_quote(&old.display().to_string()),
                            sh_quote(&program)
                        )
                    }
                    Shell::Bash => {
                        let rc = format!(
                            "{}\n[ -f \"$HOME/.bash_profile\" ] && . \"$HOME/.bash_profile\"\ntype __tethra_hook >/dev/null 2>&1 && __tethra_hook\n",
                            Hooks::V0_5_1.bash
                        );
                        let rcfile = old.join("bashrc");
                        fs::write(&rcfile, rc).expect("bash rcfile");
                        format!(
                            "exec {} --rcfile {} -i",
                            sh_quote(&program),
                            sh_quote(&rcfile.display().to_string())
                        )
                    }
                    Shell::Dash => shell.has_no_hooks(),
                };
                // The variable is the lab's: it tells this shell from one a
                // later tab starts.
                let boot = old.join("boot");
                let stamp = format!("tmux -L {TMUX_LABEL} set @tethra_iv 4 2>/dev/null || true");
                let script = format!("{stamp}\nexport LAB_EARLIER_SHELL=1\n{start_shell}\n");
                fs::write(&boot, script).expect("boot script");
                first.push(boot.display().to_string());
            }
            Earlier::Project | Earlier::Plain => {
                first.extend(["-c", "while read -r _; do printf '\\a'; done"].map(str::to_owned));
            }
        }
        let mut lab = Lab {
            shell,
            place,
            root,
            tmux,
            local_start,
            terminal: Some(Terminal::open(&env, first, &home)),
            earlier: None,
            _dir: dir,
            _serial: serial,
        };
        let attached = |lab: &Lab, clients: &str| {
            let count = [
                "display-message",
                "-p",
                "-t",
                earlier.session(),
                "#{session_attached}",
            ];
            lab.try_tmux(&count)
                .is_some_and(|count| count.trim() == clients)
        };
        match earlier {
            Earlier::Host => {
                if let Err(problem) = lab.wait_for_prompt(0, Instant::now(), PATIENCE) {
                    panic!("the earlier tab never reached its first prompt: {problem}");
                }
            }
            Earlier::Project | Earlier::Plain => assert!(
                lab.wait_until(PATIENCE, |lab| attached(lab, "1")),
                "the earlier tab never attached"
            ),
        }
        // The server must be the one that release started, or what the next
        // tab does to it proves nothing.
        let prefix = lab.tmux(&["show", "-gv", "prefix"]);
        let silence = lab.tmux(&["show", "-gv", "silence-action"]);
        let inline = lab
            .tmux(&["show", "-g", "terminal-overrides"])
            .contains("smcup@");
        let stamp = lab.tmux(&["show-options", "-qv", "-t", earlier.session(), "@tethra_iv"]);
        let as_released = match earlier {
            Earlier::Host => ("C-b", "other", true, "4"),
            Earlier::Project => ("C-b", "any", false, ""),
            Earlier::Plain => ("C-b", "other", false, ""),
        };
        assert_eq!(
            (prefix.trim(), silence.trim(), inline, stamp.trim()),
            as_released,
            "prefix, silence-action, inline drawing and stamp of the earlier tab's server"
        );

        // Now the lab's own tab. On a session that exists its shell is at a
        // prompt already and prints nothing new: the tab is there when tmux
        // counts its client.
        lab.earlier = lab
            .terminal
            .replace(Terminal::open(&env, command, &lab.home()));
        match earlier {
            Earlier::Host => {
                let started = Instant::now();
                while !attached(&lab, "2") {
                    assert!(
                        started.elapsed() < PATIENCE,
                        "the tab never attached to the session of the earlier one; received:\n{}",
                        show(lab.terminal().heard_since(0))
                    );
                    lab.terminal().listen(Duration::from_millis(5));
                }
            }
            Earlier::Project | Earlier::Plain => {
                if let Err(problem) = lab.first_prompt() {
                    panic!("{} never reached its first prompt: {problem}", shell.name());
                }
            }
        }
        Some(lab)
    }

    /// Wait for the prompt the shell of the tab starts with. tmux starts a
    /// shell before it has its client ready, and drops what the shell sends
    /// through it until then: a shell without the hooks can be fast enough to
    /// lose its mark. It is at its prompt all the same, and repeats it.
    fn first_prompt(&mut self) -> Result<Turn, String> {
        const FAST: Duration = Duration::from_secs(5);
        let first = self.wait_for_prompt(0, Instant::now(), FAST);
        if first.is_ok() || self.place == Place::Direct || !self.pane_shows_prompt() {
            return first.or_else(|_| self.wait_for_prompt(0, Instant::now(), PATIENCE));
        }
        let from = self.type_keys(b"\r");
        self.wait_for_prompt(from, Instant::now(), PATIENCE)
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
        self.try_run_line(line, PATIENCE)
            .unwrap_or_else(|problem| panic!("`{line}` in {}: {problem}", self.shell.name()))
    }

    /// As [`Lab::run_line`], with the caller's time limit and no panic.
    pub fn try_run_line(&mut self, line: &str, limit: Duration) -> Result<Turn, String> {
        let terminal = self.terminal();
        let from = terminal.position();
        let started = Instant::now();
        terminal
            .session
            .write(format!("{line}\r").as_bytes())
            .map_err(|error| format!("write failed: {error}"))?;
        self.wait_for_prompt(from, started, limit)
    }

    /// Send bytes as a keyboard would, and wait for nothing. Returns where
    /// the output received so far ends: what the keys cause comes after it.
    pub fn type_keys(&mut self, keys: &[u8]) -> usize {
        let terminal = self.terminal();
        let from = terminal.position();
        terminal
            .session
            .write(keys)
            .expect("write to the lab's terminal");
        from
    }

    /// Types `text` and leaves it with Ctrl-C. Returns what
    /// [`Lab::type_keys`] does, for [`Lab::prompt_after`].
    ///
    /// zsh looks whether it was interrupted, and only then waits for a key: a
    /// signal between the two does nothing until the next key. Right behind a
    /// prompt, where nobody but a test types, that is one press of a hundred.
    /// It is pressed again then, as a person would.
    pub fn leave_line(&mut self, text: &str) -> usize {
        const ANSWER: Duration = Duration::from_secs(5);
        let from = self.type_keys(format!("{text}\x03").as_bytes());
        let answered = |heard: &[u8]| scan_marks(heard).iter().any(|mark| mark.is("133;A"));
        if !self.terminal().hears(from, ANSWER, answered) {
            self.terminal().type_keys(b"\x03");
        }
        from
    }

    /// Wait for the next prompt after keys sent with [`Lab::type_keys`],
    /// which returned `from`.
    pub fn prompt_after(&mut self, from: usize) -> Turn {
        self.wait_for_prompt(from, Instant::now(), PATIENCE)
            .unwrap_or_else(|problem| panic!("{}: {problem}", self.shell.name()))
    }

    /// The terminal of the lab's tab.
    pub fn terminal(&mut self) -> &mut Terminal {
        self.terminal.as_mut().expect("lab is running")
    }

    /// The terminal of the tab that was there first: see [`Earlier`].
    pub fn earlier_tab(&mut self) -> &mut Terminal {
        self.earlier.as_mut().expect("this lab met no earlier tab")
    }

    /// Ask every few milliseconds until `ready` says yes; `false` when it
    /// has not within `limit`. For states only tmux knows.
    pub fn wait_until(&self, limit: Duration, mut ready: impl FnMut(&Lab) -> bool) -> bool {
        const POLL: Duration = Duration::from_millis(5);
        let started = Instant::now();
        while !ready(self) {
            if started.elapsed() >= limit {
                return false;
            }
            std::thread::sleep(POLL);
        }
        true
    }

    /// Collect output until a prompt mark that starts at or after `from` has
    /// arrived and the prompt has been drawn. `limit` counts from `started`.
    ///
    /// Drawn means, on the pty itself: the mark that ends the prompt has come,
    /// from a hook that sends one there, and from any other the prompt text
    /// behind the first mark in the stream. Inside tmux the client's stream proves nothing (tmux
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
            let seen = &self.terminal.as_ref().expect("lab is running").seen;
            let marks = scan_marks(&seen[from..]);
            if let Some(mark) = marks.iter().find(|mark| mark.is("133;A")) {
                let prompt_after = *prompt_after.get_or_insert(started.elapsed());
                // A hook that says its version ends the prompt with a mark.
                let ends = marks
                    .iter()
                    .find(|end| end.start >= mark.end && end.is("133;B"));
                let says_so = mark.body.contains(";v=");
                let end = match self.place {
                    _ if says_so && ends.is_none() => None,
                    Place::Direct if says_so => ends.map(|end| end.end),
                    Place::Direct => find(&seen[from + mark.end..], prompt)
                        .map(|at| mark.end + at + prompt.len()),
                    Place::Tmux => self.pane_shows_prompt().then(|| seen.len() - from),
                };
                if let Some(end) = end {
                    return Ok(Turn {
                        bytes: seen[from..from + end].to_vec(),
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
            let terminal = self.terminal();
            let chunk = match patience {
                Some(patience) => terminal.output.recv_timeout(patience),
                None => Err(RecvTimeoutError::Timeout),
            };
            match chunk {
                Ok(chunk) => terminal.seen.extend_from_slice(&chunk),
                Err(RecvTimeoutError::Timeout) if started.elapsed() < limit => {}
                Err(error) => {
                    let why = match error {
                        RecvTimeoutError::Timeout => "no prompt within",
                        RecvTimeoutError::Disconnected => "the terminal closed after",
                    };
                    return Err(format!(
                        "{why} {:?}; received:\n{}",
                        started.elapsed(),
                        show(&terminal.seen[from..])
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
    ///
    /// One row of the machine's own is left out. The bash of macOS 27 says
    /// `bash: child setpgid (95262 to 95262): Operation not permitted` at one
    /// in some 500 commands, with nothing of the app's loaded, and then runs
    /// the command.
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
        let rows: Vec<&str> = text
            .lines()
            .map(str::trim_end)
            .filter(|row| !row.starts_with("bash: child setpgid ("))
            .collect();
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
                started.elapsed() < PATIENCE,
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

    /// From now on count how often the shell runs tmux: see
    /// [`Lab::tmux_calls`]. The lab's own calls do not count.
    pub fn count_tmux_calls(&self) {
        let tmux = self.tmux.as_ref().expect("this lab has no tmux");
        let script = format!(
            "echo \"$*\" >> {}\nexec {} \"$@\"",
            sh_quote(&self.tmux_call_log().display().to_string()),
            sh_quote(&tmux.display().to_string())
        );
        fs::write(self.tmux_call_log(), "").expect("log of tmux calls");
        self.add_program("tmux", &script);
    }

    /// The arguments of every call since [`Lab::count_tmux_calls`].
    pub fn tmux_calls(&self) -> Vec<String> {
        let log = fs::read_to_string(self.tmux_call_log()).expect("log of tmux calls");
        log.lines().map(str::to_owned).collect()
    }

    fn tmux_call_log(&self) -> PathBuf {
        self.root.join("tmux-calls")
    }

    /// Add lines to the user's rc file of a local tab, for the next shell.
    pub fn add_to_rc(&self, lines: &str) {
        let path = self.home().join(self.shell.login_rc_file());
        let rc = fs::read_to_string(&path).expect("the rc file of a local tab");
        fs::write(&path, format!("{rc}{lines}\n")).expect("user rc");
    }

    /// Replace the shell of a local tab by a new one that is started the same
    /// way. `env` is what stands behind `env` in the command: `NAME=value`
    /// words. For what a shell has to find when it starts. Returns what came
    /// up to its first prompt.
    pub fn restart_shell(&mut self, env: &str) -> Turn {
        assert!(!self.local_start.is_empty(), "this lab is no local tab");
        let start: Vec<String> = self.local_start.iter().map(|word| sh_quote(word)).collect();
        // From a file: the line is too long to be typed safely.
        let command = format!("exec /usr/bin/env {env} {}\n", start.join(" "));
        fs::write(self.home().join("restart"), command).expect("command that starts a shell");
        self.run_line(". ~/restart")
    }

    /// Close the lab's terminals and stop nothing else: what the end of a
    /// test run that is killed does to a lab.
    pub fn close_terminal(&mut self) {
        for terminal in [self.terminal.take(), self.earlier.take()]
            .into_iter()
            .flatten()
        {
            let _ = terminal.session.close();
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

    /// Output of a tmux command on the lab's own server.
    pub fn tmux(&self, args: &[&str]) -> String {
        self.try_tmux(args)
            .unwrap_or_else(|| panic!("tmux {args:?} failed"))
    }

    /// As [`Lab::tmux`]; `None` if the command fails.
    pub fn try_tmux(&self, args: &[&str]) -> Option<String> {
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
        self.close_terminal();
    }
}

/// The script the app sends to a host for a persistent tab, taken from the
/// app itself so the lab cannot drift from what ships. Two things differ:
/// every tmux call names the lab's socket, and the configuration it writes
/// for a new server has the lab's one line.
pub fn persistent_tab_script() -> String {
    in_the_lab(&ssh_persistent_wrapper_script(TMUX_SESSION))
}

/// The same for a host whose shell integration is switched off.
pub fn plain_tab_script() -> String {
    in_the_lab(&ssh_persistent_plain_script(TMUX_SESSION))
}

/// The command as a tmux gets it that does not know `options`. Such a tmux
/// has no switch for the passthrough envelope either: it always takes it
/// off, so the lab switches that on itself.
fn on_an_older_tmux(command: String, options: &[&str]) -> String {
    let mut command = command;
    for option in options {
        let unknown = command.replace(option, &format!("no-{option}"));
        assert_ne!(unknown, command, "the command does not mention {option}");
        command = unknown;
    }
    if options.contains(&"allow-passthrough") {
        let (_, end) = tmux_conf_span(&command);
        command.insert_str(end, "set -g allow-passthrough on\n");
    }
    command
}

fn in_the_lab(command: &str) -> String {
    let command = on_lab_socket(command);
    let (start, end) = tmux_conf_span(&command);
    let conf = lab_conf(&command[start..end]);
    format!("{}{conf}{}", &command[..start], &command[end..])
}

/// The tmux configuration that command gives a new server.
fn persistent_tab_tmux_conf() -> String {
    let command = on_lab_socket(&ssh_persistent_wrapper_script(TMUX_SESSION));
    let (start, end) = tmux_conf_span(&command);
    command[start..end].to_owned()
}

/// Where the lines of the tmux configuration are in the persistent tab's
/// command: from the first to the line feed of the last.
fn tmux_conf_span(command: &str) -> (usize, usize) {
    let open = "<<'TETHRA_TMUX_EOF'\n";
    let close = "\nTETHRA_TMUX_EOF\n";
    assert_eq!(
        (
            command.matches(open).count(),
            command.matches(close).count()
        ),
        (1, 1),
        "the command writes one tmux configuration"
    );
    let start = command.find(open).expect("counted above") + open.len();
    let end = command.find(close).expect("counted above") + 1;
    assert!(start < end, "the tmux configuration is empty");
    (start, end)
}

/// A tmux configuration with the lab's one line of its own. tmux is a
/// daemon, and a test run that is killed drops no lab: with this the server
/// ends when its last client, a terminal of the lab, is gone.
fn lab_conf(conf: &str) -> String {
    assert!(conf.ends_with('\n'), "a configuration ends its last line");
    format!("{conf}set -s exit-unattached on\n")
}

/// Text that calls tmux on the app's socket, changed to call it on the
/// lab's. A call left on the app's socket would reach for a server that is
/// not the lab's, so one that this does not recognise is an error.
fn on_lab_socket(text: &str) -> String {
    let lab = format!("-L {TMUX_LABEL} ");
    let moved = text.replace("-L tethra ", &lab);
    let left = moved
        .match_indices("-L tethra")
        .filter(|(at, _)| !moved[*at..].starts_with(&lab))
        .count();
    assert_eq!(left, 0, "a tmux call still names the app's socket");
    moved
}

/// What the labs take from the machine, in one line: the system, the version
/// of each program, the files of [`SYSTEM_FILES`] that are there, whether the
/// terminal of a tmux pane is known, and the locale. `?` stands for what
/// nobody here can say.
pub fn machine() -> &'static str {
    static MACHINE: OnceLock<String> = OnceLock::new();
    MACHINE.get_or_init(|| {
        let says = |program: &Path, words: &[&str]| -> String {
            let output = Command::new(program).args(words).output();
            let text = output.map_or(String::new(), |output| {
                String::from_utf8_lossy(&output.stdout).into_owned()
            });
            text.lines().next().unwrap_or("?").to_owned()
        };
        let version = |name: &str, dirs: &[&str], word: &str| {
            look_for(name, dirs).map_or("?".to_owned(), |path| says(&path, &[word]))
        };
        let files: Vec<&str> = SYSTEM_FILES
            .into_iter()
            .filter(|file| Path::new(file).exists())
            .collect();
        // Without its description zsh draws in a pane as on a typewriter.
        let pane_terminal = Command::new("infocmp").arg("tmux-256color").output();
        let pane_terminal = match pane_terminal {
            Ok(output) if output.status.success() => "known",
            _ => "unknown",
        };
        format!(
            "machine: {}; {}; {}; dash: {}; {}; {}; tmux-256color {pane_terminal}; LANG={}",
            says(Path::new("uname"), &["-srm"]),
            version("zsh", &SHELL_DIRS, "--version"),
            version("bash", &SHELL_DIRS, "--version"),
            // dash does not know its version; Debian's list of packages does.
            says(Path::new("dpkg-query"), &["-W", "dash"]),
            version("tmux", &TMUX_DIRS, "-V"),
            files.join(" "),
            utf8_locale(),
        )
    })
}

/// The UTF-8 locale of a lab that has one. Every Mac has the first of these;
/// a Linux machine may have only the second, and a shell that is given a
/// locale its machine does not have works in none without a word.
fn utf8_locale() -> &'static str {
    static LOCALE: OnceLock<&'static str> = OnceLock::new();
    LOCALE.get_or_init(|| {
        let known = Command::new("locale").arg("-a").output();
        let known = known.map_or(String::new(), |output| {
            // Linux writes `en_US.utf8`.
            String::from_utf8_lossy(&output.stdout).replace(".utf8", ".UTF-8")
        });
        let [usual, other] = ["en_US.UTF-8", "C.UTF-8"];
        if known.lines().any(|name| name == other) && !known.lines().any(|name| name == usual) {
            other
        } else {
            usual
        }
    })
}

fn look_for(name: &str, dirs: &[&str]) -> Option<PathBuf> {
    dirs.iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|path| path.is_file())
}

/// The program's path, or `None` (after saying so) when it is not installed.
fn installed(name: &str, dirs: &[&str]) -> Option<PathBuf> {
    let found = look_for(name, dirs);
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

/// Where `needle` first is in `haystack`.
pub fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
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

/// What the app makes of a session's output: its marks, read by the parser
/// the app uses. `key` is the 32 digits of a session that has one. The bytes
/// go in as a terminal hands them over, in pieces, and the piece must not
/// matter.
pub fn read_marks(bytes: &[u8], key: &str) -> Vec<ShellMark> {
    let read = |pieces: usize| {
        let mut parser = ShellMarkParser::with_key(MarkKey::from_hex(key));
        let marks: Vec<ShellMark> = bytes
            .chunks(pieces)
            .flat_map(|piece| parser.push(piece))
            .collect();
        assert_eq!(parser.is_verified(), !key.is_empty(), "the session's key");
        marks
    };
    let marks = read(4096);
    assert_eq!(read(7), marks, "the same marks from smaller pieces");
    if let Some(key) = MarkKey::from_hex(key) {
        // What the app hands on to a screen has no key in it.
        let mut cutter = KeyCutter::new(&key);
        let mut shown = Vec::new();
        cutter.push(bytes, |piece| shown.extend_from_slice(piece));
        let signed = format!(";k={}", key.expose());
        assert!(
            find(&shown, signed.as_bytes()).is_none(),
            "the key is shown"
        );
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
    /// The empty row between a command and the next prompt: one line end, the
    /// last thing before the prompt mark. It has to be there.
    pub row: bool,
}

impl ResetRules {
    /// For a shell the app has asked for the empty row, as it does unless the
    /// user has said otherwise.
    pub const ROW: ResetRules = ResetRules {
        erase_below: false,
        row: true,
    };
}

/// What bash 5's readline writes after `PROMPT_COMMAND` and before `PS1`:
/// bracketed paste on. The hook has already ended its row.
const BASH_PASTE_ON: &[u8] = b"\x1b[?2004h";

/// Check that the bytes a hook wrote before a prompt cannot move the cursor
/// or erase anything: outside OSC and DCS strings they may only reset modes.
///
/// Allowed: the plain letters back (ESC ( B and shift in), SGR reset, show
/// cursor, the mouse and focus reporting modes and
/// bracketed paste off, the two keyboard protocol resets, synchronized output off, the triple
/// save cursor / reset scroll region / restore cursor, and the erase of
/// [`ResetRules`]. Everything else is an error that names the first
/// offender: a carriage return, any other cursor movement or erase, leaving
/// the alternate screen, printable text.
///
/// zsh prints its end-of-line mark and returns the carriage itself before it
/// runs any hook; those bytes are zsh's, so they are skipped first.
pub fn check_prompt_reset(shell: Shell, bytes: &[u8], rules: ResetRules) -> Result<(), String> {
    const MODE_RESETS: [&[u8]; 12] = [
        b"[0m", b"[?25h", b"[?1000l", b"[?1002l", b"[?1003l", b"[?1006l", b"[?1015l", b"[?1004l",
        b"[?2004l", b"[>4m", b"[<u", b"[?2026l",
    ];
    let bytes = match shell {
        Shell::Zsh => skip_zsh_end_of_line_mark(bytes),
        // bash 5 turns bracketed paste on after PROMPT_COMMAND returns and
        // before it draws PS1. The hook has already written the empty row.
        Shell::Bash => bytes.strip_suffix(BASH_PASTE_ON).unwrap_or(bytes),
        Shell::Dash => bytes,
    };
    let fail = |what: &str| Err(format!("{what} in {}", show(bytes)));
    let bytes = match bytes.strip_suffix(b"\r\n") {
        // The blanks go that zsh has filled the row with.
        Some(rest) if rules.row && shell == Shell::Zsh => {
            rest.strip_suffix(b"\x1b[K").unwrap_or(rest)
        }
        Some(rest) if rules.row => rest,
        None if rules.row => return fail("no empty row"),
        _ => bytes,
    };
    let mut erases = 0;
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        if let Some(letters) = [&b"\x1b(B"[..], b"\x0f"]
            .iter()
            .find(|letters| rest.starts_with(letters))
        {
            at += letters.len();
            continue;
        }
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
