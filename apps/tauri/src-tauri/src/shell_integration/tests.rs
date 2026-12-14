//! A local tab beside the login shell that the system's own terminal starts:
//! the same files in the same order, the same history file, the same state at
//! the prompt. Real zsh and bash on a real pty, with a HOME of the test's own
//! that holds every start-up file; the files of whoever runs the tests are
//! never read.

use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use platform::{LocalPty, PtySize, ShellSpec};
use platform_desktop::DesktopLocalPty;
use uuid::Uuid;

use super::{
    OpenToOthers, current_user, private_directory, start_directory, wrap, wrap_local_shell,
};

/// How long a shell may take to do something it must do. Only a test that
/// fails waits this long.
const PATIENCE: Duration = Duration::from_secs(30);

/// The prompt of every test account.
const PROMPT: &str = "ready> ";

/// Says which tab [`a_tab_in_a_process_of_its_own`] is to open. The name is
/// not one of the app's, which a test may look for in the shell.
const TAB: &str = "START_UP_TEST_TAB";

/// A line the user types, to be found in the history.
const PROBE: &str = "true history-probe";

/// A directory of the test's own with a HOME in it.
struct Account {
    root: PathBuf,
}

/// How to open a tab, and what to type there.
#[derive(Clone, Copy)]
struct Tab<'a> {
    shell: &'a Path,
    /// As the app starts the shell, or as the system's own terminal does.
    app: bool,
    login: bool,
    /// What the app finds in its environment, beyond what one started from the
    /// Dock has.
    env: &'a [(&'a str, &'a str)],
    /// The content of `~/look`, for a typed line to run.
    look: &'a str,
    /// A line at each prompt. The last one has to end the shell.
    typed: &'a [&'a str],
}

impl Tab<'_> {
    /// A tab as the app opens it unless it is told otherwise.
    fn of(shell: &Path) -> Tab<'_> {
        Tab {
            shell,
            app: true,
            login: true,
            env: &[],
            look: "",
            typed: &["exit"],
        }
    }
}

/// What a tab left behind.
#[derive(Debug)]
struct Visit {
    /// The start-up files that ran, in order.
    files: Vec<String>,
    /// What the typed lines wrote into `~/state`.
    state: Vec<String>,
    /// Where the history probe was saved.
    saved_in: Vec<String>,
    /// Everything the terminal received.
    terminal: String,
}

impl Account {
    /// `files` are paths under HOME and their content. Each file also writes
    /// down that it ran and what ZDOTDIR was to it.
    fn new(files: &[(&str, &str)]) -> Account {
        let root = std::env::temp_dir().join(format!("tethra-account-{}", Uuid::now_v7()));
        fs::create_dir_all(root.join("home")).expect("a home");
        fs::create_dir_all(root.join("tmp")).expect("a directory for temporary files");
        // Shells report directories with symlinks resolved.
        let account = Account {
            root: root.canonicalize().expect("the account's path"),
        };
        for (file, lines) in files {
            let path = account.home().join(file);
            fs::create_dir_all(path.parent().expect("under HOME")).expect("directory");
            let note = format!("echo \"{file} zdotdir=${{ZDOTDIR-unset}}\" >> \"$HOME/trace\"");
            fs::write(&path, format!("{note}\n{lines}\n")).expect("start-up file");
        }
        account
    }

    fn home(&self) -> PathBuf {
        self.root.join("home")
    }

    fn visit(&self, tab: &Tab) -> Visit {
        fs::write(self.root.join("typed"), tab.typed.join("\n")).expect("the lines to type");
        fs::write(self.home().join("look"), tab.look).expect("a file to run");
        let run = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "shell_integration::tests::a_tab_in_a_process_of_its_own",
                "--nocapture",
            ])
            .current_dir(&self.root)
            .env_clear()
            .env("HOME", self.home())
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("TMPDIR", self.root.join("tmp"))
            .env("SHELL", tab.shell)
            // For the system's own files: those of a Mac save the shell's
            // session and warn about the old bash, Ubuntu's start zsh's
            // completion, which may ask a question at the terminal.
            .env("SHELL_SESSIONS_DISABLE", "1")
            .env("BASH_SILENCE_DEPRECATION_WARNING", "1")
            .env("skip_global_compinit", "1")
            .env(TAB, if tab.app { "app" } else { "native" })
            .env("START_UP_TEST_LOGIN", if tab.login { "1" } else { "" })
            .envs(tab.env.iter().copied())
            .output()
            .expect("run the tab");
        let report = String::from_utf8_lossy(&run.stdout);
        assert!(
            run.status.success() && report.contains(" 1 passed"),
            "{}: {report}{}",
            tab.shell.display(),
            String::from_utf8_lossy(&run.stderr)
        );
        let read = |path: &str| {
            let text = fs::read_to_string(self.root.join(path)).unwrap_or_default();
            // So that two accounts can be compared.
            text.replace(&self.home().display().to_string(), "~")
        };
        let visit = Visit {
            files: read("home/trace").lines().map(str::to_owned).collect(),
            state: read("home/state").lines().map(str::to_owned).collect(),
            saved_in: self.files_with(PROBE),
            terminal: read("terminal"),
        };
        // No error of a start-up file of the app's, which would name a part
        // of it.
        assert!(!visit.terminal.contains("tethra_"), "{}", visit.terminal);
        visit
    }

    /// The files in HOME and in the temporary directory that hold `text`.
    fn files_with(&self, text: &str) -> Vec<String> {
        let mut found = Vec::new();
        let mut directories = vec![self.home(), self.root.join("tmp")];
        while let Some(directory) = directories.pop() {
            for entry in fs::read_dir(directory).expect("directory").flatten() {
                let path = entry.path();
                if entry.file_type().expect("file type").is_dir() {
                    directories.push(path);
                } else if fs::read(&path)
                    .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).contains(text))
                {
                    let name = path.strip_prefix(&self.root).expect("under the account");
                    found.push(name.display().to_string());
                }
            }
        }
        found.sort();
        found
    }
}

