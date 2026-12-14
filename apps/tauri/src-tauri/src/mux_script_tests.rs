//! The scripts that end a tmux session on a host, look for one and watch some:
//! their text, how their answers are read, and the scripts themselves run by
//! real shells against a tmux server of the test's own, where the name of one
//! session is the start of another's.

use std::path::Path;
use std::time::{Duration, Instant};

use super::pane_state_tests::{LAB_LABEL, Lab, WAIT, handed_to, installed, login_shells};
use super::*;

const SHORT: &str = "tethra-lab0";
/// tmux alone would take `SHORT` for the start of this name.
const LONG: &str = "tethra-lab0-longer";

fn watch_script(names: &[&str]) -> String {
    let names: Vec<String> = names.iter().map(ToString::to_string).collect();
    mux_watch_script(&names)
}

/// Run one of the scripts as an SSH server does and return what it printed.
fn run(lab: &Lab, login_shell: &Path, script: &str) -> String {
    let script = script.replace("-L tethra ", &format!("-L {LAB_LABEL} "));
    assert!(!script.contains("-L tethra"), "{script}");
    let mut shell = std::process::Command::new(login_shell);
    shell.arg("-c").arg(handed_to(login_shell, &script));
    let (ended_well, stdout, stderr) = lab.printed(&mut shell, WAIT);
    assert!(
        ended_well && stderr.is_empty(),
        "{} said {stderr:?} and printed {stdout:?}",
        login_shell.display(),
    );
    stdout
}

fn has_session(lab: &Lab, name: &str) -> bool {
    let names = lab.tmux(&["list-sessions", "-F", "#{session_name}"]);
    names.lines().any(|line| line == name)
}

/// The alerts of `names`, as a window gets them.
fn alerts(lab: &Lab, login_shell: &Path, names: &[&str]) -> Vec<String> {
    let want: Vec<String> = names.iter().map(ToString::to_string).collect();
    let said = run(lab, login_shell, &mux_watch_script(&want));
    let watches = parse_watch(&said, &want);
    assert!(watches.iter().all(|watch| watch.watch_supported), "{said}");
    watches.into_iter().map(|watch| watch.alert).collect()
}

/// An option of the window of `name`, if it has one of its own.
fn window_option(lab: &Lab, name: &str, option: &str) -> String {
    let target = format!("={name}:");
    let value = lab.tmux(&["show-options", "-w", "-v", "-t", &target, option]);
    value.trim().to_owned()
}

