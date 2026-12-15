//! The shell integration hooks against real shells, without Docker.
//!
//! Every test starts a real zsh or bash on a real pty through
//! [`support::Lab`], with the hook text this build ships, directly and inside
//! a private tmux server. `cargo test -p core --test shell_local` runs them;
//! a shell that is not installed is skipped, or fails the run when
//! `TETHRA_REQUIRE_SHELLS=1`.
#![cfg(unix)]

mod support;

#[path = "shell_local/completion.rs"]
mod completion;
#[path = "shell_local/hosts.rs"]
mod hosts;
#[path = "shell_local/knows.rs"]
mod knows;
#[path = "shell_local/lines.rs"]
mod lines;
#[path = "shell_local/marks.rs"]
mod marks;
#[path = "shell_local/reload.rs"]
mod reload;
#[path = "shell_local/rows.rs"]
mod rows;

use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::time::{Duration, Instant};

use ssh_client_core::terminal::{
    BlockEvent, HookShell, Osc133Parser, TMUX_INTEGRATION_VERSION, local_shell_plan,
    ssh_persistent_wrapper_script,
};
use support::{
    COLS, Earlier, Hooks, Lab, PATIENCE, Place, ROWS, ResetRules, Setup, Shell, bells,
    check_prompt_reset, find, show,
};

// ---------------------------------------------------------------------------
// The lab itself
// ---------------------------------------------------------------------------

#[test]
fn zsh_prints_a_prompt_mark() {
    prints_a_prompt_mark(Shell::Zsh);
}

#[test]
fn bash_prints_a_prompt_mark() {
    prints_a_prompt_mark(Shell::Bash);
}

/// The lab's own contract: the shell that starts is the hooked one, it lives
/// in the lab's HOME, and a command is bracketed by the marks in order.
fn prints_a_prompt_mark(shell: Shell) {
    for place in Place::ALL {
        let Some(mut lab) = Lab::start(shell, place) else {
            return;
        };
        fs::write(lab.home().join("lab-marker"), "").expect("marker file");
        let turn = lab.run_line("[ -f ~/lab-marker ] && echo \"home-ok tmux=${TMUX:+yes}\"");
        match place {
            Place::Direct => assert!(
                turn.text().contains("home-ok tmux=\r\n"),
                "{shell:?}: no output of a shell outside tmux with the lab's HOME in\n{}",
                show(&turn.bytes)
            ),
            // tmux draws for its client as it sees fit: ask it what the pane holds.
            Place::Tmux => {
                let screen = lab.screen();
                assert!(
                    screen.iter().any(|row| row == "home-ok tmux=yes"),
                    "{shell:?}: no output of a shell inside tmux with the lab's HOME in\n{}",
                    screen.join("\n")
                );
                assert_eq!(lab.pane("#{alternate_on}"), "0", "{shell:?}");
            }
        }
        // Output start, then at the prompt: command end, prompt start, prompt end.
        assert_eq!(turn.sequence(), "CDGAB", "{shell:?} {place:?}");
        assert_eq!(turn.exit_status(), Some(0), "{shell:?} {place:?}");

        let turn = lab.run_line("false");
        assert_eq!(turn.sequence(), "CDGAB", "{shell:?} {place:?}");
        assert_eq!(turn.exit_status(), Some(1), "{shell:?} {place:?}");
    }
}

/// A slip in one of these files takes the hook from every local tab, and the
/// other tests then only say that no prompt mark came.
#[test]
fn the_files_of_a_local_tab_parse() {
    for (shell, kind, no_start_up_files) in [
        (Shell::Zsh, HookShell::Zsh, "-f"),
        (Shell::Bash, HookShell::Bash, "--norc"),
    ] {
        let Some(program) = shell.program() else {
            continue;
        };
        let dir = tempfile::tempdir().expect("temp dir");
        let plan = local_shell_plan(kind, &dir.path().display().to_string(), None, true);
        for (name, content) in plan.files {
            let ours = match kind {
                HookShell::Zsh => matches!(name, ".zshenv" | "tethra.zsh"),
                HookShell::Bash => matches!(name, "bashrc" | "tethra.bash"),
                HookShell::PowerShell => false,
            };
            if !ours {
                continue;
            }
            let path = dir.path().join(name);
            fs::write(&path, content).expect("file of a local tab");
            let parsed = Command::new(&program)
                .args([no_start_up_files, "-n"])
                .arg(&path)
                .env_clear()
                .env("HOME", dir.path())
                .output()
                .expect("run the shell");
            assert!(
                parsed.status.success() && parsed.stderr.is_empty(),
                "{shell:?} cannot read {name}: {}",
                String::from_utf8_lossy(&parsed.stderr)
            );
        }
    }
}

/// The start-up files of a local tab need names for themselves. They take
/// them along, whatever the hook is: here one that reports the prompt and does
/// nothing else. What stays besides it is how to start the shell that takes the
/// place of this one.
#[test]
fn only_the_hook_stays_in_a_local_tab() {
    let hooks = Hooks {
        zsh: concat!(
            "__tethra_precmd() { printf '\\033]133;A\\007' }\n",
            "__tethra_prompt() { true }\n",
            "precmd_functions+=(__tethra_precmd)\n",
        ),
        bash: "__tethra_order() { PROMPT_COMMAND=\"printf '\\033]133;A\\007'\"; }\n",
    };
    for (shell, names, of_the_hook) in [
        (
            Shell::Zsh,
            "print -l ${(k)functions} ${(k)parameters} $precmd_functions; sched",
            &[
                "__tethra_dir",
                "__tethra_precmd",
                "__tethra_prompt",
                "__tethra_texts",
            ][..],
        ),
        // The first command is for `$_`, which holds the last word of the one
        // before.
        (
            Shell::Bash,
            "true x; set; declare -F",
            &[
                "__tethra_dir",
                "__tethra_order",
                "__tethra_rest",
                "__tethra_takes",
                "__tethra_texts",
            ][..],
        ),
    ] {
        let Some(lab) = &mut Lab::start_with(shell, Place::Direct, hooks) else {
            continue;
        };
        let look = format!("{{ {names}; }} > ~/names\n");
        fs::write(lab.home().join("look"), look).expect("a file to run");
        lab.run_line(". ~/look");
        let names = fs::read_to_string(lab.home().join("names")).expect("the names");
        let of_the_app: BTreeSet<&str> = names
            .split(|char: char| !char.is_alphanumeric() && char != '_')
            .filter(|name| name.starts_with("__tethra_") || name.starts_with("TETHRA_"))
            .collect();
        assert_eq!(Vec::from_iter(of_the_app), of_the_hook, "{shell:?}");
        // The start-up file of bash has one of the shell's own names, too.
        assert!(!names.contains("declare -f bind"), "{shell:?}");
    }
}

/// The lab's contract for a tab on a host: the login shell ran the command
/// the app sends, the shell that came up is the hooked one, it read the
/// user's rc file from the lab's HOME, and nothing of what the command wrote
/// on the way is left.
#[test]
fn a_tab_on_a_host_starts_from_the_command_the_app_sends() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(Setup::ssh(shell, place)) else {
                return;
            };
            let turn =
                lab.run_line("echo \"hooks=${TETHRA_SHELL_INTEGRATION:-none} tmux=${TMUX:+yes}\"");
            assert_eq!(turn.sequence(), "CDGAB", "{shell:?} {place:?}");
            match place {
                Place::Direct => assert!(
                    turn.text().contains("hooks=2 tmux=\r\n"),
                    "{shell:?}: no output of a hooked shell outside tmux in\n{}",
                    show(&turn.bytes)
                ),
                Place::Tmux => {
                    let screen = lab.screen();
                    assert!(
                        screen.iter().any(|row| row == "hooks=2 tmux=yes"),
                        "{shell:?}: no output of a hooked shell inside tmux in\n{}",
                        screen.join("\n")
                    );
                    // The session is the one the command names, stamped.
                    let stamp = lab.tmux(&["show-options", "-qv", "-t", "lab", "@tethra_iv"]);
                    assert_eq!(stamp.trim(), TMUX_INTEGRATION_VERSION, "{shell:?}");
                }
            }
            let lab_root = lab.home().parent().expect("home is in the lab").to_owned();
            let hook_files = fs::read_dir(&lab_root)
                .expect("lab directory")
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("tethra-"))
                .count();
            assert_eq!(hook_files, 0, "{shell:?} {place:?}: files left behind");
        }
    }
}

/// Ubuntu starts zsh's completion system for every user, in the file zsh
/// reads before the user's own, and the completion system asks a question at
/// the terminal when others can write to one of its directories. Nobody
/// answers in a lab. The lines stand in the lab's rc file here.
#[test]
fn the_completion_system_of_ubuntu_asks_a_lab_nothing() {
    let Some(mut lab) = Lab::open(Setup {
        rc: concat!(
            "if [[ -z $skip_global_compinit ]]; then\n",
            "  mkdir -m 777 ~/open && fpath=(~/open $fpath)\n",
            "  autoload -U compinit && compinit\n",
            "fi\n",
        ),
        ..Setup::new(Shell::Zsh, Place::Direct)
    }) else {
        return;
    };
    assert_eq!(lab.run_line("true").sequence(), "CDGAB");
}

/// A test run can be killed before it drops its labs: Ctrl-C, a timeout. A
/// tmux server is a daemon, so the lab's server, and the shell in it, must
/// end by themselves once the lab's terminals are gone. That holds for every
/// way a lab gets a server: started by the lab, by the command the app
/// sends, or by an earlier tab.
#[test]
fn tmux_server_of_a_lab_ends_with_its_terminal() {
    let Some(shell) = Shell::ALL
        .into_iter()
        .find(|&shell| Lab::start(shell, Place::Direct).is_some())
    else {
        return;
    };
    let labs = [
        Setup::new(shell, Place::Tmux),
        Setup::ssh(shell, Place::Tmux),
        Setup {
            earlier: Some(Earlier::Host),
            ..Setup::ssh(shell, Place::Tmux)
        },
        Setup {
            earlier: Some(Earlier::Project),
            ..Setup::ssh(shell, Place::Tmux)
        },
    ];
    for setup in labs {
        let Some(mut lab) = Lab::open(setup) else {
            return;
        };
        lab.run_line("echo still-here");
        lab.close_terminal();
        assert!(
            lab.tmux_server_ends_within(PATIENCE),
            "the tmux server outlived the terminals of the lab {setup:?}"
        );
    }
}