impl Drop for Account {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Visit {
    /// The marks the terminal received, by their letter, with the exit status
    /// after a `D`.
    fn marks(&self) -> String {
        let letters: Vec<String> = self
            .terminal
            .split("\u{1b}]133;")
            .skip(1)
            .map(|rest| {
                let body = rest.split(['\u{7}', '\u{1b}']).next().unwrap_or_default();
                // A shell with a key ends the mark with it, behind another `;`.
                match body
                    .strip_prefix("D;")
                    .and_then(|rest| rest.split(';').next())
                {
                    Some(status) => format!("D{status}"),
                    None => body.chars().take(1).collect(),
                }
            })
            .collect();
        letters.join(" ")
    }
}

/// Not a test. One that opens a tab runs this again in a process of its own:
/// the wrapper reads the environment of its process and the shell inherits
/// it, and that of the test run is the one of whoever runs it.
#[test]
fn a_tab_in_a_process_of_its_own() {
    let Ok(kind) = std::env::var(TAB) else {
        return;
    };
    let home = PathBuf::from(std::env::var("HOME").expect("HOME"));
    let login = std::env::var("START_UP_TEST_LOGIN").is_ok_and(|value| value == "1");
    // What the app asks for when a local tab opens.
    let mut spec = ShellSpec {
        program: PathBuf::from(std::env::var("SHELL").expect("SHELL")),
        args: if login { vec!["-l".into()] } else { Vec::new() },
        cwd: Some(home.clone()),
        env: Vec::new(),
    };
    match kind.as_str() {
        "app" => spec = wrap_local_shell(spec, true),
        _ => spec.args.push("-i".into()),
    }
    let (mut session, mut output) = DesktopLocalPty
        .spawn(spec, PtySize::new(120, 30))
        .expect("spawn");

    let root = home.parent().expect("the account's directory");
    let typed = fs::read_to_string(root.join("typed")).expect("the lines to type");
    let mut lines = typed.lines();
    let mut received = Vec::new();
    let mut answered = 0;
    let mut last = Instant::now();
    loop {
        let text = String::from_utf8_lossy(&received).into_owned();
        match output.try_recv() {
            Ok(chunk) => {
                received.extend_from_slice(&chunk);
                last = Instant::now();
                continue;
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                fs::write(root.join("terminal"), &text).expect("save what was received");
                let left: Vec<&str> = lines.collect();
                assert!(left.is_empty(), "ended before {left:?}; received:\n{text}");
                return;
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Empty) => {}
        }
        if text.matches(PROMPT).count() > answered
            && let Some(line) = lines.next()
        {
            answered += 1;
            session
                .write(format!("{line}\r").as_bytes())
                .expect("write");
        }
        assert!(
            last.elapsed() < PATIENCE,
            "nothing more came after:\n{}",
            text.replace('\u{1b}', "ESC")
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The shell, or `None` (said out loud) on a machine without it.
fn installed(name: &str) -> Option<PathBuf> {
    let found = ["/bin", "/usr/bin"]
        .iter()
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

/// Open the same tab as the system's own terminal would and as the app does,
/// each in a new account with `files`, and compare what can be compared.
/// Returns the app's.
fn same_as_native(files: &[(&str, &str)], tab: &Tab) -> Visit {
    let native = Account::new(files).visit(&Tab { app: false, ..*tab });
    let app = Account::new(files).visit(&Tab { app: true, ..*tab });
    assert_eq!(app.files, native.files, "{}", app.terminal);
    // The only option that the app sets in bash: it goes with what Tab does there.
    let of_tab = |line: &String| {
        line.replace(
            "no_empty_cmd_completion\ton",
            "no_empty_cmd_completion\toff",
        )
    };
    let state: Vec<String> = app.state.iter().map(of_tab).collect();
    assert_eq!(state, native.state, "{}", app.terminal);
    assert_eq!(app.saved_in, native.saved_in);
    assert_eq!(native.marks(), "");
    app
}

/// What zsh says about itself, and what a zsh started from it finds.
const ZSH_STATE: &str = r#"{
  echo "zdotdir=${ZDOTDIR-unset} ${(t)ZDOTDIR} histfile=$HISTFILE login=$options[login]"
  setopt
  zsh -c 'echo "a child has zdotdir=${ZDOTDIR-unset}"'
} > ~/state
"#;

/// The prompt shows the status of the last command, which is the last one of
/// the start-up files at first.
const ZSH_RC: &str = "PS1='%? ready> '\nsetopt prompt_subst auto_cd hist_ignore_dups";

#[test]
fn zsh_start_up_matches_a_native_login_shell() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    let files = [
        (".zshenv", ""),
        (".zprofile", ""),
        (".zshrc", ZSH_RC),
        (".zlogin", ""),
        (".zlogout", ""),
    ];
    let app = same_as_native(
        &files,
        &Tab {
            look: ZSH_STATE,
            typed: &[PROBE, ". ~/look", "exit"],
            ..Tab::of(&shell)
        },
    );
    // `.zshenv` a second time is the child's.
    let order = [
        ".zshenv",
        ".zprofile",
        ".zshrc",
        ".zlogin",
        ".zshenv",
        ".zlogout",
    ];
    assert_eq!(app.files, order.map(|file| format!("{file} zdotdir=unset")));
    assert!(app.state[0].ends_with(" login=on"), "{}", app.state[0]);
    assert_eq!(app.marks(), "G A B C D0 G A B C D0 G A B C");
}

/// The usual ways to keep zsh's files out of HOME: a `.zshenv` that says
/// where they are, and an environment that does.
#[test]
fn zsh_finds_files_that_are_kept_elsewhere() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    let rc = format!("{ZSH_RC}\nHISTFILE=$ZDOTDIR/history HISTSIZE=50 SAVEHIST=50");
    let files = [
        (".zshrc", "echo the wrong file"),
        ("config/.zprofile", ""),
        ("config/.zshrc", rc.as_str()),
        ("config/.zlogin", ""),
        ("config/.zlogout", ""),
    ];
    let typed: &[&str] = &[PROBE, ". ~/look", "exit"];
    let order = [
        "config/.zprofile",
        "config/.zshrc",
        "config/.zlogin",
        "config/.zlogout",
    ];

    for set in ["ZDOTDIR=~/config", "export ZDOTDIR=~/config"] {
        let mut files = files.to_vec();
        files.push((".zshenv", set));
        let app = same_as_native(
            &files,
            &Tab {
                look: ZSH_STATE,
                typed,
                ..Tab::of(&shell)
            },
        );
        let mine: Vec<&str> = app
            .files
            .iter()
            .filter_map(|line| line.strip_suffix(" zdotdir=~/config"))
            .filter(|file| *file != ".zshenv")
            .collect();
        assert_eq!(mine, order);
        assert_eq!(app.saved_in, ["home/config/history"]);
        assert_eq!(app.marks(), "G A B C D0 G A B C D0 G A B C");
    }

    // The app's own environment names the directory.
    let visits = [false, true].map(|app| {
        let account = Account::new(&files);
        let config = account.home().join("config").display().to_string();
        account.visit(&Tab {
            app,
            env: &[("ZDOTDIR", &config)],
            look: ZSH_STATE,
            typed,
            ..Tab::of(&shell)
        })
    });
    let [native, app] = visits;
    assert_eq!(app.files, native.files, "{}", app.terminal);
    assert_eq!(
        app.files,
        order.map(|file| format!("{file} zdotdir=~/config"))
    );
    assert_eq!(app.state, native.state);
    assert_eq!(app.saved_in, ["home/config/history"]);
    assert_eq!(app.marks(), "G A B C D0 G A B C D0 G A B C");
}

/// Release 0.5.1 left its own directory in `ZDOTDIR`, and the note that the
/// hook is loaded is passed on by every tab. An app started from a tab has
/// both, and neither is the user's.
#[test]
fn an_app_started_from_a_tab_opens_tabs_like_any_other() {
    for (name, rc) in [("zsh", ".zshrc"), ("bash", ".bash_profile")] {
        let Some(shell) = installed(name) else {
            continue;
        };
        let account = Account::new(&[(rc, "PS1='ready> '")]);
        let old = account.root.join("tmp/tethra-shell-integration/zdot");
        fs::create_dir_all(&old).expect("directory");
        fs::write(old.join(".zshrc"), "echo the wrong file; PS1='ready> '\n").expect("file");
        let app = account.visit(&Tab {
            env: &[
                ("ZDOTDIR", &old.display().to_string()),
                ("TETHRA_SHELL_INTEGRATION", "1"),
            ],
            typed: &["false", "exit"],
            ..Tab::of(&shell)
        });
        assert!(!app.terminal.contains("the wrong file"), "{}", app.terminal);
        assert_eq!(app.marks(), "G A B C D1 G A B C", "{name}");
    }
}

/// What the app hands to the shell is gone when the first file of the user's
/// runs, so that nothing sensitive can be read there or passed on.
#[test]
fn the_users_files_see_nothing_of_the_apps() {
    let leaks = "env | grep '^TETHRA_' >> ~/state\nset | grep '^TETHRA_' >> ~/state";
    for (name, first, rc) in [
        ("zsh", ".zshenv", ".zshrc"),
        ("bash", ".bash_profile", ".bashrc"),
    ] {
        let Some(shell) = installed(name) else {
            continue;
        };
        let first_lines = match name {
            "bash" => format!("{leaks}\n. ~/.bashrc"),
            _ => leaks.to_owned(),
        };
        let account = Account::new(&[
            (first, &first_lines),
            (rc, &format!("PS1='ready> '\n{leaks}")),
        ]);
        let app = account.visit(&Tab {
            env: &[("TETHRA_SHELL_INTEGRATION", "1")],
            ..Tab::of(&shell)
        });
        assert_eq!(app.files.len(), 2, "{:?}", app.files);
        assert_eq!(app.state, Vec::<String>::new(), "{name}");
        assert_eq!(app.marks(), "G A B C");
    }
}

/// Start-up files that replace, switch off or shadow what the hook builds on.
#[test]
fn zsh_marks_survive_the_users_files() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    for (what, zshrc, zlogin) in [
        (
            "the list of prompt functions is assigned",
            "mine() { echo mine >> ~/state }\nprecmd_functions=(mine)",
            "",
        ),
        (
            "both lists are emptied last",
            "",
            "precmd_functions=() preexec_functions=()",
        ),
        (
            "a function of the name",
            "precmd() { echo mine >> ~/state }",
            "",
        ),
        ("the file returns early", "return 0\necho not reached", ""),
        (
            "other array and word rules",
            "setopt ksh_arrays sh_word_split no_unset warn_create_global",
            "",
        ),
        (
            "aliases for the hook's words",
            "alias local='echo BROKEN' typeset='echo BROKEN' printf='echo BROKEN'\n\
             alias -g -- '-n=BROKEN'",
            "",
        ),
        (
            "functions for the words that load it",
            "for word in source unset setopt sched; do\n\
             functions[$word]='echo BROKEN'\ndone",
            "",
        ),
        (
            "an event of the user's",
            "sched +0 'echo mine >> ~/state'\nsched +1:00:00 echo later",
            "",
        ),
    ] {
        let app = Account::new(&[
            (".zshrc", &format!("PS1='ready> '\n{zshrc}")),
            (".zlogin", zlogin),
        ])
        .visit(&Tab {
            typed: &["false", "exit"],
            ..Tab::of(&shell)
        });
        assert_eq!(
            app.marks(),
            "G A B C D1 G A B C",
            "{what}: {}",
            app.terminal
        );
        assert!(!app.terminal.contains("BROKEN"), "{what}: {}", app.terminal);
        if zshrc.contains("mine") {
            assert!(app.state.contains(&"mine".to_owned()), "{what}");
        }
    }
}

/// The first prompt shows the status of the last start-up command, also when
/// the hook is loaded by the event and not by the list of prompt functions.
#[test]
fn zsh_keeps_the_status_for_the_first_prompt() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    for rest in ["", "precmd_functions=()"] {
        let files = [
            (".zshrc", ZSH_RC),
            (".zlogin", &format!("{rest}\n(exit 7)")),
        ];
        let app = same_as_native(&files, &Tab::of(&shell));
        assert!(app.terminal.contains("7 ready> "), "{}", app.terminal);
        assert_eq!(app.marks(), "G A B C");
    }
}