#[test]
fn every_script_finds_tmux_and_names_its_sessions_exactly() {
    let pane_state = mux_pane_state_script(SHORT).expect("a plain name");
    assert!(pane_state.contains("_t='=tethra-lab0:'"));
    let watch = watch_script(&[SHORT, LONG]);
    assert!(watch.contains("for _s in 'tethra-lab0' 'tethra-lab0-longer'; do"));
    let options = watch.lines().filter(|line| line.contains("-option "));
    let options: Vec<&str> = options.collect();
    assert_eq!(options.len(), 2);
    for option in options {
        assert!(option.contains(r#"-option -t "=$_s:""#), "{option}");
    }
    let scripts = [
        ("kill", mux_kill_script(SHORT), vec!["'=tethra-lab0'"]),
        (
            "kill one of a single pane",
            mux_kill_single_script(SHORT),
            vec!["'=tethra-lab0'"],
        ),
        ("alive", mux_alive_script(SHORT), vec!["'=tethra-lab0'"]),
        ("watch", watch, vec!["\"=$_s\"", "\"=$_s:\""]),
        ("pane state", pane_state, vec!["\"$_t\""]),
        (
            "kept output",
            mux_kept_script(SHORT).expect("a plain name"),
            vec!["'=tethra-lab0:'"],
        ),
        (
            "clear",
            mux_clear_script(SHORT, 0).expect("a plain name"),
            vec!["\"$_t\""],
        ),
    ];
    for (what, script, exact) in scripts {
        assert!(script.starts_with(PATH_PRELUDE), "{what}: {script}");
        let targets: Vec<&str> = script
            .split(" -t ")
            .skip(1)
            .filter_map(|rest| rest.split_whitespace().next())
            .collect();
        assert!(!targets.is_empty(), "{what} names no session");
        for target in targets {
            assert!(exact.contains(&target), "{what} has the target {target}");
        }
    }
    assert!(probe_script(&["claude".into()]).starts_with(PATH_PRELUDE));
}

#[test]
fn a_session_is_not_ended_by_the_start_of_its_name() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    for login in login_shells() {
        lab.session(LONG, &bash, &lab.home());

        run(&lab, &login, &mux_kill_script(SHORT));
        assert!(has_session(&lab, LONG), "{}", login.display());

        lab.session(SHORT, &bash, &lab.home());
        run(&lab, &login, &mux_kill_script(LONG));
        assert!(!has_session(&lab, LONG), "{}", login.display());
        assert!(has_session(&lab, SHORT), "{}", login.display());
        run(&lab, &login, &mux_kill_script(SHORT));
        assert!(!has_session(&lab, SHORT), "{}", login.display());
    }
}

/// A tab shows one pane of its session. Somebody who typed `tmux new-window`
/// there has more in it than the tab can show.
#[test]
fn a_session_with_another_window_does_not_end_with_its_idle_tab() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    let target = format!("={SHORT}:");
    for login in login_shells() {
        let end = || run(&lab, &login, &mux_kill_single_script(SHORT));
        lab.session(LONG, &bash, &lab.home());
        for another in ["new-window", "split-window"] {
            lab.session(SHORT, &bash, &lab.home());
            lab.tmux(&[another, "-d", "-t", &target, "sleep 60"]);
            let look = run(&lab, &login, &mux_pane_state_script(SHORT).expect("a name"));
            assert_eq!(parse_pane_state(&look).state, PaneState::Prompt, "{look}");

            assert_eq!(end().trim(), MUX_KEPT, "{another}, {}", login.display());
            assert!(has_session(&lab, SHORT), "{another}, {}", login.display());
            run(&lab, &login, &mux_kill_script(SHORT));
        }
        lab.session(SHORT, &bash, &lab.home());
        assert_eq!(end().trim(), MUX_KILL_DONE, "{}", login.display());
        assert!(!has_session(&lab, SHORT), "{}", login.display());
        let again = end();
        assert_eq!(again.trim(), MUX_KILL_DONE, "{}", login.display());
        assert!(has_session(&lab, LONG), "{}", login.display());
        run(&lab, &login, &mux_kill_script(LONG));
    }
}

/// After an update tmux cannot talk to a server that was started before it.
/// Its sessions go on, so nobody may be told that there are none, or that one
/// has ended.
#[cfg(unix)]
#[test]
fn a_tmux_that_cannot_reach_its_sessions_does_not_say_that_there_are_none() {
    use std::os::unix::fs::PermissionsExt;

    let Some(lab) = Lab::start() else { return };
    let complaint = "protocol version mismatch (client 8, server 7)";
    let dir = lab.home().join("stand-in");
    std::fs::create_dir_all(&dir).expect("a directory");
    let program = dir.join("tmux");
    std::fs::write(
        &program,
        format!("#!/bin/sh\necho '{complaint}' >&2\nexit 1\n"),
    )
    .expect("a stand-in");
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755))
        .expect("it can be run");
    let first = format!("{PATH_PRELUDE}PATH=\"{}:$PATH\"\n", dir.display());
    for login in login_shells() {
        let says = |script: String| run(&lab, &login, &script.replacen(PATH_PRELUDE, &first, 1));
        assert_eq!(parse_mux_list(&says(mux_list_script())), None);
        for script in [mux_kill_script(SHORT), mux_kill_single_script(SHORT)] {
            assert_eq!(
                mux_killed(&says(script)),
                Err(format!("tmux: {complaint}")),
                "{}",
                login.display()
            );
        }
    }
}

/// A login shell that cannot run a script, or one whose start-up file ends it,
/// prints nothing or a complaint. Nothing follows from that.
#[test]
fn a_host_that_has_run_nothing_has_said_nothing() {
    for said in ["", "Welcome to web-1\n", "tcsh: Illegal variable name.\n"] {
        assert!(mux_killed(said).is_err(), "{said:?}");
        assert!(parse_probe(said, &[]).is_none(), "{said:?}");
    }
    assert!(parse_probe("TETHRA_PROBE_BEGIN\nuname=Linux\n", &[]).is_none());
    assert_eq!(mux_killed(&format!("hello\n{MUX_KILL_DONE}\n")), Ok(()));
}