/// Type `keys` and Enter at a program that prints every line it reads with
/// the control characters spelled out. `true` when `shown` came back twice:
/// from the terminal's own echo and from the program.
fn program_reads(lab: &mut Lab, keys: &[u8], shown: &str) -> bool {
    // The program says when it runs: from then on the terminal is its own,
    // not the line editor's, and keys typed ahead are read as lines.
    lab.add_program("show-keys", "printf 'ready\\n'\nexec cat -v");
    let from = lab.type_keys(b"show-keys\r");
    let ready = |bytes: &[u8]| find(bytes, b"ready").is_some();
    assert!(
        lab.terminal().hears(from, PATIENCE, ready),
        "show-keys never started:\n{}",
        show(lab.terminal().heard_since(from))
    );
    let typed = lab.type_keys(&[keys, b"\r"].concat());
    let twice = |bytes: &[u8]| {
        bytes
            .windows(shown.len())
            .filter(|window| *window == shown.as_bytes())
            .count()
            >= 2
    };
    let came_back = lab.terminal().hears(typed, PATIENCE, twice);
    if came_back {
        // End of input ends the program; the prompt returns.
        lab.type_keys(b"\x04");
        lab.prompt_after(typed);
    }
    came_back
}

/// The lab's keyboard: bytes sent while a program runs reach that program,
/// on the pty itself and through tmux.
#[test]
fn keys_typed_at_a_program_reach_it() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                return;
            };
            assert!(
                program_reads(&mut lab, b"\x01x", "^Ax"),
                "{shell:?} {place:?}: Ctrl-a and x did not reach the program:\n{}",
                show(lab.terminal().heard_since(0))
            );
            // The shell is back and still marks its commands.
            assert_eq!(
                lab.run_line("true").sequence(),
                "CDGAB",
                "{shell:?} {place:?}"
            );
        }
    }
}

/// The bell counter is the instrument of the attention tests. A BEL that
/// ends an OSC string is part of the string, alone or inside the envelope
/// the hooks use in tmux.
#[test]
fn bells_are_counted_outside_strings() {
    assert_eq!(bells(b"one\x07two\x07"), 2);
    assert_eq!(bells(b"\x1b]133;A\x07"), 0);
    assert_eq!(bells(b"\x1b]133;D;0\x07\x07\x1b]133;A\x07"), 1);
    assert_eq!(bells(b"\x1b]0;title\x1b\\\x07"), 1);
    assert_eq!(bells(b"\x1bPtmux;\x1b\x1b]133;A\x07\x1b\\"), 0);
    assert_eq!(bells(b"\x07\x1b]0;a title that has not ended"), 1);
}

/// The byte-class check is the instrument of every test that runs on the pty
/// itself. What it lets through and what it stops, case by case.
#[test]
fn the_prompt_reset_check_allows_mode_resets_only() {
    const RESETS: &str = "\x1b(B\x0f\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u";
    const MARKS: &str = "\x1b]133;D;0\x07\x1b]133;A\x07";
    const ENVELOPE: &str = "\x1bPtmux;\x1b\x1b]133;D;0\x07\x1b\x1b]133;A\x07\x1b\\";
    const ZSH_MARK: &str = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m   \r \r";
    let plain = ResetRules::default();
    let after_signal = ResetRules {
        erase_below: true,
        row: false,
    };

    let allowed: [(Shell, String, ResetRules); 7] = [
        (Shell::Bash, String::new(), plain),
        (
            Shell::Bash,
            format!("{RESETS}\x1b[?2026l\x1b7\x1b[r\x1b8{MARKS}"),
            plain,
        ),
        (
            Shell::Bash,
            format!("{RESETS}\x1b7\x1b[r\x1b8{ENVELOPE}"),
            plain,
        ),
        (
            Shell::Bash,
            format!("{RESETS}\x1b[J\x1b7\x1b[r\x1b8"),
            after_signal,
        ),
        (
            Shell::Zsh,
            format!("{ZSH_MARK}{RESETS}\x1b[?2026l\x1b7\x1b[r\x1b8{MARKS}"),
            plain,
        ),
        (Shell::Zsh, format!("{RESETS}{MARKS}"), plain),
        (
            Shell::Zsh,
            "\x1b]7;file://host/some/dir\x1b\\".to_owned(),
            plain,
        ),
    ];
    for (shell, bytes, rules) in &allowed {
        check_prompt_reset(*shell, bytes.as_bytes(), *rules)
            .unwrap_or_else(|problem| panic!("{shell:?} must be allowed: {problem}"));
    }

    let stopped: [(Shell, String, ResetRules, &str); 16] = [
        (
            Shell::Bash,
            format!("{RESETS}\r"),
            plain,
            "a carriage return",
        ),
        (Shell::Bash, format!("{RESETS}\n"), plain, "a line feed"),
        (
            Shell::Bash,
            format!("{RESETS}\x1b[J"),
            plain,
            "an erase below the cursor",
        ),
        (
            Shell::Bash,
            "\x1b[J\x1b[J".to_owned(),
            after_signal,
            "an erase below the cursor",
        ),
        (
            Shell::Zsh,
            format!("{RESETS}\x1b[J"),
            plain,
            "an erase below the cursor",
        ),
        (
            Shell::Bash,
            format!("\x1b[?1049l{RESETS}"),
            plain,
            "an alternate-screen exit",
        ),
        (
            Shell::Bash,
            "\x1b[2J".to_owned(),
            plain,
            "the control sequence ESC[2J",
        ),
        (
            Shell::Bash,
            "\x1b[K".to_owned(),
            plain,
            "the control sequence ESC[K",
        ),
        (
            Shell::Bash,
            "\x1b[H".to_owned(),
            plain,
            "the control sequence ESC[H",
        ),
        (
            Shell::Bash,
            "\x1b[A".to_owned(),
            plain,
            "the control sequence ESC[A",
        ),
        (
            Shell::Bash,
            "\x1b[r".to_owned(),
            plain,
            "the control sequence ESC[r",
        ),
        (
            Shell::Bash,
            "\x1b7\x1b[r".to_owned(),
            plain,
            "a cursor save outside",
        ),
        (
            Shell::Bash,
            "\x1b8".to_owned(),
            plain,
            "a cursor restore outside",
        ),
        (
            Shell::Bash,
            "\x1bc".to_owned(),
            plain,
            "an escape sequence that is not a mode reset",
        ),
        (Shell::Bash, "text".to_owned(), plain, "printable text"),
        // Only zsh writes an end-of-line mark; from bash it is unexplained.
        (
            Shell::Bash,
            ZSH_MARK.to_owned(),
            plain,
            "the control sequence ESC[1m",
        ),
    ];
    for (shell, bytes, rules, reason) in &stopped {
        let problem = check_prompt_reset(*shell, bytes.as_bytes(), *rules)
            .expect_err(&format!("{shell:?} must stop {}", show(bytes.as_bytes())));
        assert!(
            problem.starts_with(reason),
            "{problem:?} does not start with {reason:?}"
        );
    }
}

/// The check is worth something only if it catches the regression it was
/// written for. The hooks of release 0.5.1 left the alternate screen and
/// erased from a carriage return after a program on their list of names, and
/// erased below the cursor after every other command.
#[test]
fn the_hooks_of_0_5_1_fail_the_prompt_reset_check() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start_with(shell, Place::Direct, Hooks::V0_5_1) else {
            continue;
        };
        // `claude` was a name on the list; this one only prints a line.
        lab.add_program("claude", "echo CLAUDE-LINE");
        let turn = lab.run_line("claude -p hi");
        let written = turn.after_output(b"CLAUDE-LINE\r\n");
        let problem = check_prompt_reset(shell, written, ResetRules::default())
            .expect_err("the cleanup after a listed program must be caught");
        assert!(
            problem.starts_with("an alternate-screen exit"),
            "{shell:?}: {problem}"
        );

        let turn = lab.run_line("echo plain");
        let written = turn.after_output(b"plain\r\n");
        let problem = check_prompt_reset(shell, written, ResetRules::default())
            .expect_err("the erase after an ordinary command must be caught");
        assert!(
            problem.starts_with("an erase below the cursor"),
            "{shell:?}: {problem}"
        );
    }
}

// ---------------------------------------------------------------------------
// Exit cleanup: what the hooks write at a prompt must not erase anything
// ---------------------------------------------------------------------------

/// Stand-ins for real programs, put on the lab's PATH. Each writes to the
/// terminal what one kind of program writes, without needing it installed.
fn install_programs(lab: &Lab) {
    // Print a few lines and exit. The names are those of programs that
    // usually take the whole screen but also have an inline form
    // (`claude -p`, `top -l 1`, `man -k`, `more` on a short file, `less` at
    // the end of a pipe): release 0.5.1 chose its cleanup by name and erased
    // the output of exactly these.
    for (name, label, count) in [
        ("claude", "CLAUDE", 6),
        ("top", "TOP", 5),
        ("man", "MAN", 5),
        ("more", "MORE", 5),
        ("less", "LESS", 5),
    ] {
        lab.add_program(
            name,
            &format!(
                "i=1; while [ $i -le {count} ]; do echo \"{label}-LINE-$i\"; i=$((i+1)); done"
            ),
        );
    }
    // `fzf --height`: draws rows below the cursor, goes back up, clears them
    // and prints the pick.
    lab.add_program(
        "fzf",
        "printf '\\n\\n\\n\\n\\033[4A'\n\
         printf '> pick\\033[K\\n  a\\033[K\\n  b\\033[K\\n  c\\033[K\\033[3A\\r'\n\
         sleep 0.2\n\
         printf '\\033[J'; echo FZF-PICK-a",
    );
    // Output whose last line has no newline.
    for name in ["vi", "nonl"] {
        lab.add_program(name, "printf 'NONL-1\\nNONL-2-no-trailing-newline'");
    }
    // One line of $1 characters and no newline. At the width of the terminal
    // the cursor stays on the last cell, about to wrap.
    for name in ["tig", "fullrow"] {
        lab.add_program(
            name,
            "s=''; i=1; while [ $i -lt \"$1\" ]; do s=\"${s}-\"; i=$((i+1)); done; printf '%sZ' \"$s\"",
        );
    }
    // Uses the alternate screen and leaves it, like less or vim.
    lab.add_program(
        "altprog",
        "printf '\\033[?1049h\\033[H\\033[2JALT-SCREEN-CONTENT\\n'; sleep 0.4; printf '\\033[?1049l'",
    );
    // Enters the alternate screen, turns on mouse and focus reporting and
    // synchronized output, hides the cursor, sets a scroll region, and is
    // killed before it can undo any of it.
    lab.add_program(
        "altdie",
        "printf '\\033[?1049h\\033[H\\033[2J\\033[?1000h\\033[?1002h\\033[?1006h\\033[?1004h\\033[?25l\\033[5;10r\\033[?2026h\\033[3;3HDYING-TUI'\n\
         sleep 0.3; kill -9 $$",
    );
    // Prints two lines and exits with mouse reporting on, the cursor hidden
    // and a colour set.
    lab.add_program(
        "mousedie",
        "printf 'MOUSE-OUT-1\\nMOUSE-OUT-2\\n\\033[?1000h\\033[?1003h\\033[?1006h\\033[?25l\\033[31m'",
    );
    // Exits with line pieces in the place of letters, the two ways there are.
    lab.add_program("linesdie", "printf 'LINES-OUT\\n\\033(0\\033)0\\016'");
    // An inline full-screen program that dies mid-frame: four rows drawn, the
    // cursor parked three rows up, then killed.
    lab.add_program(
        "framedie",
        "printf 'FRAME-1\\nFRAME-2\\nFRAME-3\\nFRAME-4\\n\\033[3A'; kill -9 $$",
    );
}