/// `vared` in a start-up file runs zsh's timed events while it waits for a
/// key. The hook must not load there: its first marks would come long before
/// the first prompt.
#[test]
fn zsh_loads_the_hook_at_the_prompt_and_not_in_a_start_up_file() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    // The editor's own prompt is the one the test answers first. The shell is
    // given time to run an event that is due.
    let ask = "answer=; vared -p 'ready> ' answer; echo \"answer=$answer\"; PS1='ready> '";
    let app = Account::new(&[(".zshrc", ask)]).visit(&Tab {
        typed: &["yes", "exit"],
        ..Tab::of(&shell)
    });
    let (before, after) = app.terminal.split_once("answer=yes").expect("the answer");
    assert!(!before.contains("\u{1b}]133;"), "{}", app.terminal);
    assert!(after.contains("\u{1b}]133;A"), "{}", app.terminal);
    assert_eq!(app.marks(), "G A B C");
}

/// Ctrl-C in a prompt function ends the round of prompt functions. The end of
/// the command must have been reported by then.
#[test]
fn zsh_reports_a_command_before_the_users_prompt_functions_run() {
    let Some(shell) = installed("zsh") else {
        return;
    };
    let rc = "PS1='ready> '\nautoload -Uz add-zsh-hook\nslow() { echo in-slow }\n\
              add-zsh-hook precmd slow";
    let app = Account::new(&[(".zshrc", rc)]).visit(&Tab {
        typed: &["false", "exit"],
        ..Tab::of(&shell)
    });
    let ended = app.terminal.find("\u{1b}]133;D;1").expect("a D mark");
    let slow = app.terminal.rfind("in-slow").expect("the user's function");
    assert!(ended < slow, "{}", app.terminal);
}

