//! The two commands the app sends to a host, run as sshd runs them: by the
//! login shell of the account, whichever that is, on a terminal, with the
//! secret in its place. What they need from the host may be missing or stand
//! in the way, and the user still gets a shell.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use ssh_client_core::terminal::{
    ShellMark, ssh_default_wrapper_script, ssh_plain_script, stage0_encode, with_start_dir,
};

use crate::support::{
    PATIENCE, TMUX_LABEL, Terminal, find, persistent_tab_script, plain_tab_script, read_marks, show,
};

const KEY: &str = "000102030405060708090a0b0c0d0e0f";
const SECRET: &str = "000102030405060708090a0b0c0d0e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

/// A host of the account's own: a home, a directory for temporary files and
/// one for tmux's sockets.
struct Host {
    _dir: tempfile::TempDir,
    root: PathBuf,
    shell: PathBuf,
    tmp: PathBuf,
}

impl Host {
    fn new(shell: impl Into<PathBuf>) -> Host {
        Host::with_tmp(shell, "tmp")
    }

    /// `tmp` is the name of the directory for temporary files.
    fn with_tmp(shell: impl Into<PathBuf>, tmp: &str) -> Host {
        let dir = tempfile::tempdir().expect("temp dir");
        let root = dir.path().canonicalize().expect("temp dir path");
        let tmp = root.join(tmp);
        for dir in [&root.join("home"), &root.join("sockets"), &tmp] {
            fs::create_dir(dir).expect("a directory of the host");
        }
        fs::write(root.join("home/.hushlogin"), "").expect("hushlogin");
        // Ubuntu loads zsh/newuser when the account has no start-up file, and
        // that menu takes the first line. An empty file keeps it out.
        fs::write(root.join("home/.zshenv"), "").expect("zshenv");
        Host {
            _dir: dir,
            shell: shell.into(),
            tmp,
            root,
        }
    }

    fn home(&self) -> PathBuf {
        self.root.join("home")
    }

    /// The directory tmux wants its socket in.
    fn socket_dir(&self) -> PathBuf {
        let id = Command::new("id").arg("-u").output().expect("id").stdout;
        let id = String::from_utf8(id).expect("a number");
        self.root.join(format!("sockets/tmux-{}", id.trim()))
    }

    /// Ends the tmux server with every tab in it.
    fn end_tmux(&self) {
        // It may have ended by itself, with its last tab.
        let _ = Command::new(tmux().expect("tmux"))
            .args(["-L", TMUX_LABEL, "kill-server"])
            .env("TMUX_TMPDIR", self.root.join("sockets"))
            .output();
    }

    /// A connection that runs `script`. Nothing has been waited for.
    fn connect(&self, script: &str) -> Terminal {
        self.connect_with(script, SECRET)
    }

    fn connect_with(&self, script: &str, secret: &str) -> Terminal {
        let line = stage0_encode(script).replace("__TETHRA_MARK_KEY__", secret);
        let env = [
            ("HOME", self.home().display().to_string()),
            ("SHELL", self.shell.display().to_string()),
            ("TMPDIR", self.tmp.display().to_string()),
            (
                "TMUX_TMPDIR",
                self.root.join("sockets").display().to_string(),
            ),
            ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin".to_owned()),
            ("TERM", "xterm-256color".to_owned()),
            ("SHELL_SESSIONS_DISABLE", "1".to_owned()),
            ("BASH_SILENCE_DEPRECATION_WARNING", "1".to_owned()),
            ("skip_global_compinit", "1".to_owned()),
            ("DEBIAN_PREVENT_KEYBOARD_CHANGES", "1".to_owned()),
        ];
        let command = vec![self.shell.display().to_string(), "-c".to_owned(), line];
        Terminal::open(&env, command, &self.home())
    }

    /// Everything under `dir`, a directory of the host, but sockets.
    fn files(dir: &Path) -> Vec<String> {
        let mut files = Vec::new();
        for entry in fs::read_dir(dir).expect("a directory").flatten() {
            files.push(entry.path().display().to_string());
        }
        files
    }
}

/// Types `line` at the shell once it waits for one, and waits for `answer`.
fn answers(tab: &mut Terminal, line: &str, answer: &str) -> Result<(), String> {
    // A shell without marks does not say when it is ready. Some throw away
    // what was typed before they were: so it is typed until it is answered.
    let from = tab.position();
    let started = Instant::now();
    tab.hears(0, PATIENCE, |bytes| !bytes.is_empty());
    while started.elapsed() < PATIENCE {
        tab.listen(Duration::from_millis(300));
        tab.type_keys(format!("{line}\r").as_bytes());
        let heard = |bytes: &[u8]| find(bytes, answer.as_bytes()).is_some();
        if tab.hears(from, Duration::from_secs(3), heard) {
            tab.listen(Duration::from_millis(100));
            return Ok(());
        }
    }
    Err(format!("no answer in: {}", show(tab.heard_since(0))))
}