struct Scenario {
    name: &'static str,
    /// Lines to type, each with the last bytes its program writes, as the
    /// terminal receives them.
    steps: Vec<(String, Vec<u8>)>,
    /// Rows of output that must still be on the screen after the next prompt.
    rows: Vec<String>,
    /// The output ends without a newline, so the last row goes on with the
    /// shell's next prompt (bash) or its end-of-line mark (zsh).
    open_end: bool,
    /// The output ends on the last cell of a row.
    full_width: bool,
}

fn numbered(label: &str, count: usize) -> Vec<String> {
    (1..=count).map(|i| format!("{label}-LINE-{i}")).collect()
}

fn scenarios() -> Vec<Scenario> {
    let lines = |name, line: &str, label: &str, count| Scenario {
        name,
        steps: vec![(
            line.to_owned(),
            format!("{label}-LINE-{count}\r\n").into_bytes(),
        )],
        rows: numbered(label, count),
        open_end: false,
        full_width: false,
    };
    let unterminated = |name, line: &str| Scenario {
        name,
        steps: vec![(line.to_owned(), b"NONL-2-no-trailing-newline".to_vec())],
        rows: vec!["NONL-1".into(), "NONL-2-no-trailing-newline".into()],
        open_end: true,
        full_width: false,
    };
    let full_row = format!("{}Z", "-".repeat(usize::from(COLS) - 1));
    let full_width = |name, program: &str| Scenario {
        name,
        steps: vec![(format!("{program} {COLS}"), full_row.clone().into_bytes())],
        rows: vec![full_row.clone()],
        open_end: true,
        full_width: true,
    };
    let mut after_alternate_screen = numbered("CLAUDE", 6);
    after_alternate_screen.extend((1..=8).map(|i| i.to_string()));
    vec![
        lines("claude -p", "claude -p hi", "CLAUDE", 6),
        lines("top -l 1", "top -l 1", "TOP", 5),
        Scenario {
            name: "fzf --height",
            steps: vec![("fzf --height 40%".into(), b"FZF-PICK-a\r\n".to_vec())],
            rows: vec!["FZF-PICK-a".into()],
            open_end: false,
            full_width: false,
        },
        lines("man -k", "man -k x", "MAN", 5),
        lines("more", "more f", "MORE", 5),
        lines("less in a pipe", "echo x | less", "LESS", 5),
        unterminated("vi, no final newline", "vi"),
        unterminated("no final newline", "nonl"),
        full_width("tig, full-width line", "tig"),
        full_width("full-width line", "fullrow"),
        Scenario {
            name: "after an alternate-screen program",
            steps: vec![
                ("altprog".into(), b"\x1b[?1049l".to_vec()),
                ("seq 1 8".into(), b"7\r\n8\r\n".to_vec()),
                ("claude -p hi".into(), b"CLAUDE-LINE-6\r\n".to_vec()),
            ],
            rows: after_alternate_screen,
            open_end: false,
            full_width: false,
        },
    ]
}

/// Run every scenario in a fresh shell and list what went wrong: on the pty
/// itself, any byte before a prompt that could move the cursor or erase; in
/// tmux, any output row or command row that is no longer in the pane.
/// `None` when the shell is not installed.
fn inline_output_problems(shell: Shell, place: Place, hooks: Hooks) -> Option<Vec<String>> {
    let rules = ResetRules {
        row: hooks.zsh == Hooks::CURRENT.zsh,
        ..ResetRules::default()
    };
    let mut problems = Vec::new();
    for scenario in scenarios() {
        // bash still resets the scroll region before its prompt, which costs
        // a full-width line its last cell: see
        // `full_width_line_keeps_its_last_cell_in_bash`.
        if shell == Shell::Bash && scenario.full_width {
            continue;
        }
        let mut lab = Lab::start_with(shell, place, hooks)?;
        install_programs(&lab);
        let mut steps = vec![(
            "echo BEFORE-1; echo BEFORE-2".to_owned(),
            b"BEFORE-2\r\n".to_vec(),
        )];
        steps.extend(scenario.steps.iter().cloned());
        steps.push(("echo AFTER".to_owned(), b"AFTER\r\n".to_vec()));
        let turns: Vec<_> = steps.iter().map(|(line, _)| lab.run_line(line)).collect();

        let mut found = Vec::new();
        match place {
            Place::Direct => {
                for ((line, tail), turn) in steps.iter().zip(&turns) {
                    let written = turn.after_output(tail);
                    if let Err(problem) = check_prompt_reset(shell, written, rules) {
                        found.push(format!("after `{line}`: {problem}"));
                    }
                }
            }
            Place::Tmux => {
                let screen = lab.screen();
                let mut rows = vec!["BEFORE-1".to_owned(), "BEFORE-2".to_owned()];
                rows.extend(scenario.rows.iter().cloned());
                rows.push("AFTER".to_owned());
                let open_row = scenario.open_end.then(|| scenario.rows.last()).flatten();
                for row in &rows {
                    let kept = screen.iter().any(|on_screen| {
                        on_screen == row
                            || (Some(row) == open_row && on_screen.starts_with(row.as_str()))
                    });
                    if !kept {
                        found.push(format!("row {row:?} is gone"));
                    }
                }
                for (line, _) in &steps {
                    let command_row = format!("{}{line}", shell.prompt());
                    if !screen
                        .iter()
                        .any(|on_screen| on_screen.ends_with(&command_row))
                    {
                        found.push(format!("command row {command_row:?} is gone"));
                    }
                }
                if lab.pane("#{alternate_on}") != "0" {
                    found.push("the pane is still in the alternate screen".to_owned());
                }
                if !found.is_empty() {
                    found.push(format!("the pane:\n{}", screen.join("\n")));
                }
            }
        }
        problems.extend(
            found
                .into_iter()
                .map(|problem| format!("[{}] {problem}", scenario.name)),
        );
    }
    Some(problems)
}

fn assert_inline_output_survives(shell: Shell, place: Place) {
    let Some(problems) = inline_output_problems(shell, place, Hooks::CURRENT) else {
        return;
    };
    assert!(
        problems.is_empty(),
        "{shell:?} {place:?}: output did not survive the next prompt:\n{}",
        problems.join("\n")
    );
}

#[test]
fn inline_output_survives_the_prompt_in_zsh() {
    assert_inline_output_survives(Shell::Zsh, Place::Direct);
}

#[test]
fn inline_output_survives_the_prompt_in_zsh_inside_tmux() {
    assert_inline_output_survives(Shell::Zsh, Place::Tmux);
}

#[test]
fn inline_output_survives_the_prompt_in_bash() {
    assert_inline_output_survives(Shell::Bash, Place::Direct);
}

#[test]
fn inline_output_survives_the_prompt_in_bash_inside_tmux() {
    assert_inline_output_survives(Shell::Bash, Place::Tmux);
}

/// A pane that once showed an alternate-screen program keeps a saved cursor
/// from that time; an unconditional `ESC[?1049l` restores it and whatever
/// the hook erases next goes from there. The whole pane must read as typed.
#[test]
fn output_survives_after_an_alternate_screen_program_in_tmux() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Tmux) else {
            continue;
        };
        install_programs(&lab);
        let typed = [
            "echo KEEP-1; echo KEEP-2",
            "altprog",
            "seq 1 3",
            "claude -p hi",
        ];
        for line in typed {
            lab.run_line(line);
        }
        let prompt = shell.prompt();
        let mut expected = vec![
            format!("{prompt}echo KEEP-1; echo KEEP-2"),
            "KEEP-1".to_owned(),
            "KEEP-2".to_owned(),
            // One empty row between a command and the next prompt.
            String::new(),
            format!("{prompt}altprog"),
            String::new(),
            format!("{prompt}seq 1 3"),
            "1".to_owned(),
            "2".to_owned(),
            "3".to_owned(),
            String::new(),
            format!("{prompt}claude -p hi"),
        ];
        expected.extend(numbered("CLAUDE", 6));
        expected.push(String::new());
        expected.push(prompt.trim_end().to_owned());
        assert_eq!(lab.screen(), expected, "{shell:?}");
        assert_eq!(lab.pane("#{alternate_on}"), "0", "{shell:?}");
    }
}

/// Inside tmux only tmux knows whether the pane is in the alternate screen,
/// so the hook asks it. A program killed there must not leave the shell
/// stranded in it, nor leave its modes on.
#[test]
fn program_killed_in_the_alternate_screen_is_recovered_in_tmux() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Tmux) else {
            continue;
        };
        install_programs(&lab);
        lab.run_line("echo KEEP-1; echo KEEP-2");
        lab.run_line("altdie");
        lab.run_line("echo AFTER");

        assert_eq!(lab.pane("#{alternate_on}"), "0", "{shell:?}");
        let screen = lab.screen();
        let shown = screen.join("\n");
        for row in ["KEEP-1", "KEEP-2", "AFTER"] {
            assert!(
                screen.iter().any(|on_screen| on_screen == row),
                "{shell:?}: {row} is gone:\n{shown}"
            );
        }
        assert!(
            !shown.contains("DYING-TUI"),
            "{shell:?}: the dead program's frame is on screen:\n{shown}"
        );
        assert_eq!(
            lab.pane("#{mouse_any_flag}"),
            "0",
            "{shell:?}: mouse reporting stayed on"
        );
        assert_eq!(
            lab.pane("#{cursor_flag}"),
            "1",
            "{shell:?}: the cursor stayed hidden"
        );
    }
}