/// What bash says about itself. That it is no login shell is known, and why
/// `logout` works all the same.
const BASH_STATE: &str = r#"{
  echo "histfile=$HISTFILE ps1=$PS1"
  declare -F | grep -v 'tethra\|logout'
  shopt | grep -v login_shell
} > ~/state
"#;

#[test]
fn bash_reads_only_the_first_profile_file() {
    let Some(shell) = installed("bash") else {
        return;
    };
    let ps1 = "PS1='ready> '";
    for (files, order) in [
        (
            &[
                (".bash_profile", ". ~/.bashrc"),
                (".bash_login", ""),
                (".profile", ""),
                (".bashrc", ps1),
            ][..],
            &[".bash_profile", ".bashrc"][..],
        ),
        (&[(".bash_login", ps1), (".profile", ps1)], &[".bash_login"]),
        (&[(".profile", ps1), (".bashrc", "")], &[".profile"]),
    ] {
        let app = same_as_native(
            files,
            &Tab {
                look: BASH_STATE,
                typed: &[PROBE, ". ~/look", "exit"],
                ..Tab::of(&shell)
            },
        );
        let order: Vec<String> = order
            .iter()
            .map(|file| format!("{file} zdotdir=unset"))
            .collect();
        assert_eq!(app.files, order);
        assert_eq!(app.saved_in, ["home/.bash_history"]);
        assert_eq!(app.marks(), "G A B C D0 G A B C D0 G A B C");
    }
}

