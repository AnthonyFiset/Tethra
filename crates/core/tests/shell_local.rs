//! The shell integration hooks against real shells, without Docker.
//!
//! Every test starts a real zsh or bash on a real pty through
//! [`support::Lab`], with the hook text this build ships, directly and inside
//! a private tmux server. `cargo test -p core --test shell_local` runs them;
//! a shell that is not installed is skipped, or fails the run when
//! `TETHRA_REQUIRE_SHELLS=1`.
#![cfg(unix)]

mod support;

use std::fs;

use support::{Hooks, Lab, Place, ResetRules, Shell, check_prompt_reset, show};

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
        assert_eq!(turn.sequence(), "CDAB", "{shell:?} {place:?}");
        assert_eq!(turn.exit_status(), Some(0), "{shell:?} {place:?}");

        let turn = lab.run_line("false");
        assert_eq!(turn.sequence(), "CDAB", "{shell:?} {place:?}");
        assert_eq!(turn.exit_status(), Some(1), "{shell:?} {place:?}");
    }
}

/// The byte-class check is the instrument of every test that runs on the pty
/// itself. What it lets through and what it stops, case by case.
#[test]
fn the_prompt_reset_check_allows_mode_resets_only() {
    const RESETS: &str = "\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u";
    const MARKS: &str = "\x1b]133;D;0\x07\x1b]133;A\x07";
    const ENVELOPE: &str = "\x1bPtmux;\x1b\x1b]133;D;0\x07\x1b\x1b]133;A\x07\x1b\\";
    const ZSH_MARK: &str = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m   \r \r";
    let plain = ResetRules::default();
    let after_signal = ResetRules { erase_below: true };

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