/// On the normal screen, too, a program can die with a part of the rows set to
/// scroll. Every line of what comes next would go through those rows alone.
/// Where the shell starts no row of its own for the prompt, or leaves none
/// empty above it, the prompt itself has to see to it.
#[test]
fn a_program_killed_with_a_scroll_region_leaves_none() {
    for (shell, rc, row) in [
        (Shell::Zsh, "", true),
        (Shell::Zsh, "unsetopt prompt_cr\n", true),
        (Shell::Bash, "", true),
        (Shell::Bash, "", false),
    ] {
        let Some(mut lab) = Lab::open(Setup {
            rc,
            row,
            ..Setup::new(shell, Place::Tmux)
        }) else {
            continue;
        };
        let region = "#{scroll_region_upper} #{scroll_region_lower}";
        lab.add_program(
            "regiondie",
            "printf '\\033[3;6r\\033[3;1H'; sleep 1; kill -9 $$",
        );
        let from = lab.type_keys(b"regiondie\r");
        assert!(
            lab.wait_until(PATIENCE, |lab| lab.pane(region) == "2 5"),
            "{shell:?}: the program has set none"
        );
        lab.prompt_after(from);
        assert!(
            lab.wait_until(PATIENCE, |lab| lab.pane(region)
                == format!("0 {}", ROWS - 1)),
            "{shell:?}: the scroll region stayed set: {}",
            lab.pane(region)
        );
    }
}

/// With a ZDOTDIR of the user's own zsh finds its files there, and what the
/// shell starts finds the variable as it was.
#[test]
fn a_zdotdir_of_the_users_own_is_where_zsh_finds_its_files() {
    let Some(mut lab) = Lab::start(Shell::Zsh, Place::Direct) else {
        return;
    };
    let own = lab.home().join("zsh files");
    fs::create_dir(&own).expect("directory");
    let rc = fs::read_to_string(lab.home().join(".zshrc")).expect("rc file");
    fs::write(own.join(".zshrc"), format!("{rc}\nown_rc=read\n")).expect("rc file");
    fs::write(own.join(".zshenv"), "own_env=read\n").expect("environment file");
    lab.restart_shell(&format!("TETHRA_USER_ZDOTDIR='{}'", own.display()));
    let turn = lab.run_line("echo \"$own_env $own_rc\"; printenv ZDOTDIR");
    assert!(
        turn.text()
            .contains(&format!("read read\r\n{}\r\n", own.display())),
        "{}",
        turn.text()
    );
}

/// Tab goes from one candidate to the next in bash as well, where it would
/// ring the bell and print all of them with every press.
#[test]
fn tab_puts_one_candidate_after_the_other_into_the_line_of_bash() {
    let Some(mut lab) = Lab::start(Shell::Bash, Place::Direct) else {
        return;
    };
    for name in ["word-one", "word-two"] {
        fs::write(lab.home().join(name), "").expect("file");
    }
    // After the last one comes what was typed, and a newer readline puts in
    // first what all of them have in common.
    let after = |lab: &mut Lab, tabs: usize| {
        printed_by(lab, &format!("printf '%s\\n' wo{}\r", "\t".repeat(tabs)))
    };
    let printed: Vec<String> = (2..=4).map(|tabs| after(&mut lab, tabs)).collect();
    for one in ["word-one", "word-two"] {
        assert!(
            printed
                .iter()
                .any(|text| text.starts_with(&format!("{one}\r\n"))),
            "{one}: {printed:?}"
        );
    }
}

/// `TMUX` names a tmux server; it does not say that the shell is in one of
/// its panes. An app started from a tmux pane hands the variable, and
/// `TMUX_PANE`, to every shell it starts, each on a terminal of its own. Such
/// a shell must not act on the state of that pane: leaving an alternate
/// screen its terminal is not in puts the cursor back on an old position, the
/// prompt is drawn there, and zsh erases everything below it.
#[test]
fn alternate_screen_of_a_pane_the_shell_is_not_in_is_left_alone() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Direct) else {
            continue;
        };
        // A full-screen program in a pane elsewhere; it ends by itself.
        let Some(pane) = lab.pane_elsewhere(
            "printf '\\033[?1049h'; exec /bin/sleep 120",
            "#{alternate_on}",
        ) else {
            return;
        };
        let typed = [
            format!("export TMUX='{}' TMUX_PANE='{}'", pane.tmux, pane.id),
            // What the hook asks, typed by hand: without the answer `1` the
            // rest of this test would prove nothing.
            "command tmux display-message -p -t \"$TMUX_PANE\" 'in-alternate-screen=#{alternate_on}'"
                .to_owned(),
            "echo KEEP".to_owned(),
        ];
        let turns: Vec<_> = typed.iter().map(|line| lab.run_line(line)).collect();
        assert!(
            turns[1].text().contains("in-alternate-screen=1\r\n"),
            "{shell:?}: the shell cannot ask about the pane elsewhere:\n{}",
            show(&turns[1].bytes)
        );
        for (line, turn) in typed.iter().zip(&turns) {
            assert!(
                !turn.bytes.windows(8).any(|bytes| bytes == b"\x1b[?1049l"),
                "{shell:?}: after `{line}` the hook left an alternate screen its terminal is not in:\n{}",
                show(&turn.bytes)
            );
        }
    }
}

/// What starts the envelope that makes tmux hand a string on to its client.
const ENVELOPE: &[u8] = b"\x1bPtmux;";

/// The envelope is for a shell in a pane: tmux takes it off. A shell that has
/// `TMUX` and `TMUX_PANE` only because the app that started it ran in a pane
/// writes to a terminal of the app's own, where nothing does, so it sends its
/// marks bare, from its first prompt on. The same when that tmux is gone.
#[test]
fn a_shell_in_no_pane_sends_its_marks_bare() {
    for shell in Shell::ALL {
        for server_runs in [true, false] {
            let Some(mut lab) = Lab::start(shell, Place::Direct) else {
                continue;
            };
            let Some(pane) = lab.pane_elsewhere("exec /bin/sleep 120", "1") else {
                return;
            };
            if !server_runs {
                lab.tmux(&["kill-server"]);
                assert!(lab.tmux_server_ends_within(PATIENCE));
            }
            let variables = format!("TMUX='{}' TMUX_PANE='{}'", pane.tmux, pane.id);
            let what = format!("{shell:?}, server runs: {server_runs}");

            let started = lab.restart_shell(&variables);
            let set = lab.run_line("echo \"inherited=${TMUX:+yes}${TMUX_PANE:+yes}\"");
            assert!(
                set.text().contains("inherited=yesyes\r\n"),
                "{what}: the new shell has no TMUX:\n{}",
                show(&set.bytes)
            );
            let failed = lab.run_line("false");
            for turn in [&started, &set, &failed] {
                assert!(
                    find(&turn.bytes, ENVELOPE).is_none(),
                    "{what}: a mark in an envelope nothing takes off:\n{}",
                    show(&turn.bytes)
                );
            }
            // What the app makes of the bytes.
            assert_eq!(
                Osc133Parser::new().push(&failed.bytes),
                [
                    BlockEvent::OutputStart,
                    BlockEvent::CommandEnd { exit_code: Some(1) },
                    BlockEvent::PromptStart,
                    BlockEvent::CommandStart,
                ],
                "{what}"
            );
            // Outside tmux the hook ends synchronized output itself.
            assert!(
                find(failed.after_last_line(), b"\x1b[?2026l").is_some(),
                "{what}: treated as a shell in tmux:\n{}",
                show(&failed.bytes)
            );
        }
    }
}

/// Which pane a shell is in does not change, so it asks tmux that once. A
/// prompt starts no process for it: in a pane only the question about the
/// alternate screen is left, after a command, and outside of one nothing.
#[test]
fn a_shell_asks_tmux_once_which_pane_it_is_in() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                continue;
            };
            let variables = match place {
                Place::Tmux => String::new(),
                Place::Direct => {
                    let Some(pane) = lab.pane_elsewhere("exec /bin/sleep 120", "1") else {
                        return;
                    };
                    format!("TMUX='{}' TMUX_PANE='{}'", pane.tmux, pane.id)
                }
            };
            lab.count_tmux_calls();
            lab.restart_shell(&variables);
            let at_start = lab.tmux_calls();
            assert_eq!(at_start.len(), 1, "{shell:?} {place:?}: {at_start:?}");
            assert!(at_start[0].contains("#{pane_tty}"), "{at_start:?}");

            for _ in 0..3 {
                assert_eq!(lab.run_line("true").sequence(), "CDGAB");
            }
            lab.run_line("");
            let after: Vec<String> = lab.tmux_calls().split_off(at_start.len());
            let commands = match place {
                Place::Direct => 0,
                Place::Tmux => 3,
            };
            assert_eq!(after.len(), commands, "{shell:?} {place:?}: {after:?}");
        }
    }
}

/// A shell in a pane whose PATH has no tmux cannot ask. It keeps the
/// envelope: without it tmux would drop every mark.
#[test]
fn a_shell_in_a_pane_that_cannot_ask_tmux_keeps_the_envelope() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Tmux) else {
            continue;
        };
        // All that the next shell finds is the lab's own directory of
        // programs, which is the first one on its PATH.
        lab.add_program("tty", "exec /usr/bin/tty");
        lab.add_to_rc("PATH=${PATH%%:*}");
        // A prompt is seen when its marks have come through tmux.
        lab.restart_shell("");
        let turn = lab.run_line("type tmux >/dev/null 2>&1 || echo no-tmux-here");
        assert_eq!(turn.sequence(), "CDGAB", "{shell:?}");
        let screen = lab.screen();
        assert!(
            screen.iter().any(|row| row == "no-tmux-here"),
            "{shell:?}: the shell finds tmux, so this shows nothing:\n{}",
            screen.join("\n")
        );
    }
}

/// The mode resets are the part of the cleanup that stays: a program that
/// exits with mouse reporting on and the cursor hidden must not leave the
/// prompt that way, and its output must still be there.
#[test]
fn mouse_modes_left_on_are_reset() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                continue;
            };
            install_programs(&lab);
            let turn = lab.run_line("mousedie");
            match place {
                Place::Direct => {
                    let written = turn.after_output(b"\x1b[31m");
                    check_prompt_reset(shell, written, ResetRules::ROW)
                        .unwrap_or_else(|problem| panic!("{shell:?}: {problem}"));
                    for reset in [
                        "\x1b[0m",
                        "\x1b[?25h",
                        "\x1b[?1000l",
                        "\x1b[?1003l",
                        "\x1b[?1006l",
                    ] {
                        assert!(
                            written
                                .windows(reset.len())
                                .any(|bytes| bytes == reset.as_bytes()),
                            "{shell:?}: no {} before the prompt in {}",
                            show(reset.as_bytes()),
                            show(written)
                        );
                    }
                }
                Place::Tmux => {
                    assert_eq!(
                        lab.pane("#{mouse_any_flag}"),
                        "0",
                        "{shell:?}: mouse reporting stayed on"
                    );
                    assert_eq!(
                        lab.pane("#{cursor_flag}"),
                        "1",
                        "{shell:?}: the cursor stayed hidden"
                    );
                    let screen = lab.screen();
                    for row in ["MOUSE-OUT-1", "MOUSE-OUT-2"] {
                        assert!(
                            screen.iter().any(|on_screen| on_screen == row),
                            "{shell:?}: {row} is gone:\n{}",
                            screen.join("\n")
                        );
                    }
                }
            }
        }
    }
}