#[test]
fn bash_logout_file_runs_at_exit() {
    let Some(shell) = installed("bash") else {
        return;
    };
    let files = [(".bash_profile", "PS1='ready> '"), (".bash_logout", "")];
    // With Ctrl-D, too. Neither a subshell that ends nor one in a pipe is the
    // shell that ends.
    for leave in ["exit", "logout", "\u{4}", "(exit 3); exit | cat; exit"] {
        let app = same_as_native(
            &files,
            &Tab {
                typed: &[leave],
                ..Tab::of(&shell)
            },
        );
        assert_eq!(
            app.files,
            [".bash_profile zdotdir=unset", ".bash_logout zdotdir=unset"],
            "{leave}"
        );
    }
}

/// Keys are the user's: those in the inputrc a start-up file names, and those
/// a start-up file binds, also where the hook binds the same one.
#[test]
fn bash_keeps_the_keys_the_user_chose() {
    let Some(shell) = installed("bash") else {
        return;
    };
    let keys = r#"bind -p | grep '"\\C-i"' > ~/state; bind -s >> ~/state"#;
    let typed: &[&str] = &[keys, "exit"];
    let tab = |profile: &str| {
        let account = Account::new(&[(".bash_profile", profile)]);
        fs::write(
            account.home().join("inputrc"),
            "\"\\C-t\": \"from the file\"\n\"\\C-g\": \"from the file\"\n",
        )
        .expect("an inputrc");
        account.visit(&Tab {
            typed,
            ..Tab::of(&shell)
        })
    };

    let named = "PS1='ready> '\nexport INPUTRC=~/inputrc";
    let app = tab(named);
    let mut state = app.state.clone();
    state.sort();
    assert_eq!(
        state,
        [
            r#""\C-g": "from the file""#,
            r#""\C-i": menu-complete"#,
            r#""\C-t": "from the file""#,
        ]
    );
    assert_eq!(app.marks(), "G A B C D0 G A B C");

    let bound = format!(
        "{named}\nbind '\"\\C-t\": \"bound\"'\nbind '\"\\t\": possible-completions'\n\
         PROMPT_COMMAND='true mine'\ntrap 'true mine' DEBUG"
    );
    let app = tab(&bound);
    let mut state = app.state.clone();
    state.sort();
    assert_eq!(
        state,
        [
            r#""\C-g": "from the file""#,
            r#""\C-i": possible-completions"#,
            r#""\C-t": "bound""#,
        ]
    );
    assert_eq!(app.marks(), "G A B C D0 G A B C");

    // So is a function of that name.
    let app = Account::new(&[(
        ".bash_profile",
        "PS1='ready> '\nbind() { builtin bind \"$@\"; }",
    )])
    .visit(&Tab {
        typed: &["declare -F bind > ~/state", "exit"],
        ..Tab::of(&shell)
    });
    assert_eq!(app.state, ["bind"]);
    assert_eq!(app.marks(), "G A B C D0 G A B C");
}

#[test]
fn bash_marks_survive_the_users_files() {
    let Some(shell) = installed("bash") else {
        return;
    };
    for (what, profile) in [
        (
            "PROMPT_COMMAND is assigned",
            "PROMPT_COMMAND='echo mine >> ~/state'",
        ),
        ("the file returns early", "return 0\necho not reached"),
        ("unset variables are errors", "set -u"),
        ("posix mode", "set -o posix"),
        (
            "aliases for the hook's words",
            "for word in printf local trap command unset shopt declare builtin; do\n\
             alias $word='echo BROKEN'\ndone",
        ),
        ("the wrapper around bind is gone", "unset -f bind"),
    ] {
        let app =
            Account::new(&[(".bash_profile", &format!("PS1='ready> '\n{profile}"))]).visit(&Tab {
                typed: &["true", "exit"],
                ..Tab::of(&shell)
            });
        assert_eq!(
            app.marks(),
            "G A B C D0 G A B C",
            "{what}: {}",
            app.terminal
        );
        assert!(!app.terminal.contains("BROKEN"), "{what}: {}", app.terminal);
        if profile.contains("mine") {
            assert!(app.state.contains(&"mine".to_owned()), "{what}");
        }
        assert!(!app.terminal.contains("bash: "), "{what}: {}", app.terminal);
    }
}

/// bash has one DEBUG trap. The hook needs it to see a command start, and a
/// file of the user's may have set it.
#[test]
fn bash_keeps_the_users_debug_trap_behind_the_hooks() {
    let Some(shell) = installed("bash") else {
        return;
    };
    for (what, first, profile) in [
        (
            "with quotes in it",
            "",
            "trap 'case $BASH_COMMAND in true) echo '\\''mine'\\'' >> ~/state ;; esac' DEBUG",
        ),
        (
            "set after the hook was loaded",
            "",
            "bind -l > /dev/null\ntrap '[ \"$BASH_COMMAND\" != true ] || echo mine >> ~/state' DEBUG",
        ),
        (
            "with the hook's in it, at the prompt",
            "before=$(trap -p DEBUG); before=${before#*\\'}; \
             trap \"${before%\\'*}; echo mine >> ~/state\" DEBUG",
            "",
        ),
    ] {
        let app =
            Account::new(&[(".bash_profile", &format!("PS1='ready> '\n{profile}"))]).visit(&Tab {
                typed: &[
                    if first.is_empty() { "true" } else { first },
                    "true",
                    "trap -p DEBUG >> ~/state",
                    "exit",
                ],
                ..Tab::of(&shell)
            });
        let marks = "G A B C D0 G A B C D0 G A B C D0 G A B C";
        assert_eq!(app.marks(), marks, "{what}");
        assert!(app.state.contains(&"mine".to_owned()), "{what}");
        let trap = app.state.join("\n");
        assert_eq!(trap.matches("__tethra_debug").count(), 1, "{what}: {trap}");
        assert!(!app.terminal.contains("bash: "), "{what}: {}", app.terminal);
    }
}