fn both_scripts() -> [(&'static str, String); 2] {
    [
        ("direct", ssh_default_wrapper_script()),
        ("tmux", persistent_tab_script()),
    ]
}

fn tmux() -> Option<PathBuf> {
    ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
        .iter()
        .map(|dir| Path::new(dir).join("tmux"))
        .find(|path| path.is_file())
}

fn has_tmux() -> bool {
    tmux().is_some()
}

/// The shells an account can have. Each gets a working terminal, no secret is
/// in its environment, and no temporary file stays.
#[test]
fn every_login_shell_opens_at_its_prompt() {
    let mut tried = 0;
    let mut problems = Vec::new();
    for shell in [
        "/bin/sh",
        "/bin/dash",
        "/bin/bash",
        "/bin/zsh",
        "/bin/ksh",
        "/bin/csh",
        "/bin/tcsh",
        "/usr/bin/ksh",
        "/usr/bin/tcsh",
        "/usr/bin/fish",
        "/opt/homebrew/bin/fish",
        "/opt/homebrew/bin/bash",
    ] {
        if !Path::new(shell).exists() {
            continue;
        }
        tried += 1;
        for (place, script) in both_scripts() {
            let host = Host::new(shell);
            let mut tab = host.connect(&script);
            let line = "env > ~/env; echo mar\"\"ker";
            if let Err(problem) = answers(&mut tab, line, "marker") {
                problems.push(format!("{shell} {place}: {problem}"));
                continue;
            }
            let env = fs::read_to_string(host.home().join("env")).expect("the environment");
            if env.contains(SECRET) || env.contains(KEY) || !env.contains("COLORTERM=truecolor") {
                problems.push(format!("{shell} {place}: {env}"));
            }
            let left = Host::files(&host.tmp);
            if !left.is_empty() {
                problems.push(format!("{shell} {place}: left behind {left:?}"));
            }
            if place == "tmux" && has_tmux() && !env.contains("TMUX=") {
                problems.push(format!("{shell} {place}: not in tmux"));
            }
            let marks = env.contains("TETHRA_SHELL_INTEGRATION=");
            if marks != (shell.ends_with("/zsh") || shell.ends_with("/bash")) {
                problems.push(format!("{shell} {place}: the hook is there: {marks}"));
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
    assert!(tried >= 3, "{tried} shells");
}

/// tmux refuses a directory for its socket that others could have made. The
/// tab is then a shell of its own with the hook, and says what that means.
#[test]
fn a_host_where_tmux_does_not_start_gets_a_shell() {
    if !has_tmux() {
        return;
    }
    for shell in ["/bin/zsh", "/bin/bash"] {
        if !Path::new(shell).exists() {
            continue;
        }
        let host = Host::new(shell);
        fs::create_dir(host.socket_dir()).expect("the directory for the socket");
        fs::set_permissions(host.socket_dir(), fs::Permissions::from_mode(0o777)).expect("mode");
        let mut tab = host.connect(&persistent_tab_script());
        answers(&mut tab, "echo mar\"\"ker", "marker").expect(shell);
        let heard = tab.heard_since(0).to_vec();
        assert!(
            find(&heard, b"this tab runs without tmux").is_some(),
            "{shell}: {}",
            show(&heard)
        );
        assert!(find(&heard, b"\x1bPtmux").is_none(), "{shell}");
        assert_marked(&heard, shell);
        assert_eq!(Host::files(&host.tmp), Vec::<String>::new(), "{shell}");
    }
}

/// The prompt of a tab has the key in its marks, and a command its text.
fn assert_marked(heard: &[u8], what: &str) {
    let marks = read_marks(heard, KEY);
    let text = marks.iter().find_map(|mark| match mark {
        ShellMark::OutputStart { command } => command.clone(),
        _ => None,
    });
    let text = text.unwrap_or_else(|| panic!("{what}: no command in {}", show(heard)));
    assert_eq!(text.text, "echo mar\"\"ker", "{what}");
}

/// A host without tmux, and one whose directory for temporary files is not
/// there or takes none.
#[test]
fn a_host_without_tmux_or_room_for_files_gets_a_shell() {
    for shell in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if !Path::new(shell).exists() {
            continue;
        }
        let hooked = !shell.ends_with("/sh");
        let host = Host::new(shell);
        let no_tmux = persistent_tab_script().replace("command -v tmux", "command -v no-tmux");
        let mut tab = host.connect(&no_tmux);
        answers(&mut tab, "echo mar\"\"ker", "marker").expect(shell);
        if hooked {
            assert_marked(tab.heard_since(0), shell);
        }
        assert_eq!(Host::files(&host.tmp), Vec::<String>::new(), "{shell}");

        for missing in [true, false] {
            for (place, script) in both_scripts() {
                let host = Host::new(shell);
                if missing {
                    fs::remove_dir(&host.tmp).expect("empty");
                } else {
                    fs::set_permissions(&host.tmp, fs::Permissions::from_mode(0o500))
                        .expect("mode");
                }
                let mut tab = host.connect(&script);
                let what = format!("{shell} {place}, no directory: {missing}");
                answers(&mut tab, "env > ~/env; echo mar\"\"ker", "marker").expect(&what);
                let env = fs::read_to_string(host.home().join("env")).expect("environment");
                assert!(!env.contains(SECRET), "{what}: {env}");
            }
        }
    }
}

/// The name of the directory for temporary files is the host's, and may hold
/// what a shell would run.
#[test]
fn a_hostile_name_for_temporary_files_is_only_a_name() {
    for shell in ["/bin/zsh", "/bin/bash"] {
        if !Path::new(shell).exists() {
            continue;
        }
        for (place, script) in both_scripts() {
            let host = Host::with_tmp(shell, "a b$(touch pwned)`touch pwned`\"q'\\;touch pwned;#");
            let mut tab = host.connect(&script);
            let what = format!("{shell} {place}");
            answers(&mut tab, "echo mar\"\"ker", "marker").expect(&what);
            assert_marked(tab.heard_since(0), &what);
            assert_eq!(Host::files(&host.tmp), Vec::<String>::new(), "{what}");
            let mut left = Host::files(&host.root);
            left.extend(Host::files(&host.home()));
            assert!(
                left.iter().all(|name| !name.ends_with("/pwned")),
                "{what}: {left:?}"
            );
        }
    }
}

/// A second connection to a session that is there is attached to it, and
/// writes no file: neither the host nor the key is asked for anything.
#[test]
fn a_session_that_is_there_is_attached_to_without_a_file() {
    if !has_tmux() || !Path::new("/bin/zsh").exists() {
        return;
    }
    let host = Host::new("/bin/zsh");
    let script = persistent_tab_script();
    let mut first = host.connect(&script);
    answers(&mut first, "here=one; echo mar\"\"ker", "marker").expect("the first tab");
    // No room for any.
    fs::set_permissions(&host.tmp, fs::Permissions::from_mode(0o500)).expect("mode");
    let mut second = host.connect(&script);
    answers(&mut second, "echo \"here=$here\"", "here=one").expect("the second tab");
    let heard = show(second.heard_since(0));
    assert!(!heard.contains("mktemp"), "{heard}");
}

/// A system whose own start-up file moves ZDOTDIR: zsh then never reads the
/// file that takes the key out of the environment, so it must not be there.
#[test]
fn a_zsh_that_reads_other_start_up_files_gets_no_key() {
    let real = Path::new("/bin/zsh");
    if !real.exists() {
        return;
    }
    let host = Host::new("/bin/zsh");
    let zsh = host.root.join("zsh");
    fs::write(
        &zsh,
        "#!/bin/sh\nZDOTDIR=$HOME; export ZDOTDIR\nexec /bin/zsh \"$@\"\n",
    )
    .expect("a zsh that moves its files");
    fs::set_permissions(&zsh, fs::Permissions::from_mode(0o755)).expect("mode");
    let system = host.root.join("zshenv");
    fs::write(&system, "export ZDOTDIR=$HOME\n").expect("the system's file");
    let script = ssh_default_wrapper_script();
    let moved = script.replace(" /etc/zshenv ", &format!(" {} ", system.display()));
    assert_ne!(script, moved, "the script looks at the system's file");
    let host = Host { shell: zsh, ..host };
    let mut tab = host.connect(&moved);
    answers(&mut tab, "env > ~/env; echo mar\"\"ker", "marker").expect("a shell");
    let env = fs::read_to_string(host.home().join("env")).expect("environment");
    assert!(!env.contains("TETHRA_"), "{env}");
    assert_eq!(Host::files(&host.tmp), Vec::<String>::new());
}

/// Everybody on a host may read the arguments of every process. The command
/// that brings the key is gone from them when the tab is open, also where
/// something has to wait for tmux to end.
#[test]
fn the_key_is_in_no_argument_list_of_an_open_tab() {
    if !Path::new("/bin/zsh").exists() {
        return;
    }
    // Of this test alone: others bring theirs while this one looks.
    let secret = "5ec2e7".repeat(10) + "5ec2";
    for (place, script) in both_scripts() {
        let host = Host::new("/bin/zsh");
        let mut tab = host.connect_with(&script, &secret);
        answers(&mut tab, "echo mar\"\"ker", "marker").expect(place);
        let found = Command::new("ps")
            .args(["-axww", "-o", "command="])
            .output();
        let found = String::from_utf8_lossy(&found.expect("ps").stdout).into_owned();
        let with_key = found.lines().filter(|line| line.contains(&secret[..32]));
        let with_key: Vec<String> = with_key
            .map(|line| line.chars().take(80).collect())
            .collect();
        assert_eq!(with_key, Vec::<String>::new(), "{place}");
    }
}

/// An account whose start-up file goes on as another shell, which is how one
/// gets the shell one wants where `chsh` is not allowed. The hook's turn never
/// comes, and its files do not pile up, two with every tab.
#[test]
fn a_start_up_file_that_goes_on_as_another_shell_leaves_no_file() {
    for (shell, rc) in [("/bin/bash", ".bash_profile"), ("/bin/zsh", ".zshrc")] {
        if !Path::new(shell).exists() {
            continue;
        }
        for (place, script) in both_scripts() {
            let host = Host::new(shell);
            fs::write(host.home().join(rc), "exec /bin/sh\n").expect("a start-up file");
            let mut tab = host.connect(&script);
            answers(&mut tab, "echo mar\"\"ker", "marker").expect(place);
            assert_eq!(
                Host::files(&host.tmp),
                Vec::<String>::new(),
                "{shell} {place}"
            );
        }
    }
}

/// Hosts with rules for audits make variables of bash read-only. The hook
/// does without what it cannot have, and says nothing about it.
#[test]
fn variables_the_host_has_locked_cause_no_message() {
    if !Path::new("/bin/bash").exists() {
        return;
    }
    let commands = |heard: &[u8]| -> Vec<(String, bool)> {
        let marks = read_marks(heard, KEY).into_iter();
        marks
            .filter_map(|mark| match mark {
                ShellMark::OutputStart { command } => command.map(|line| (line.text, line.partial)),
                _ => None,
            })
            .collect()
    };
    for (rc, first) in [
        ("readonly HISTTIMEFORMAT\n", Some(("true; true", false))),
        // The time is in front of the text then, as nobody knows how long.
        ("readonly HISTTIMEFORMAT='%F %T '\n", Some(("true", true))),
        ("readonly PROMPT_COMMAND\n", None),
        (
            "PROMPT_COMMAND='history -a'\nreadonly PROMPT_COMMAND\n",
            None,
        ),
        ("readonly PS1='$ '\n", None),
    ] {
        let host = Host::new("/bin/bash");
        fs::write(host.home().join(".bash_profile"), rc).expect("a start-up file");
        let mut tab = host.connect(&ssh_default_wrapper_script());
        answers(&mut tab, "true; true", "$ ").expect(rc);
        answers(&mut tab, "echo mar\"\"ker", "marker").expect(rc);
        let heard = tab.heard_since(0);
        match first {
            Some((text, partial)) => {
                assert_eq!(commands(heard)[0], (text.to_owned(), partial), "{rc}");
            }
            None => assert!(find(heard, b"133;C").is_none(), "{rc}{}", show(heard)),
        }
        assert!(find(heard, b"readonly").is_none(), "{rc}{}", show(heard));
    }
}

/// A tab that opens a session which another tab makes at that moment, as after
/// a connection that was lost. It has written files nobody needs, with the key
/// in them, and those go with the tab.
#[test]
fn tabs_that_open_one_session_at_once_leave_no_file() {
    let Some(tmux) = tmux() else {
        return;
    };
    if !Path::new("/bin/zsh").exists() {
        return;
    }
    let host = Host::new("/bin/zsh");
    // The session is made right behind the look for it, every time.
    let bin = host.home().join(".local/bin");
    fs::create_dir_all(&bin).expect("a directory for programs");
    let late = format!(
        "#!/bin/sh\ncase \"$*\" in *has-session*) exit 1 ;; esac\nexec {} \"$@\"\n",
        tmux.display()
    );
    fs::write(bin.join("tmux"), late).expect("a tmux that looks too early");
    fs::set_permissions(bin.join("tmux"), fs::Permissions::from_mode(0o755)).expect("mode");
    let script = persistent_tab_script();
    let mut first = host.connect(&script);
    answers(&mut first, "here=one; echo mar\"\"ker", "marker").expect("the first tab");
    let mut second = host.connect(&script);
    answers(&mut second, "echo \"here=$here\"", "here=one").expect("the second tab");
    assert_eq!(Host::files(&host.tmp).len(), 2, "what this test is about");
    // What every process on a terminal gets when its connection is lost.
    let all = Command::new("ps")
        .args(["-axww", "-o", "pid=,command="])
        .output();
    let all = String::from_utf8_lossy(&all.expect("ps").stdout).into_owned();
    let tmp = host.tmp.display().to_string();
    let theirs = all.lines().filter(|line| line.contains(&tmp));
    let pids: Vec<&str> = theirs
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    assert!(pids.len() >= 2, "{all}");
    Command::new("kill")
        .arg("-HUP")
        .args(pids)
        .status()
        .expect("kill");
    let closed = Instant::now();
    while closed.elapsed() < PATIENCE && !Host::files(&host.tmp).is_empty() {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(Host::files(&host.tmp), Vec::<String>::new());
}

/// A folder can be called anything. The shell starts in it, whichever it is,
/// and nothing of the name is run or seen. In one that is gone, or that lets
/// nobody in, it does not start: then it is at home, and says nothing of it.
#[test]
fn a_shell_starts_in_the_folder_it_is_given() {
    let names = [
        "plain",
        "it's \"so\" $(touch run) `touch run` ; touch run & %s \\134 #",
        "-rf",
        "two\nlines\nTETHRA_EOF_WRAP\ntouch run\nTETHRA_EOF_HOOK\n",
        "wörk 日本 ~",
        "__TETHRA_MARK_KEY____TETHRA_START_DIR__",
    ];
    // Each login shell on each kind of tab is a host of its own.
    let on_a_host = |shell: &str, place: &str, script: &str| {
        let host = Host::new(shell);
        let work = host.home().join("work");
        let closed = work.join("closed");
        fs::create_dir_all(&closed).expect("a folder");
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o600)).expect("a closed one");
        let deep = format!("{}{}", work.display(), "/folder".repeat(570));
        let gone = [
            work.join("gone").display().to_string(),
            closed.display().to_string(),
            deep,
        ];
        let there = names.map(|name| {
            fs::create_dir(work.join(name)).expect("a folder");
            work.join(name).display().to_string()
        });
        let cases = there.iter().map(|dir| (dir.as_str(), dir.clone())).chain(
            gone.iter()
                .map(|dir| (dir.as_str(), host.home().display().to_string())),
        );
        for (dir, expected) in cases {
            let what = format!("{shell} {place} {dir:?}");
            let mut tab = host.connect(&with_start_dir(script, Some(dir)));
            let told = "printf '%s' \"$PWD\" >\"$HOME/where\"; echo to''ld";
            answers(&mut tab, told, "told").unwrap_or_else(|why| panic!("{what}: {why}"));
            let where_it_is = fs::read_to_string(host.home().join("where")).expect("where");
            assert_eq!(where_it_is, expected, "{what}");
            let seen = show(tab.heard_since(0));
            for word in ["cd:", "No such", "ermission", "printf:"] {
                assert!(!seen.contains(word), "{what}: {seen}");
            }
            tab.type_keys(b"exit\r");
            tab.listen(Duration::from_millis(100));
            drop(tab);
            // The next tab is a session of its own.
            if place.contains("tmux") {
                host.end_tmux();
            }
        }
        assert!(!host.home().join("run").exists(), "{shell} {place}");
    };
    let mut tabs = Vec::new();
    for shell in ["/bin/zsh", "/bin/bash", "/bin/dash", "/bin/ksh"] {
        if !Path::new(shell).is_file() {
            eprintln!("skipped: {shell} is not installed");
            continue;
        }
        for (place, script) in [
            ("direct", ssh_default_wrapper_script()),
            ("tmux", persistent_tab_script()),
            ("plain", ssh_plain_script()),
            ("plain in tmux", plain_tab_script()),
        ] {
            if place.contains("tmux") && !has_tmux() {
                eprintln!("skipped: no tmux");
                continue;
            }
            tabs.push((shell, place, script));
        }
    }
    std::thread::scope(|scope| {
        for (shell, place, script) in &tabs {
            scope.spawn(move || on_a_host(shell, place, script));
        }
    });
}