/// A program that is killed, or a file that was shown, can leave the terminal
/// with line pieces in the place of letters. What is typed next is letters.
#[test]
fn letters_are_letters_again_at_the_next_prompt() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                continue;
            };
            install_programs(&lab);
            let turn = lab.run_line("linesdie");
            match place {
                Place::Direct => {
                    let written = turn.after_output(b"\x0e");
                    check_prompt_reset(shell, written, ResetRules::ROW)
                        .unwrap_or_else(|problem| panic!("{shell:?}: {problem}"));
                    for letters in [&b"\x1b(B"[..], b"\x0f"] {
                        assert!(
                            written.windows(letters.len()).any(|bytes| bytes == letters),
                            "{shell:?}: no {} before the prompt in {}",
                            show(letters),
                            show(written)
                        );
                    }
                }
                Place::Tmux => {
                    lab.run_line("echo LETTERS-OUT");
                    let rows = lab.tmux(&["capture-pane", "-e", "-p"]);
                    let row = rows.lines().find(|row| row.contains("LETTERS-OUT"));
                    assert!(row.is_some(), "{shell:?}: {rows}");
                    // That is how tmux writes line pieces.
                    assert!(
                        !rows.contains('\x0e'),
                        "{shell:?}: {}",
                        show(rows.as_bytes())
                    );
                }
            }
        }
    }
}

/// A program that exits with synchronized output on leaves the display
/// frozen. On the pty itself the hook ends it. Inside tmux it must not send
/// that: tmux then drops the marks that follow, and it ends a pane's
/// synchronized output by itself.
#[test]
fn synchronized_output_left_on_is_ended_without_losing_marks() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                continue;
            };
            lab.add_program("syncdie", "printf 'SYNC-OUT-1\\nSYNC-OUT-2\\n\\033[?2026h'");
            let turn = lab.run_line("syncdie");
            assert_eq!(turn.sequence(), "CDGAB", "{shell:?} {place:?}");
            match place {
                Place::Direct => {
                    let written = turn.after_output(b"\x1b[?2026h");
                    check_prompt_reset(shell, written, ResetRules::ROW)
                        .unwrap_or_else(|problem| panic!("{shell:?}: {problem}"));
                    assert!(
                        written.windows(8).any(|bytes| bytes == b"\x1b[?2026l"),
                        "{shell:?}: synchronized output stayed on: {}",
                        show(written)
                    );
                }
                Place::Tmux => {
                    let screen = lab.screen();
                    for row in ["SYNC-OUT-1", "SYNC-OUT-2"] {
                        assert!(
                            screen.iter().any(|on_screen| on_screen == row),
                            "{shell:?}: {row} is gone:\n{}",
                            screen.join("\n")
                        );
                    }
                }
            }
            let turn = lab.run_line("echo AFTER");
            assert_eq!(turn.sequence(), "CDGAB", "{shell:?} {place:?}");
        }
    }
}

/// zsh resets the scroll region only when its `prompt_cr` option is on: only
/// then has zsh itself moved the cursor to column 0 before the hook runs.
/// With the option off the cursor may still sit on the last cell of a full
/// row, about to wrap, and restoring it there would let the prompt overwrite
/// that cell.
#[test]
fn zsh_without_prompt_cr_keeps_a_full_width_line() {
    let full_row = format!("{}Z", "-".repeat(usize::from(COLS) - 1));
    for place in Place::ALL {
        let Some(mut lab) = Lab::start(Shell::Zsh, place) else {
            return;
        };
        install_programs(&lab);
        lab.run_line("unsetopt prompt_cr");
        let turn = lab.run_line(&format!("fullrow {COLS}"));
        match place {
            Place::Direct => {
                let written = turn.after_output(full_row.as_bytes());
                check_prompt_reset(Shell::Zsh, written, ResetRules::ROW)
                    .unwrap_or_else(|problem| panic!("{problem}"));
                assert!(
                    !written.windows(2).any(|bytes| bytes == b"\x1b8"),
                    "a cursor restore with a wrap pending: {}",
                    show(written)
                );
            }
            Place::Tmux => {
                let screen = lab.screen();
                assert!(
                    screen.contains(&full_row),
                    "the full-width row lost a cell:\n{}",
                    screen.join("\n")
                );
            }
        }
    }
}

/// An inline full-screen program killed mid-frame leaves its cursor above
/// rows it drew. zsh clears below its prompt by itself; readline does not,
/// so the bash hook erases below the cursor after a command that died from a
/// signal, and only then. Without it the next output lands in the old frame.
#[test]
fn killed_inline_program_leaves_no_rows_under_the_prompt() {
    for shell in Shell::ALL {
        // What tmux shows afterwards.
        if let Some(mut lab) = Lab::start(shell, Place::Tmux) {
            install_programs(&lab);
            lab.run_line("echo KEEP-A; echo KEEP-B");
            lab.run_line("framedie");
            lab.run_line("echo AFTER");
            let screen = lab.screen();
            let shown = screen.join("\n");
            for row in ["KEEP-A", "KEEP-B", "FRAME-1", "AFTER"] {
                assert!(
                    screen.iter().any(|on_screen| on_screen == row),
                    "{shell:?}: {row} is gone:\n{shown}"
                );
            }
            for debris in ["FRAME-3", "FRAME-4", "AFTER-"] {
                assert!(
                    !shown.contains(debris),
                    "{shell:?}: {debris} is left of the dead frame:\n{shown}"
                );
            }
        }
        // What the hook wrote to get there.
        if let Some(mut lab) = Lab::start(shell, Place::Direct) {
            install_programs(&lab);
            let turn = lab.run_line("framedie");
            assert_eq!(
                turn.exit_status(),
                Some(137),
                "{shell:?}: killed by signal 9"
            );
            let rules = ResetRules {
                erase_below: shell == Shell::Bash,
                row: true,
            };
            let written = turn.after_last_line();
            check_prompt_reset(shell, written, rules)
                .unwrap_or_else(|problem| panic!("{shell:?}: {problem}"));
            let erases = written
                .windows(3)
                .filter(|bytes| bytes == b"\x1b[J")
                .count();
            assert_eq!(
                erases,
                usize::from(shell == Shell::Bash),
                "{shell:?}: {}",
                show(written)
            );

            // A command that merely fails gets no erase.
            let turn = lab.run_line("false");
            check_prompt_reset(shell, turn.after_last_line(), ResetRules::ROW)
                .unwrap_or_else(|problem| panic!("{shell:?} after `false`: {problem}"));
        }
    }
}

/// bash resets the scroll region (save cursor, reset, restore cursor) before
/// it draws its prompt. Restoring the cursor drops a pending wrap, so after
/// a line that exactly fills a row the prompt overwrites the row's last
/// cell. zsh is not affected: it has already moved to a new line by then.
#[test]
fn full_width_line_keeps_its_last_cell_in_bash() {
    let full_row = format!("{}Z", "-".repeat(usize::from(COLS) - 1));
    if let Some(mut lab) = Lab::start(Shell::Bash, Place::Tmux) {
        install_programs(&lab);
        lab.run_line(&format!("fullrow {COLS}"));
        let screen = lab.screen();
        assert!(
            screen.contains(&full_row),
            "the full-width row lost a cell:\n{}",
            screen.join("\n")
        );
    }
    if let Some(mut lab) = Lab::start(Shell::Bash, Place::Direct) {
        install_programs(&lab);
        let turn = lab.run_line(&format!("fullrow {COLS}"));
        let written = turn.after_output(full_row.as_bytes());
        // bash 5 enables bracketed paste after the hook's row. Unless a line
        // end comes behind the cursor restore, which is as good as the wrap.
        let written = written.strip_suffix(b"\x1b[?2004h").unwrap_or(written);
        let without_row = written.strip_suffix(b"\x1b8\r\n").unwrap_or(written);
        assert!(
            !without_row.windows(2).any(|bytes| bytes == b"\x1b8"),
            "a cursor restore before the prompt drops the pending wrap: {}",
            show(written)
        );
    }
}

// ---------------------------------------------------------------------------
// Hostile .git/HEAD
// ---------------------------------------------------------------------------
//
// A hook that reads `.git/HEAD` itself, instead of asking git, reads whatever
// sits at that path in any directory the user enters: something another
// user planted in a shared directory, or something an archive unpacked. The
// read must be bounded and must refuse anything that is not an ordinary file
// in a directory only the user can change.

/// How long a prompt may take in a directory with a hostile `.git`.
const HOSTILE_HEAD_BUDGET: Duration = Duration::from_millis(200);

enum HostileHead {
    /// A named pipe nobody writes to: an unbounded read blocks for ever.
    Fifo,
    /// A link to a device that never ends: an unbounded read eats memory.
    DeviceLink,
    /// One line of 64 MiB.
    HugeLine,
    /// A well-formed HEAD in a git directory that everybody can write to,
    /// standing in for a directory that belongs to somebody else.
    OpenDirectory,
}

fn hostile_head_cannot_stall_the_prompt(case: HostileHead) {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Direct) else {
            continue;
        };
        let git = lab.home().join("planted").join(".git");
        fs::create_dir_all(git.join("objects")).expect("git dir");
        fs::create_dir_all(git.join("refs/heads")).expect("git dir");
        let head = git.join("HEAD");
        match case {
            HostileHead::Fifo => {
                let made = Command::new("mkfifo").arg(&head).status().expect("mkfifo");
                assert!(made.success(), "mkfifo failed");
            }
            HostileHead::DeviceLink => {
                std::os::unix::fs::symlink("/dev/zero", &head).expect("symlink");
            }
            HostileHead::HugeLine => {
                let mut line = b"ref: refs/heads/".to_vec();
                line.resize(64 * 1024 * 1024, b'a');
                line.push(b'\n');
                fs::write(&head, line).expect("huge HEAD");
            }
            HostileHead::OpenDirectory => {
                fs::write(&head, "ref: refs/heads/planted\n").expect("HEAD");
                fs::set_permissions(&git, fs::Permissions::from_mode(0o777)).expect("chmod");
            }
        }
        // The prompt after `cd` is the first to look at the directory; the
        // one after `true` shows the shell is still alive in it.
        for line in ["cd planted", "true"] {
            let turn = lab
                .try_run_line(line, Duration::from_secs(5))
                .unwrap_or_else(|problem| panic!("{shell:?}: no prompt after `{line}`: {problem}"));
            assert!(
                turn.prompt_after < HOSTILE_HEAD_BUDGET,
                "{shell:?}: the prompt after `{line}` took {:?}",
                turn.prompt_after
            );
            assert_eq!(
                turn.branch(),
                "",
                "{shell:?}: a branch was read from the hostile HEAD"
            );
        }
    }
}