/// An app started from the Dock has no locale, and bash, unlike zsh on a Mac,
/// is given none by the system's files.
#[test]
fn bash_has_a_utf8_locale() {
    let Some(shell) = installed("bash") else {
        return;
    };
    let name = "caf\u{e9}-\u{65e5}\u{672c}.txt";
    let account = Account::new(&[(".bash_profile", "PS1='ready> '")]);
    fs::write(account.home().join(name), "").expect("a file");
    let app = account.visit(&Tab {
        typed: &["locale charmap > ~/state; ls", "exit"],
        ..Tab::of(&shell)
    });
    assert_eq!(app.state, ["UTF-8"]);
    assert!(app.terminal.contains(name), "{}", app.terminal);

    // A locale the user has chosen is the user's, whatever it is.
    let app = Account::new(&[(".bash_profile", "PS1='ready> '")]).visit(&Tab {
        env: &[("LC_ALL", "C")],
        typed: &["locale charmap > ~/state", "exit"],
        ..Tab::of(&shell)
    });
    assert_ne!(app.state, ["UTF-8"]);
}

/// "Login shell" switched off in the settings.
#[test]
fn a_shell_that_is_no_login_shell_reads_what_one_reads() {
    let files = [
        (".zshenv", ""),
        (".zprofile", ""),
        (".zshrc", "PS1='ready> '"),
        (".zlogin", ""),
        (".zlogout", ""),
        (".bash_profile", ""),
        (".bashrc", "PS1='ready> '"),
        (".bash_logout", ""),
    ];
    for (name, read) in [
        ("zsh", &[".zshenv", ".zshrc"][..]),
        ("bash", &[".bashrc"][..]),
    ] {
        let Some(shell) = installed(name) else {
            continue;
        };
        let app = same_as_native(
            &files,
            &Tab {
                login: false,
                typed: &["false", "exit"],
                ..Tab::of(&shell)
            },
        );
        let read: Vec<String> = read
            .iter()
            .map(|file| format!("{file} zdotdir=unset"))
            .collect();
        assert_eq!(app.files, read);
        assert_eq!(app.marks(), "G A B C D1 G A B C");
    }
}

fn spec(program: &str) -> ShellSpec {
    ShellSpec {
        program: PathBuf::from(program),
        args: vec!["-l".into()],
        cwd: None,
        env: Vec::new(),
    }
}

/// Where a wrapped shell finds `name`, if the wrapper says anything about it.
fn told<'a>(spec: &'a ShellSpec, name: &str) -> Option<&'a str> {
    let last = spec.env.iter().rev().find(|(key, _)| key == name);
    last.map(|(_, value)| value.as_str())
}

const NOTHING: &dyn Fn(&str) -> Option<OsString> = &|_| None;

/// What is in the private directory, name and permissions.
fn private_files(home: &Path) -> Vec<(String, u32)> {
    let dir = home.join(".tethra/shell");
    let mut files: Vec<(String, u32)> = fs::read_dir(dir)
        .expect("the private directory")
        .map(|entry| entry.expect("entry"))
        .map(|entry| {
            let mode = entry.metadata().expect("metadata").mode() & 0o7777;
            (entry.file_name().to_string_lossy().into_owned(), mode)
        })
        .collect();
    files.sort();
    files
}

#[test]
fn start_up_files_are_in_a_directory_only_the_user_can_write() {
    let account = Account::new(&[]);
    let home = account.home();
    let dir = home.join(".tethra/shell");
    let zsh = wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    assert_eq!(told(&zsh, "ZDOTDIR"), dir.to_str());
    let bash = wrap(spec("/bin/bash"), false, Some(&home), NOTHING);
    assert_eq!(bash.args[1], dir.join("bashrc").display().to_string());

    for path in [home.join(".tethra"), dir.clone()] {
        let mode = fs::metadata(&path).expect("directory").mode() & 0o7777;
        assert_eq!(mode, 0o700, "{}", path.display());
    }
    let names = [
        ".zshenv",
        "bootstrap.ps1",
        "bashrc",
        "tethra.bash",
        "tethra.ps1",
        "tethra.zsh",
    ];
    assert_eq!(
        private_files(&home),
        names.map(|name| (name.to_owned(), 0o600))
    );

    // A file that is right is left alone, and one that is not is replaced by
    // a new one: a shell that is reading the old one still has all of it.
    let file = |name: &str| fs::metadata(dir.join(name)).expect("file").ino();
    let before = names.map(file);
    fs::write(dir.join("bashrc"), "something else").expect("write");
    wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    wrap(spec("/bin/bash"), false, Some(&home), NOTHING);
    let after = names.map(file);
    assert_eq!(after[0], before[0]);
    assert_eq!(after[1], before[1]);
    assert_ne!(after[2], before[2]);
    assert_eq!(after[3..], before[3..]);
    assert_eq!(
        private_files(&home),
        names.map(|name| (name.to_owned(), 0o600))
    );
}