/// The directories that a login adds to the `PATH` count, whatever the login
/// shell is and whatever else is in the files that add them.
#[cfg(unix)]
#[test]
fn the_tools_of_a_login_are_found_behind_every_login_shell() {
    let Some(lab) = Lab::start() else { return };
    let program = |dir: &str, name: &str| {
        let dir = lab.home().join(dir);
        std::fs::create_dir_all(&dir).expect("a directory");
        std::os::unix::fs::symlink("/usr/bin/true", dir.join(name)).expect("a program");
    };
    program("of zsh", "claude");
    program("of bash", "codex");
    let file = |name: &str, text: &str| {
        std::fs::write(lab.home().join(name), text).expect("a start-up file");
    };
    file(".zprofile", "echo hello\npath+=(\"$HOME/of zsh\")\n");
    file(
        ".bash_profile",
        "printf hello\ndirs=(\"$HOME/of bash\")\nPATH=\"$PATH:${dirs[0]}\"\n",
    );
    let want = ["claude", "codex", "no-such-tool"].map(str::to_owned);
    for login in login_shells() {
        let said = run(&lab, &login, &probe_script(&want));
        let probe = parse_probe(&said, &want).expect("an answer");
        let missing = probe.missing.iter().map(|tool| tool.id.as_str());
        let missing: Vec<&str> = missing.filter(|id| want.iter().any(|w| w == id)).collect();
        assert_eq!(missing, ["no-such-tool"], "{}: {said}", login.display());
    }
}

/// A session that has gone is struck off the list of those that run. It must
/// be, even while there is another whose name starts the same.
#[test]
fn a_session_is_not_found_by_the_start_of_its_name() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    lab.session(LONG, &bash, &lab.home());
    let there =
        |login: &Path, name: &str| parse_mux_alive(&run(&lab, login, &mux_alive_script(name)));
    for login in login_shells() {
        assert_eq!(there(&login, SHORT), Some(false), "{}", login.display());
        assert_eq!(there(&login, LONG), Some(true), "{}", login.display());
    }
    lab.tmux(&["kill-server"]);
    for login in login_shells() {
        assert_eq!(there(&login, LONG), Some(false), "{}", login.display());
    }
}

#[test]
fn a_session_is_watched_under_its_own_name_only() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    for login in login_shells() {
        lab.session(LONG, &bash, &lab.home());

        assert_eq!(alerts(&lab, &login, &[SHORT]), ["none"]);
        assert_eq!(window_option(&lab, LONG, "monitor-silence"), "");

        assert_eq!(alerts(&lab, &login, &[LONG]), ["none"]);
        assert_eq!(window_option(&lab, LONG, "monitor-silence"), "30");
        assert_eq!(window_option(&lab, LONG, "monitor-bell"), "on");

        lab.type_text(LONG, r"printf '\a'");
        lab.press(LONG, "Enter");
        let rang = || {
            let target = format!("={LONG}:");
            let flag = lab.tmux(&[
                "display-message",
                "-p",
                "-t",
                &target,
                "#{window_bell_flag}",
            ]);
            flag.trim() == "1"
        };
        let started = Instant::now();
        while !rang() {
            assert!(started.elapsed() < WAIT, "the bell never rang");
            std::thread::sleep(Duration::from_millis(20));
        }
        // Asked of each alone: the question about one clears nothing of the
        // other's.
        assert_eq!(alerts(&lab, &login, &[SHORT]), ["none"]);
        assert_eq!(alerts(&lab, &login, &[SHORT, LONG]), ["none", "waiting"]);

        lab.tmux(&["kill-session", "-t", &format!("={LONG}")]);
    }
}