#[test]
fn head_that_is_a_fifo_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::Fifo);
}

#[test]
fn head_that_links_to_a_device_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::DeviceLink);
}

#[test]
fn head_with_a_64_mib_line_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::HugeLine);
}

#[test]
fn head_in_a_git_directory_others_can_write_is_not_read() {
    hostile_head_cannot_stall_the_prompt(HostileHead::OpenDirectory);
}

// ---------------------------------------------------------------------------
// Tabs on an SSH host: the command the app sends, and the hidden tmux server
// ---------------------------------------------------------------------------

/// An account whose login shell is `/bin/sh`, on a host where that is dash.
/// dash ends at once, and the tab with it, at an option it does not know, so
/// nothing that only bash takes may be in the command that starts it. It gets
/// a plain terminal: a login shell, and no hooks.
#[test]
fn a_login_shell_that_is_dash_opens_at_its_prompt() {
    for place in Place::ALL {
        // Its prompt is set in `.profile`, which only a login shell reads.
        let Some(mut lab) = Lab::open(Setup::ssh_dash(place)) else {
            return;
        };
        let turn = lab.run_line(
            "echo \"answer=$((40+2)) bash=${BASH_VERSION:-no} hooks=${TETHRA_SHELL_INTEGRATION:-none}\"",
        );
        assert_eq!(turn.sequence(), "A", "{place:?}");
        let answer = "answer=42 bash=no hooks=none";
        match place {
            Place::Direct => assert!(
                turn.text().contains(&format!("{answer}\r\n")),
                "no answer in\n{}",
                show(&turn.bytes)
            ),
            Place::Tmux => {
                let screen = lab.screen();
                assert!(
                    screen.iter().any(|row| row == answer),
                    "no answer in\n{}",
                    screen.join("\n")
                );
            }
        }
    }
}

/// What a prompt framework does in the user's rc file: it sets its options
/// inside a function, and its prompt calls a function. The app's start-up
/// files run before the user's; if they leave `localoptions` on, zsh puts
/// every option back when the function returns, and the prompt shows the
/// call instead of its output.
#[test]
fn zsh_options_survive_the_ssh_wrapper() {
    const FRAMEWORK: &str = "lab_framework() { setopt prompt_subst auto_cd }
lab_framework
lab_tag() { print -n 'tag-ok ' }
PS1='$(lab_tag)zp%% '
";
    let mut problems = Vec::new();
    for place in Place::ALL {
        let Some(mut lab) = Lab::open(Setup {
            rc: FRAMEWORK,
            ..Setup::ssh(Shell::Zsh, place)
        }) else {
            return;
        };
        let turn = lab.run_line(
            "print -r -- \"subst=${options[promptsubst]} autocd=${options[autocd]} localoptions=${options[localoptions]}\"",
        );
        let (options, prompt) = match place {
            // The output follows its mark, and the turn ends with the
            // prompt that follows the command.
            Place::Direct => {
                let output = turn.mark("133;C").expect("output mark").end;
                let output = String::from_utf8_lossy(&turn.bytes[output..]).into_owned();
                let text = turn.text();
                let prompt = text.rsplit(['\r', '\n']).next().unwrap_or_default();
                (
                    output.lines().next().unwrap_or_default().to_owned(),
                    prompt.to_owned(),
                )
            }
            Place::Tmux => {
                let screen = lab.screen();
                let options = screen.iter().find(|row| row.starts_with("subst="));
                (
                    options.cloned().unwrap_or_default(),
                    screen.last().cloned().unwrap_or_default(),
                )
            }
        };
        if options.trim_end() != "subst=on autocd=on localoptions=off" {
            problems.push(format!(
                "{place:?}: the user's rc file set two options in a function; at the prompt: {options}"
            ));
        }
        if !prompt.contains("tag-ok zp%") || prompt.contains("lab_tag") {
            problems.push(format!(
                "{place:?}: the prompt shows the call, not its output: {prompt:?}"
            ));
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// What a command typed as `keys` prints, in a local tab.
fn printed_by(lab: &mut Lab, keys: &str) -> String {
    let started = Instant::now();
    let mut from = lab.type_keys(keys.as_bytes());
    // Readline reprints PS1, marks and all, when Tab shows candidates. That
    // prompt is not the one after the command.
    let turn = loop {
        let turn = lab.prompt_after(from);
        if turn.mark("133;C").is_some() {
            break turn;
        }
        if started.elapsed() > PATIENCE {
            panic!("output mark in {}", show(&turn.bytes));
        }
        from += turn.bytes.len();
    };
    let output = turn.mark("133;C").expect("output mark").end;
    let end = turn.mark("133;D").expect("end mark").start;
    String::from_utf8_lossy(&turn.bytes[output..end]).into_owned()
}

/// Option with an arrow to the side is ESC [ 1 ; 3 D or C. zsh and readline
/// know neither, and typed `;3D` into the line.
#[test]
fn option_with_an_arrow_moves_by_a_word() {
    for shell in [Shell::Zsh, Shell::Bash] {
        let Some(mut lab) = Lab::start(shell, Place::Direct) else {
            return;
        };
        let back = printed_by(&mut lab, "echo one two three\x1b[1;3DX\r");
        assert!(back.contains("one two Xthree\r\n"), "{shell:?}: {back:?}");
        let forth = printed_by(&mut lab, "echo one two three\x01\x1b[1;3C\x1b[1;3CX\r");
        // zsh goes to the start of the next word, readline to the end of this one.
        let expected = match shell {
            Shell::Zsh => "one Xtwo three\r\n",
            _ => "oneX two three\r\n",
        };
        assert!(forth.contains(expected), "{shell:?}: {forth:?}");

        // A key that the user has bound does what the user wants.
        lab.add_to_rc(match shell {
            Shell::Zsh => "bindkey '^[[1;3D' beginning-of-line",
            _ => r#"bind '"\e[1;3D": beginning-of-line'"#,
        });
        lab.restart_shell("");
        let own = printed_by(&mut lab, "one two\x1b[1;3Decho \r");
        assert!(own.contains("one two\r\n"), "{shell:?}: {own:?}");
    }
}

/// With the keys of vi Escape ends the insert mode, and a key that a terminal
/// sends as Escape and something behind it does the same where the shell has
/// nothing on it: the letters typed next are commands then. These are the keys
/// that the app sends for editing, alone and through tmux.
#[test]
fn the_keys_that_edit_a_line_stay_in_the_insert_mode_of_vi() {
    const WORD_LEFT: &str = "\x1b[1;3D";
    let cases: [(&str, String, &str, &str); 9] = [
        (
            "Option+Left",
            WORD_LEFT.into(),
            "one two Xthree",
            "one two Xthree",
        ),
        (
            "Option+Right",
            format!("{WORD_LEFT}{WORD_LEFT}\x1b[1;3C"),
            "one two Xthree",
            "one twoX three",
        ),
        (
            "Option+Backspace",
            "\x1b[7703~".into(),
            "one two X",
            "one two X",
        ),
        (
            "Option+Delete",
            format!("{WORD_LEFT}{WORD_LEFT}\x1b[3;3~"),
            "one X three",
            "one X three",
        ),
        (
            "Delete",
            format!("{WORD_LEFT}\x1b[3~"),
            "one two Xhree",
            "one two Xhree",
        ),
        (
            "Undo",
            "\x17\x1f".into(),
            "one two threeX",
            "one two threeX",
        ),
        (
            "Shift+Tab",
            "\x1b[Z".into(),
            "one two threeX",
            "one two threeX",
        ),
        (
            "Up and Down",
            "\x1b[A\x1b[B".into(),
            "one two threeX",
            "one two threeX",
        ),
        // Only zsh can do again what was undone.
        ("Redo", "\x17\x1f\x1b[7702~".into(), "one two X", ""),
    ];
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                return;
            };
            let (vi, emacs) = match shell {
                Shell::Zsh => ("bindkey -v", "bindkey -e"),
                _ => ("set -o vi", "set -o emacs"),
            };
            for mode in [vi, emacs] {
                lab.run_line(mode);
                for (key, bytes, zsh, bash) in &cases {
                    let expected = if shell == Shell::Zsh { zsh } else { bash };
                    if expected.is_empty() {
                        continue;
                    }
                    lab.run_line(&format!("> ~/printed echo one two three{bytes}X"));
                    let printed = fs::read_to_string(lab.home().join("printed"));
                    let printed = printed.expect("what the command printed");
                    assert_eq!(
                        &printed.trim_end(),
                        expected,
                        "{shell:?} {place:?} {mode}: {key}"
                    );
                }
            }
        }
    }
}

/// What the alert hook of a project tab writes for a session, once it has.
fn alert_file(lab: &Lab, session: &str) -> Option<String> {
    fs::read_to_string(lab.home().join(".tethra/alerts").join(session)).ok()
}