#[test]
fn powershell_starts_with_the_hook_and_does_not_write_a_profile() {
    let account = Account::new(&[]);
    let home = account.home();
    let wrapped = wrap(spec("pwsh.exe"), true, Some(&home), NOTHING);
    assert_eq!(
        wrapped.args,
        [
            "-NoProfile",
            "-NoExit",
            "-Command",
            format!(". '{}'", home.join(".tethra/shell/bootstrap.ps1").display()),
        ]
    );
    let hook = told(&wrapped, "TETHRA_PWSH_HOOK").expect("the hook");
    assert!(hook.ends_with("tethra.ps1"), "{hook}");
    assert_eq!(told(&wrapped, "TETHRA_PROMPT_ROW"), Some("1"));
    assert!(told(&wrapped, "TETHRA_MARK_KEY").is_some());
    assert!(!home.join("Documents").exists());
    assert!(!home.join(".config").exists());
}

/// The right content is not enough: it has to stay right.
#[test]
fn a_start_up_file_that_others_could_change_is_replaced() {
    let account = Account::new(&[]);
    let home = account.home();
    let dir = home.join(".tethra/shell");
    wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    let open = dir.join(".zshenv");
    fs::set_permissions(&open, fs::Permissions::from_mode(0o666)).expect("permissions");
    let link = dir.join("tethra.zsh");
    fs::rename(&link, home.join("elsewhere")).expect("move");
    symlink(home.join("elsewhere"), &link).expect("link");

    let wrapped = wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    assert!(told(&wrapped, "ZDOTDIR").is_some());
    for path in [open, link] {
        let found = fs::symlink_metadata(&path).expect("there");
        assert!(found.is_file(), "{}", path.display());
        assert_eq!(found.mode() & 0o7777, 0o600, "{}", path.display());
    }
}

/// Scripts of the app make `~/.tethra` as well, with the user's umask. Where
/// that lets a group write, a member of it could swap what is inside.
#[test]
fn the_directory_above_is_closed_to_others() {
    let account = Account::new(&[]);
    let home = account.home();
    let above = home.join(".tethra");
    fs::create_dir_all(above.join("alerts")).expect("directory");
    fs::set_permissions(&above, fs::Permissions::from_mode(0o777)).expect("permissions");
    let wrapped = wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    assert!(told(&wrapped, "ZDOTDIR").is_some());
    assert_eq!(fs::metadata(&above).expect("there").mode() & 0o7777, 0o755);

    // It may be a link of the user's.
    let account = Account::new(&[]);
    let home = account.home();
    fs::create_dir(home.join("elsewhere")).expect("directory");
    symlink(home.join("elsewhere"), home.join(".tethra")).expect("link");
    let wrapped = wrap(spec("/bin/zsh"), false, Some(&home), NOTHING);
    assert!(told(&wrapped, "ZDOTDIR").is_some());
    assert!(home.join("elsewhere/shell/.zshenv").is_file());
}

/// In each of these somebody else could decide what the shell executes, or
/// there is no place for the files. The shell is then started as asked.
#[test]
fn a_shell_starts_as_asked_when_its_files_have_no_safe_place() {
    type Arrange = fn(&Path);
    let arrangements: [(&str, Arrange); 5] = [
        ("others can write to it", |dir| {
            fs::create_dir_all(dir).expect("directory");
            fs::set_permissions(dir, fs::Permissions::from_mode(0o770)).expect("permissions");
        }),
        ("it is a link", |dir| {
            fs::create_dir_all(dir.parent().expect("above")).expect("directory");
            let other = dir.with_file_name("other");
            fs::create_dir(&other).expect("directory");
            symlink(other, dir).expect("link");
        }),
        ("it is a file", |dir| {
            fs::create_dir_all(dir.parent().expect("above")).expect("directory");
            fs::write(dir, "").expect("file");
        }),
        ("a file cannot be replaced", |dir| {
            fs::create_dir_all(dir.join("tethra.zsh/in the way")).expect("directory");
            fs::create_dir_all(dir.join("tethra.bash/in the way")).expect("directory");
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).expect("permissions");
        }),
        ("there is no home", |dir| {
            let home = dir.ancestors().nth(2).expect("HOME");
            fs::remove_dir(home).expect("an empty home");
        }),
    ];
    for (what, arrange) in arrangements {
        for program in ["/bin/zsh", "/bin/bash"] {
            let account = Account::new(&[]);
            let home = account.home();
            let dir = home.join(".tethra/shell");
            arrange(&dir);
            let before = fs::read_dir(&dir).map(Iterator::count).ok();
            let wrapped = wrap(spec(program), false, Some(&home), NOTHING);
            assert_eq!(wrapped.args, ["-l"], "{what}");
            assert_eq!(wrapped.program, Path::new(program));
            for (name, _) in &wrapped.env {
                assert!(
                    name != "ZDOTDIR" && !name.starts_with("TETHRA_"),
                    "{what}: {name}"
                );
            }
            // It still gets what every shell gets, and leaves nothing behind.
            assert_eq!(told(&wrapped, "TERM_PROGRAM"), Some("Tethra"));
            let after = fs::read_dir(&dir).map(Iterator::count).ok();
            assert_eq!(after, before, "{what}");
        }
    }
    let wrapped = wrap(spec("/bin/zsh"), false, None, NOTHING);
    assert_eq!(wrapped.args, ["-l"]);
}