/// What the app's poll goes by when the terminal of a session rings: tmux
/// notes the bell down although somebody hears it, and keeps the note until
/// the next question.
#[test]
fn a_bell_is_noted_down_also_while_a_terminal_is_attached() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    let login = login_shells().remove(0);
    let attached = || {
        let target = format!("={LONG}:");
        let count = [
            "display-message",
            "-p",
            "-t",
            &target,
            "#{session_attached}",
        ];
        lab.tmux(&count).trim() == "1"
    };
    let wait_until = |what: &str, is_so: &dyn Fn() -> bool| {
        let started = Instant::now();
        while !is_so() {
            assert!(started.elapsed() < WAIT, "{what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    lab.session(LONG, &bash, &lab.home());
    let terminal = format!("env -u TMUX tmux -L {LAB_LABEL} attach -t '={LONG}'");
    lab.tmux(&["new-session", "-d", "-s", "terminal", &terminal]);
    wait_until("no terminal is attached", &attached);
    assert_eq!(alerts(&lab, &login, &[LONG]), ["none"]);

    lab.type_text(LONG, r"printf '\a'");
    lab.press(LONG, "Enter");
    let note = lab.home().join(".tethra/alerts").join(LONG);
    let noted = || std::fs::read_to_string(&note).is_ok_and(|note| note == "bell");
    wait_until("the bell was not noted down", &noted);
    assert!(attached());
    assert_eq!(alerts(&lab, &login, &[LONG]), ["waiting"]);
    assert_eq!(alerts(&lab, &login, &[LONG]), ["none"]);
}

/// The marker of a running session is dropped when the host says that the
/// session has gone, and for nothing less.
#[test]
fn only_a_whole_answer_says_that_a_session_has_gone() {
    let answer = |line: &str| format!("TETHRA_MUX_BEGIN\n{line}\nTETHRA_MUX_END\n");
    assert_eq!(parse_mux_alive(&answer("alive=1")), Some(true));
    assert_eq!(parse_mux_alive(&answer("alive=0")), Some(false));
    let greeting = format!("Welcome!\nalive=1\n{}", answer("alive=0"));
    assert_eq!(parse_mux_alive(&greeting), Some(false));
    for nothing in [
        "",
        "alive=0\n",
        "TETHRA_MUX_BEGIN\n",
        "TETHRA_MUX_BEGIN\nTETHRA_MUX_END\n",
        "TETHRA_MUX_BEGIN\nalive=",
        "sh: command not found\n",
        "This account is currently not available.\n",
    ] {
        assert_eq!(parse_mux_alive(nothing), None, "{nothing:?}");
    }
}

#[test]
fn a_host_lists_its_sessions_and_who_shows_them() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    let listed = |login: &Path| parse_mux_list(&run(&lab, login, &mux_list_script()));
    for login in login_shells() {
        assert_eq!(listed(&login), Some(vec![]), "{}", login.display());
    }
    lab.session(LONG, &bash, &lab.home());
    lab.session("somebody-elses", &bash, &lab.home());
    for login in login_shells() {
        let sessions = listed(&login).expect("a whole answer");
        assert_eq!(sessions.len(), 1, "{sessions:?}");
        let session = &sessions[0];
        assert_eq!((session.name.as_str(), session.attached), (LONG, false));
        assert_eq!(session.command, "bash");
        assert!(session.created > 1_700_000_000, "{session:?}");
    }
}

/// A host that is cut short must not pass for one where nothing runs.
#[test]
fn only_a_whole_list_of_sessions_counts() {
    let whole = "motd\nTETHRA_LIST_BEGIN\ntethra-a|1|2|a|b\ntethra-b|x|0|sh\nother|1|0|sh\ntethra-c\ntethra-d'|1|0|sh\nTETHRA_LIST_END\n";
    let sessions = parse_mux_list(whole).expect("a whole answer");
    assert_eq!(
        sessions,
        [MuxSessionDto {
            name: "tethra-a".into(),
            created: 1,
            attached: true,
            command: "a|b".into(),
        }]
    );
    for nothing in [
        "",
        "TETHRA_LIST_BEGIN\ntethra-a|1|0|sh\n",
        "TETHRA_LIST_END\n",
    ] {
        assert_eq!(parse_mux_list(nothing), None, "{nothing:?}");
    }
}

#[test]
fn a_name_goes_into_a_script_only_if_it_could_have_been_opened() {
    for name in ["tethra-ab12cd34", " tethra-ab12cd34 ", "a.b_c-D9"] {
        assert_eq!(mux_name(name), Ok(name.trim()));
    }
    assert!(mux_name(&"n".repeat(64)).is_ok());
    assert!(mux_name(&"n".repeat(65)).is_err());
    for name in [
        "", " ", "a'b", "a\"b", "a b", "a:b", "a/../b", "a$b", "a\nb", "=a", "é",
    ] {
        assert!(mux_name(name).is_err(), "{name:?} was accepted");
    }
}

/// The lock of the vault is checked in one place, so everything has to go past
/// it.
#[test]
fn no_command_here_reaches_a_host_by_itself() {
    let source = include_str!("mux.rs");
    for way in [".manager", "side_exec(", ".exec(", ".exec_within("] {
        assert!(!source.contains(way), "mux.rs uses `{way}`");
    }
    assert_eq!(source.matches("run_on_host(").count(), 7);
}

/// What runs in a terminal on this machine is read off the system, whatever
/// shell it has and whether or not that shell reports anything itself.
#[cfg(unix)]
#[test]
fn a_local_terminal_says_what_runs_in_it() {
    use platform::{LocalPty, PtySize, ShellSpec};

    let home = std::env::temp_dir().join(format!("tethra-local-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("a home of its own");
    let shells = [("zsh", vec!["-f", "-i"]), ("bash", vec!["--norc", "-i"])];
    for (name, args) in shells {
        let Some(program) = installed(name) else {
            continue;
        };
        let spec = ShellSpec {
            program,
            args: args.into_iter().map(String::from).collect(),
            cwd: Some(home.clone()),
            env: vec![
                ("HOME".into(), home.to_string_lossy().into_owned()),
                ("ZDOTDIR".into(), home.to_string_lossy().into_owned()),
                ("BASH_SILENCE_DEPRECATION_WARNING".into(), "1".into()),
            ],
        };
        let pty = platform_desktop::DesktopLocalPty;
        let (mut session, mut output) = pty
            .spawn(spec, PtySize::new(80, 24))
            .expect("a local shell");
        let reader = std::thread::spawn(move || while output.blocking_recv().is_some() {});
        let place = session.place().expect("a shell has a place");
        let becomes = |state: PaneState, program: &str| {
            let by = Instant::now() + Duration::from_secs(10);
            loop {
                let report = local_pane_report(&place);
                if report.state == state && report.command == program {
                    return;
                }
                assert!(Instant::now() < by, "{name}: {report:?}, not {program}");
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        becomes(PaneState::Prompt, name);
        session.write(b"sleep 60\n").expect("a line");
        becomes(PaneState::Running, "sleep");
        session.write(b"\x03").expect("an interrupt");
        becomes(PaneState::Prompt, name);
        // The first command leads the group and is gone at once.
        session.write(b"true | sleep 60\n").expect("a line");
        becomes(PaneState::Running, "sleep");
        session.write(b"\x03").expect("an interrupt");
        becomes(PaneState::Prompt, name);
        // The shell itself is busy: nobody can tell from outside with what.
        session.write(b"read answer\n").expect("a line");
        becomes(PaneState::Unknown, name);
        session.close().expect("closed");
        reader.join().expect("read to the end");
        assert_eq!(local_pane_report(&place).state, PaneState::Unknown);
    }
    let _ = std::fs::remove_dir_all(&home);
}

/// What a session has kept comes back line by line, also what has left the
/// screen, and nothing in it is an order for a terminal any more.
#[test]
fn what_a_session_has_kept_comes_back_as_text() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    lab.session(SHORT, &bash, &lab.home());
    lab.type_text(
        SHORT,
        r"for i in $(seq 1 60); do echo line $i; done; printf 'a\tbcd\tefghijkl\tm\n'; printf 'C1:\302\235133;A;v=2\302\234:\302\233?2004h:\303\251 end\n'",
    );
    lab.press(SHORT, "Enter");
    let by = Instant::now() + WAIT;
    for login in login_shells() {
        let kept = loop {
            let said = run(&lab, &login, &mux_kept_script(SHORT).expect("a plain name"));
            let kept = parse_kept(&said).expect("an answer");
            if kept.iter().any(|line| line.starts_with("C1:")) {
                // tmux has kept the two sequences as they were.
                assert!(
                    said.contains('\u{9d}') && said.contains('\u{9b}'),
                    "{said:?}"
                );
                break kept;
            }
            assert!(Instant::now() < by, "{kept:?}");
            std::thread::sleep(Duration::from_millis(50));
        };
        assert!(kept.iter().all(|line| !line.chars().any(char::is_control)));
        assert!(
            kept.contains(&"C1:133;A;v=2:?2004h:\u{e9} end".to_owned()),
            "{kept:?}"
        );
        // A tab is as wide as it is on the screen.
        let tabs = "a       bcd     efghijkl        m";
        assert!(kept.iter().any(|line| line == tabs), "{kept:?}");
        for i in 1..=60 {
            let line = format!("line {i}");
            assert_eq!(
                kept.iter().filter(|kept| **kept == line).count(),
                1,
                "{line}"
            );
        }
    }
    // No session, no answer: not an empty one either.
    let mut shell = std::process::Command::new("/bin/sh");
    let gone = mux_kept_script(LONG).expect("a plain name");
    shell
        .arg("-c")
        .arg(gone.replace("-L tethra ", &format!("-L {LAB_LABEL} ")));
    let (_, stdout, _) = lab.printed(&mut shell, WAIT);
    assert_eq!(parse_kept(&stdout), None);
}

/// Clear is for good: nothing of before is on the screen or above it. What is
/// typed stays at its prompt, and the shell and its programs go on from there.
#[test]
fn a_cleared_session_keeps_the_line_of_its_cursor_and_nothing_else() {
    let Some(lab) = Lab::start() else { return };
    let all = || {
        let kept = lab.tmux(&["capture-pane", "-p", "-S", "-", "-t", "=tethra-lab0:"]);
        kept.trim_end().to_owned()
    };
    let becomes = |what: &str, wanted: &dyn Fn(&str) -> bool| {
        let by = Instant::now() + WAIT;
        while !wanted(&all()) {
            assert!(Instant::now() < by, "{what}: {}", all());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let clear = |login: &Path, keep: u32| {
        let script = mux_clear_script(SHORT, keep).expect("a plain name");
        parse_mux_clear(&run(&lab, login, &script))
    };
    for shell in ["bash", "zsh"].into_iter().filter_map(installed) {
        for login in login_shells() {
            lab.session(SHORT, &shell, &lab.home());
            lab.type_text(SHORT, "for i in $(seq 1 60); do echo secret $i; done");
            lab.press(SHORT, "Enter");
            becomes("printed", &|kept| kept.ends_with("secret 60\nlab>"));
            lab.type_text(SHORT, "echo typed before");
            becomes("typed", &|kept| kept.ends_with("lab> echo typed before"));
            assert_eq!(clear(&login, 0), Some(true), "{}", login.display());
            becomes("cleared", &|kept| kept == "lab> echo typed before");
            lab.press(SHORT, "Enter");
            let next = "lab> echo typed before\ntyped before\nlab>";
            becomes("the next command", &|kept| kept == next);

            // The two rows above the cursor's are of its prompt.
            assert_eq!(clear(&login, 2), Some(true));
            assert_eq!(all(), next, "there is nothing above them");
            assert_eq!(clear(&login, 1), Some(true));
            becomes("cleared down to the row above", &|kept| {
                kept == "typed before\nlab>"
            });

            // A program that has printed some lines, and one with the other screen.
            lab.type_text(SHORT, "cat");
            lab.press(SHORT, "Enter");
            lab.type_text(SHORT, "one");
            lab.press(SHORT, "Enter");
            becomes("cat", &|kept| kept.ends_with("one\none"));
            assert_eq!(clear(&login, 0), Some(true));
            becomes("cleared below cat", &str::is_empty);
            lab.type_text(SHORT, "two");
            lab.press(SHORT, "Enter");
            becomes("cat goes on", &|kept| kept == "two\ntwo");
            lab.press(SHORT, "C-c");
            lab.type_text(SHORT, r"printf '\033[?1049h\033[Hits own screen'; read l");
            lab.press(SHORT, "Enter");
            becomes("the other screen", &|kept| kept.ends_with("its own screen"));
            assert_eq!(clear(&login, 0), Some(false));
            assert_eq!(all(), "its own screen");
            lab.tmux(&["kill-session", "-t", "=tethra-lab0"]);
        }
    }
    // No such session: nothing is said, and nothing written anywhere.
    assert_eq!(clear(Path::new("/bin/sh"), 0), None);
    // The terminal of a pane that has ended is given to the next one that opens.
    if let Some(bash) = installed("bash") {
        lab.session(SHORT, &bash, &lab.home());
        lab.tmux(&["set", "-g", "remain-on-exit", "on"]);
        lab.type_text(SHORT, "exit");
        lab.press(SHORT, "Enter");
        let is_dead = [
            "display-message",
            "-p",
            "-t",
            "=tethra-lab0:",
            "#{pane_dead}",
        ];
        let by = Instant::now() + WAIT;
        while lab.tmux(&is_dead).trim() != "1" {
            assert!(Instant::now() < by, "the pane has not ended");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(clear(Path::new("/bin/sh"), 0), None);
    }
    let greeted = "Welcome to web-1. tethra-clear|screen\n";
    assert_eq!(parse_mux_clear(greeted), Some(true));
}

#[test]
fn a_session_says_how_old_it_is_by_the_clock_of_its_host() {
    let Some(lab) = Lab::start() else { return };
    let Some(bash) = installed("bash") else {
        return;
    };
    lab.session(SHORT, &bash, &lab.home());
    std::thread::sleep(Duration::from_millis(2100));
    for login in login_shells() {
        let said = run(
            &lab,
            &login,
            &mux_pane_state_script(SHORT).expect("a plain name"),
        );
        let age = parse_pane_state(&said).dto().session_age;
        assert!(
            age.is_some_and(|age| (2..60).contains(&age)),
            "{age:?}: {said}"
        );
    }
}