/// A bell is how a program in a tab asks for attention, and for a tab in the
/// background it is all the app has. It must reach the terminal of the
/// session it rang in, once, and no other; and on a server a project tab
/// started, tmux must run the hook that leaves a note for the app.
#[test]
fn program_bell_still_reaches_the_client() {
    const SETTLE: Duration = Duration::from_millis(300);
    let rang = |bytes: &[u8]| bells(bytes) > 0;
    for shell in Shell::ALL {
        // A server the tab itself starts.
        let Some(mut lab) = Lab::open(Setup::ssh(shell, Place::Tmux)) else {
            return;
        };
        let from = lab.terminal().position();
        lab.run_line("printf '\\a'");
        assert!(
            lab.terminal().hears(from, PATIENCE, rang),
            "{shell:?}: the bell did not reach the tab's terminal"
        );
        lab.terminal().listen(SETTLE);
        assert_eq!(bells(lab.terminal().heard_since(from)), 1, "{shell:?}");
        drop(lab);

        // A server a project tab of the last release started.
        let Some(mut lab) = Lab::open(Setup {
            earlier: Some(Earlier::Project),
            ..Setup::ssh(shell, Place::Tmux)
        }) else {
            return;
        };
        let project = Earlier::Project.session();
        let from = lab.terminal().position();
        let project_from = lab.earlier_tab().position();
        lab.run_line("printf '\\a'");
        assert!(
            lab.terminal().hears(from, PATIENCE, rang),
            "{shell:?}: the bell did not reach the tab's terminal on a project tab's server"
        );
        assert!(
            lab.wait_until(PATIENCE, |lab| alert_file(lab, "lab").as_deref()
                == Some("bell")),
            "{shell:?}: no note for the app about the bell in the tab's session"
        );
        // The agent in the project tab rings when it reads a line.
        lab.tmux(&["send-keys", "-t", project, "Enter"]);
        assert!(
            lab.earlier_tab().hears(project_from, PATIENCE, rang),
            "{shell:?}: the agent's bell did not reach the project tab's terminal"
        );
        assert!(
            lab.wait_until(PATIENCE, |lab| alert_file(lab, project).as_deref()
                == Some("bell")),
            "{shell:?}: no note for the app about the agent's bell"
        );
        // Each terminal heard its own session's bell and not the other's.
        lab.terminal().listen(SETTLE);
        lab.earlier_tab().listen(Duration::ZERO);
        assert_eq!(bells(lab.terminal().heard_since(from)), 1, "{shell:?}");
        assert_eq!(
            bells(lab.earlier_tab().heard_since(project_from)),
            1,
            "{shell:?}"
        );
    }
}

/// The servers a persistent tab can find: none, so the tab starts one, or
/// one the last release started for a tab of any kind.
const SERVERS: [Option<Earlier>; 4] = [
    None,
    Some(Earlier::Host),
    Some(Earlier::Project),
    Some(Earlier::Plain),
];

/// A persistent tab on a host, opened by this build.
fn persistent_tab(shell: Shell, earlier: Option<Earlier>) -> Setup {
    Setup {
        earlier,
        ..Setup::ssh(shell, Place::Tmux)
    }
}

/// One option of the lab's tmux server as tmux reports it, whichever of its
/// three tables holds it; `unknown` if this tmux has no such option.
fn server_option(lab: &Lab, name: &str) -> String {
    ["-gv", "-sv", "-gwv"]
        .iter()
        .find_map(|table| lab.try_tmux(&["show", table, name]))
        .map_or_else(|| "unknown".to_owned(), |value| value.trim().to_owned())
}

/// A new server frees the prefix key from a job in the background: that lands
/// a moment after it starts. Give it that moment before looking at the server
/// or typing at it.
fn wait_for_server_job(lab: &Lab) {
    lab.wait_until(PATIENCE, |lab| server_option(lab, "prefix") == "None");
}

/// Every option of the lab's server that is not what a tab of this build
/// leaves behind, but for those its tmux does not know.
fn server_option_problems(lab: &Lab, unknown: &[&str]) -> Vec<String> {
    const OPTIONS: [(&str, &str); 15] = [
        ("status", "off"),
        ("allow-passthrough", "on"),
        ("set-clipboard", "on"),
        ("escape-time", "0"),
        ("focus-events", "on"),
        ("aggressive-resize", "on"),
        ("default-terminal", "tmux-256color"),
        ("history-limit", "100000"),
        ("extended-keys", "on"),
        ("prefix", "None"),
        ("prefix2", "None"),
        ("monitor-bell", "on"),
        ("visual-bell", "off"),
        ("bell-action", "any"),
        ("silence-action", "none"),
    ];
    wait_for_server_job(lab);
    let overrides = server_option(lab, "terminal-overrides");
    OPTIONS
        .iter()
        .filter(|(name, _)| !unknown.contains(name))
        .map(|(name, value)| (*name, *value, server_option(lab, name)))
        .chain([
            (
                "truecolor overrides",
                "1",
                overrides.matches(":Tc").count().to_string(),
            ),
            (
                "inline overrides",
                "1",
                overrides.matches("indn@").count().to_string(),
            ),
        ])
        .filter(|(_, wanted, found)| found != wanted)
        .map(|(name, wanted, found)| format!("{name} is {found}, not {wanted}"))
        .collect()
}