#[test]
fn a_directory_of_another_user_is_refused() {
    let id = Command::new("id").arg("-u").output().expect("id");
    let id = String::from_utf8_lossy(&id.stdout).trim().to_owned();
    assert_eq!(current_user().expect("a user").to_string(), id);
    // The system's own directories are root's, and closed to everybody else.
    for path in ["/usr", "/"] {
        let owner = fs::metadata(path).expect("there").uid();
        let allowed = private_directory(Path::new(path), OpenToOthers::Refuse).is_ok();
        assert_eq!(allowed, owner.to_string() == id, "{path}");
    }
}

/// The shells there is no hook for.
#[test]
fn other_shells_start_as_asked() {
    let account = Account::new(&[]);
    for program in ["/bin/sh", "/usr/local/bin/fish", "/opt/bin/nu", "/"] {
        let wrapped = wrap(spec(program), true, Some(&account.home()), NOTHING);
        assert_eq!(wrapped.program, Path::new(program));
        assert_eq!(wrapped.args, ["-l"]);
        let names: Vec<&str> = wrapped.env.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(
            names,
            [
                "COLORTERM",
                "TERM_PROGRAM",
                "TERM_PROGRAM_VERSION",
                "LANG",
                "PATH"
            ]
        );
    }
    assert!(!account.home().join(".tethra").exists());
}

#[test]
fn what_the_app_was_given_is_passed_on() {
    let account = Account::new(&[]);
    let home = account.home();
    let wrapped = |program: &str, vars: &[(&str, &str)]| {
        let found = |name: &str| {
            let var = vars.iter().find(|(key, _)| *key == name);
            var.map(|(_, value)| OsString::from(value))
        };
        wrap(spec(program), false, Some(&home), &found)
    };
    let locale = if cfg!(target_os = "macos") {
        "en_US.UTF-8"
    } else {
        "C.UTF-8"
    };
    for (vars, lang) in [
        (&[][..], Some(locale)),
        // An empty one counts as none, as it does to the C library.
        (&[("LANG", ""), ("LC_ALL", "")][..], Some(locale)),
        (&[("LANG", "de_DE.ISO8859-1")][..], None),
        (&[("LC_CTYPE", "UTF-8")][..], None),
        (&[("LC_ALL", "C")][..], None),
    ] {
        assert_eq!(told(&wrapped("/bin/sh", vars), "LANG"), lang, "{vars:?}");
    }
    let path = wrapped("/bin/sh", &[("PATH", "/first:/second")]);
    let path = told(&path, "PATH").expect("a PATH");
    assert!(path.ends_with("/first:/second"), "{path}");

    let theirs = |vars: &[(&str, &str)]| {
        let spec = wrapped("/bin/zsh", vars);
        told(&spec, "TETHRA_USER_ZDOTDIR").map(str::to_owned)
    };
    assert_eq!(theirs(&[]), None);
    assert_eq!(
        theirs(&[("ZDOTDIR", "/etc/theirs")]),
        Some("/etc/theirs".into())
    );
    assert_eq!(theirs(&[("ZDOTDIR", "")]), Some(String::new()));
    let ours = home.join(".tethra/shell").display().to_string();
    for own in [&*ours, "/tmp/tethra-shell-integration/zdot"] {
        assert_eq!(theirs(&[("ZDOTDIR", own)]), None, "{own}");
    }
}

/// The name of a folder is handed to the system and to no shell. One that a
/// shell could not be started in is not asked for.
#[test]
fn a_shell_starts_in_a_folder_that_lets_it_in_and_nowhere_else() {
    let root = std::env::temp_dir().join(format!("tethra-start-{}", Uuid::now_v7()));
    let odd = root.join("it's \"so\" $(touch run)\n-rf 日本");
    let closed = root.join("closed");
    let link = root.join("link");
    for dir in [&odd, &closed] {
        fs::create_dir_all(dir).expect("a folder");
    }
    symlink(&odd, &link).expect("a link");
    fs::set_permissions(&closed, fs::Permissions::from_mode(0o600)).expect("permissions");
    let file = root.join("file");
    fs::write(&file, "").expect("a file");

    for dir in [&odd, &link] {
        let start = start_directory(dir.to_str().expect("a name")).expect("it lets us in");
        let spec = ShellSpec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "printf '<%s>' \"$PWD\"".into()],
            cwd: Some(start),
            env: Vec::new(),
        };
        let (_session, mut output) = DesktopLocalPty
            .spawn(spec, PtySize::new(400, 30))
            .expect("spawn");
        let mut heard = Vec::new();
        while let Some(chunk) = output.blocking_recv() {
            heard.extend_from_slice(&chunk);
        }
        let heard = String::from_utf8_lossy(&heard).replace("\r\n", "\n");
        assert_eq!(heard, format!("<{}>", dir.display()));
    }
    let gone = root.join("gone");
    let deep = format!("/{}", "folder/".repeat(570));
    for dir in [&closed, &file, &gone] {
        assert_eq!(start_directory(dir.to_str().expect("a name")), None);
    }
    for dir in ["", "~", "-", "folder", "/a\0b", &deep] {
        assert_eq!(start_directory(dir), None, "{dir:?}");
    }
    fs::remove_dir_all(&root).expect("clean up");
}