/// Whichever tab started the server, and whichever build, a tab this build
/// opens leaves the server with one set of options, and takes nothing away
/// from what is running on it: tmux stays out of sight, the marks arrive,
/// the session is stamped, and the sessions that were there are still there.
#[test]
fn a_tab_leaves_every_server_with_the_same_options() {
    let mut problems = Vec::new();
    for shell in Shell::ALL {
        for earlier in SERVERS {
            let Some(mut lab) = Lab::open(persistent_tab(shell, earlier)) else {
                return;
            };
            // The marks come through tmux, and the shell is the one that was
            // there: a session of the last release is attached to, not
            // replaced.
            let turn = lab.run_line("echo \"shell=${LAB_EARLIER_SHELL:-new}\"");
            let (shell_row, marks) = match earlier {
                Some(Earlier::Host) => ("shell=1", "CDAB"),
                Some(Earlier::Project | Earlier::Plain) | None => ("shell=new", "CDGAB"),
            };
            assert_eq!(turn.sequence(), marks, "{shell:?} {earlier:?}");
            assert!(
                lab.screen().iter().any(|row| row == shell_row),
                "{shell:?} {earlier:?}: no row {shell_row} in\n{}",
                lab.screen().join("\n")
            );
            if let Some(earlier) = earlier {
                assert!(
                    lab.try_tmux(&["has-session", "-t", earlier.session()])
                        .is_some(),
                    "{shell:?}: the session of the earlier {earlier:?} is gone"
                );
            }
            let stamp = lab.tmux(&["show-options", "-qv", "-t", "lab", "@tethra_iv"]);
            assert_eq!(
                stamp.trim(),
                TMUX_INTEGRATION_VERSION,
                "{shell:?} {earlier:?}"
            );
            // tmux never took the screen of the tab's terminal.
            assert!(
                find(lab.terminal().heard_since(0), b"\x1b[?1049h").is_none(),
                "{shell:?} {earlier:?}: tmux entered the alternate screen"
            );

            let mut found = server_option_problems(&lab, &[]);
            // What every later tab runs adds nothing to a list any more.
            for line in override_lines() {
                lab.run_line(&line);
            }
            found.extend(server_option_problems(&lab, &[]));
            problems.extend(
                found.iter().map(|problem| {
                    format!("{shell:?}, server before the tab {earlier:?}: {problem}")
                }),
            );
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// What a tab on a host runs to tell a server that is there what its
/// `terminal-overrides` lack.
fn override_lines() -> Vec<String> {
    let script = ssh_persistent_wrapper_script("lab");
    let lines: Vec<String> = script
        .lines()
        .filter(|line| line.contains("show -g terminal-overrides"))
        .map(|line| line.trim().to_owned())
        .collect();
    assert_eq!(lines.len(), 2, "{script}");
    lines
}

/// Every `CSI n S` in `bytes`: the terminal is told to scroll up by n rows.
fn scrolls_at_once(bytes: &[u8]) -> usize {
    bytes
        .windows(2)
        .enumerate()
        .filter(|(_, two)| *two == b"\x1b[")
        .filter(|(at, _)| {
            let rest = &bytes[at + 2..];
            let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
            rest.get(digits) == Some(&b'S')
        })
        .count()
}

/// tmux scrolls with line feeds, also on a server that another build has
/// started: for `CSI n S` the app's terminal deletes the rows at the top, and
/// of a long output nearly nothing is left to scroll back to.
#[test]
fn long_output_is_scrolled_with_line_feeds() {
    for shell in Shell::ALL {
        for earlier in SERVERS {
            let Some(mut lab) = Lab::open(persistent_tab(shell, earlier)) else {
                return;
            };
            let from = lab.terminal().position();
            lab.run_line("i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo \"line $i\"; done");
            let last = |bytes: &[u8]| find(bytes, b"line 3000").is_some();
            assert!(
                lab.terminal().hears(from, PATIENCE, last),
                "{shell:?} {earlier:?}"
            );
            let heard = lab.terminal().heard_since(from);
            assert_eq!(scrolls_at_once(heard), 0, "{shell:?} {earlier:?}");
        }
    }
}

/// A tmux that does not know an option says so, and it says it in the tab:
/// on a page of its own over the shell, which takes every key until the user
/// closes it. `allow-passthrough` came with tmux 3.3, `extended-keys` with 3.2,
/// `monitor-bell` and `silence-action` with 2.6, and distributions with an
/// older one are in use.
#[test]
fn an_older_tmux_opens_the_tab_at_its_prompt() {
    for shell in Shell::ALL {
        for unknown_options in [
            &["allow-passthrough"][..],
            &["allow-passthrough", "extended-keys"][..],
            &[
                "allow-passthrough",
                "extended-keys",
                "monitor-bell",
                "silence-action",
            ][..],
        ] {
            let Some(mut lab) = Lab::open(Setup {
                unknown_options,
                ..Setup::ssh(shell, Place::Tmux)
            }) else {
                return;
            };
            assert_eq!(lab.pane("#{pane_in_mode}"), "0", "{shell:?}");
            assert_eq!(lab.run_line("true").sequence(), "CDGAB", "{shell:?}");
            // Every other setting is there all the same.
            assert_eq!(
                server_option_problems(&lab, unknown_options),
                Vec::<String>::new(),
                "{shell:?} without {unknown_options:?}"
            );
        }
    }
}

/// A host whose shell integration is switched off gets the user's shell as
/// it is, and a tmux that is as well hidden as everywhere else: the tab of
/// release 0.5.1 had a status bar there, kept Ctrl-b for tmux, took the
/// alternate screen and, without a locale, printed `_` for every other
/// character.
#[test]
fn a_tab_without_the_hooks_gets_the_same_tmux() {
    let mut problems = Vec::new();
    for shell in Shell::ALL {
        for earlier in [None, Some(Earlier::Project), Some(Earlier::Plain)] {
            let Some(mut lab) = Lab::open(Setup {
                earlier,
                lang: None,
                ..Setup::ssh_plain(shell)
            }) else {
                return;
            };
            let mut found = server_option_problems(&lab, &[]);

            // Nothing of the app's in the shell: the one mark is the user's
            // own prompt's.
            let turn = lab.run_line("echo \"hooks=${TETHRA_SHELL_INTEGRATION:-none}\"");
            assert_eq!(turn.sequence(), "A", "{shell:?} {earlier:?}");
            let screen = lab.screen();
            if !screen.iter().any(|row| row == "hooks=none") {
                found.push(format!("no row hooks=none in\n{}", screen.join("\n")));
            }
            if !shows_an_accent(&mut lab) {
                found.push("the accented letter did not reach the terminal".to_owned());
            }
            if find(lab.terminal().heard_since(0), b"\x1b[?1049h").is_some() {
                found.push("tmux entered the alternate screen".to_owned());
            }
            if !program_reads(&mut lab, b"\x02c", "^Bc") {
                found.push("Ctrl-b and c did not reach the program".to_owned());
            }
            if let Some(earlier) = earlier {
                assert!(
                    lab.try_tmux(&["has-session", "-t", earlier.session()])
                        .is_some(),
                    "{shell:?}: the session of the earlier {earlier:?} is gone"
                );
            }
            problems.extend(
                found.iter().map(|problem| {
                    format!("{shell:?}, server before the tab {earlier:?}: {problem}")
                }),
            );
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The hidden tmux must take no key from the program in the tab. With tmux's
/// own prefix, Ctrl-b never arrives, and Ctrl-b then c opens a second window
/// that nothing in the app shows or closes.
#[test]
fn ctrl_b_reaches_the_program() {
    let mut problems = Vec::new();
    for shell in Shell::ALL {
        for earlier in SERVERS {
            let Some(mut lab) = Lab::open(persistent_tab(shell, earlier)) else {
                return;
            };
            let windows = |lab: &Lab| lab.tmux(&["list-windows", "-a"]).lines().count();
            let windows_before = windows(&lab);
            wait_for_server_job(&lab);
            if !program_reads(&mut lab, b"\x02c", "^Bc") {
                problems.push(format!(
                    "{shell:?}, server before the tab {earlier:?}: Ctrl-b and c did not reach the program; windows on the server before {windows_before}, after {}",
                    windows(&lab)
                ));
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// A tmux that will not take `None` for a key keeps Ctrl-b as its prefix.
/// What the tab runs there instead must leave a program the one way it had
/// to get that key, pressing it twice, and still let nothing behind the
/// prefix open a window. No such tmux is at hand, so this one is put where
/// that one would be: its prefix back at Ctrl-b, then the commands the tab's
/// line falls back to.
#[test]
fn where_tmux_keeps_its_prefix_ctrl_b_twice_reaches_the_program() {
    let wrapper = ssh_persistent_wrapper_script("lab");
    let line = wrapper
        .lines()
        .map(str::trim)
        .find(|line| line.starts_with("tmux -L tethra set -g prefix None "))
        .expect("the tab frees the prefix before it attaches");
    let steps: Vec<&str> = line.split(" || ").collect();
    assert_eq!(steps.len(), 3, "set, or else, or nothing: {line}");
    let or_else = steps[1]
        .strip_prefix("tmux -L tethra ")
        .and_then(|rest| rest.strip_suffix(" 2>/dev/null"))
        .unwrap_or_else(|| panic!("not a quiet tmux call: {}", steps[1]));
    // The words as `sh` hands them to tmux: nothing in them is quoted.
    assert!(!or_else.contains(['\'', '"', '$']), "{or_else}");
    let or_else: Vec<&str> = or_else
        .split(' ')
        .map(|word| if word == r"\;" { ";" } else { word })
        .collect();

    for shell in Shell::ALL {
        let Some(mut lab) = Lab::open(persistent_tab(shell, None)) else {
            return;
        };
        wait_for_server_job(&lab);
        lab.tmux(&["set", "-g", "prefix", "C-b"]);
        lab.tmux(&or_else);
        let windows = |lab: &Lab| lab.tmux(&["list-windows", "-a"]).lines().count();
        let windows_before = windows(&lab);
        lab.type_keys(b"\x02c");
        assert!(
            !lab.wait_until(Duration::from_secs(1), |lab| windows(lab) != windows_before),
            "{shell:?}: Ctrl-b and c opened a window"
        );
        assert!(
            program_reads(&mut lab, b"\x02\x02x", "^Bx"),
            "{shell:?}: Ctrl-b pressed twice did not reach the program"
        );
    }
}

/// Whether a letter outside ASCII that a program prints arrives in the tab's
/// terminal. The typed line spells it in octal, so its bytes can only come
/// from the output. Only the letter is looked for: tmux passes the marks of
/// the next prompt on at once, and they can land inside the printed word.
fn shows_an_accent(lab: &mut Lab) -> bool {
    let from = lab.terminal().position();
    lab.run_line("printf 'caf\\303\\251-ok\\n'");
    lab.terminal().hears(from, PATIENCE, |bytes| {
        find(bytes, "\u{e9}".as_bytes()).is_some()
    })
}

/// What the line editor makes of an accent that is typed, taken back and
/// typed again, in the bytes of the word. One that goes by bytes takes back
/// half a letter.
fn takes_an_accent_back(lab: &mut Lab) -> bool {
    let from = lab.terminal().position();
    lab.run_line("w=caf\u{e9}\u{7f}\u{e8}; printf %s \"$w\" | od -An -tx1 | tr -d ' \\n'; echo");
    lab.terminal()
        .hears(from, PATIENCE, |bytes| find(bytes, b"636166c3a8").is_some())
}

const BINDS_A_KEY: &str = r#"unset LANG
set -o pipefail
[ -z "$BASH_VERSION" ] || bind '"\e[A": history-search-backward'
"#;

/// An account that names a character set keeps it, and one that does not has
/// the terminal's in its shell.
#[test]
fn a_shell_without_a_locale_gets_the_character_set_of_the_terminal() {
    let mut problems = Vec::new();
    for shell in Shell::ALL {
        // macOS sets a LANG for zsh in the system's own files.
        for (lang, rc, wanted) in [
            (None, "unset LANG\n", "<UTF-8 set>"),
            // The first `bind` starts readline, which looks at the locale then.
            (None, BINDS_A_KEY, "<UTF-8 set>"),
            (Some("en_US.UTF-8"), "", "<UTF-8 unset>"),
            (Some("C"), "", "<US-ASCII unset>"),
        ] {
            let Some(mut lab) = Lab::open(Setup {
                lang,
                rc,
                ..persistent_tab(shell, None)
            }) else {
                return;
            };
            let from = lab.terminal().position();
            lab.run_line(
                "case ${LC_CTYPE-none} in none) h=unset ;; *) h=set ;; esac; \
                 echo \"<$(locale charmap | sed s/ANSI_X3.4-1968/US-ASCII/) $h>\"",
            );
            let says = lab.terminal().hears(from, PATIENCE, |bytes| {
                find(bytes, wanted.as_bytes()).is_some()
            });
            let edits = lang == Some("C") || takes_an_accent_back(&mut lab);
            if !says || !edits {
                problems.push(format!(
                    "{shell:?}, LANG {lang:?}, wanted {wanted}: the terminal received\n{}",
                    show(lab.terminal().heard_since(from))
                ));
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The app's terminal is UTF-8 whatever the host says. A host without a
/// locale made the tmux client treat it as ASCII and print `_` for every
/// other character.
#[test]
fn utf8_without_a_locale() {
    let mut problems = Vec::new();
    for shell in Shell::ALL {
        for earlier in [None, Some(Earlier::Host)] {
            let Some(mut lab) = Lab::open(Setup {
                lang: None,
                ..persistent_tab(shell, earlier)
            }) else {
                return;
            };
            let from = lab.terminal().position();
            if !shows_an_accent(&mut lab) {
                problems.push(format!(
                    "{shell:?}, server before the tab {earlier:?}: the terminal received\n{}",
                    show(lab.terminal().heard_since(from))
                ));
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// Silence is not a request for attention. The app's watch arms
/// `monitor-silence` on the sessions it watches, and the project tabs of the
/// last release armed it on every window with `silence-action any`: each
/// time the clock ran out tmux rang the bell of the idle tab, and the app
/// showed the tab as waiting. Nor does tmux run the hook that leaves a note
/// for the app. The flag the watch reads must still be raised.
#[test]
fn silence_sends_no_bell() {
    const QUIET: Duration = Duration::from_millis(2500);
    let Some(shell) = Shell::ALL
        .into_iter()
        .find(|&shell| Lab::start(shell, Place::Direct).is_some())
    else {
        return;
    };
    for earlier in [None, Some(Earlier::Project)] {
        let Some(mut lab) = Lab::open(persistent_tab(shell, earlier)) else {
            return;
        };
        // A session with no terminal on it, as a tab in the background is.
        let idle = [
            "new-session",
            "-d",
            "-s",
            "background",
            "--",
            "/bin/sh",
            "-c",
        ];
        lab.tmux(&[&idle[..], &["exec sleep 600"]].concat());
        // What the watch does, with one second for its thirty.
        let sessions = lab.tmux(&["list-sessions", "-F", "#{session_name}"]);
        for session in sessions.lines() {
            lab.tmux(&["set-window-option", "-t", session, "monitor-silence", "1"]);
        }
        let from = lab.terminal().position();
        let earlier_from = earlier.map(|_| lab.earlier_tab().position());
        lab.terminal().listen(QUIET);
        assert_eq!(
            bells(lab.terminal().heard_since(from)),
            0,
            "server before the tab {earlier:?}: silence rang the bell of the tab's terminal"
        );
        // Only a server a project tab started has the hook that writes notes.
        let noted = |lab: &Lab| {
            sessions
                .lines()
                .filter(|session| alert_file(lab, session).as_deref() == Some("silence"))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        if let Some(earlier_from) = earlier_from {
            lab.earlier_tab().listen(Duration::ZERO);
            assert_eq!(
                bells(lab.earlier_tab().heard_since(earlier_from)),
                0,
                "silence rang the bell of the project tab's terminal"
            );
            assert_eq!(
                noted(&lab),
                Vec::<String>::new(),
                "tmux ran the silence hook for these sessions"
            );
        }
        let flag = |lab: &Lab| {
            lab.tmux(&[
                "display-message",
                "-p",
                "-t",
                "background",
                "#{window_silence_flag}",
            ])
        };
        assert!(
            lab.wait_until(PATIENCE, |lab| flag(lab).trim() == "1"),
            "server before the tab {earlier:?}: the silence flag of a session in the background was never raised"
        );
        // The clock ran all that time: once silence may ring, it does.
        lab.tmux(&["set", "-g", "silence-action", "any"]);
        assert!(
            lab.terminal()
                .hears(from, PATIENCE, |bytes| bells(bytes) > 0),
            "server before the tab {earlier:?}: no bell even with silence-action any, so the quiet above proves nothing"
        );
        if earlier.is_some() {
            assert!(
                lab.wait_until(PATIENCE, |lab| !noted(lab).is_empty()),
                "no note even with silence-action any, so the missing note above proves nothing"
            );
        }
    }
}
