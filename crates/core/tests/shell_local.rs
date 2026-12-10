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
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::time::Duration;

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

// ---------------------------------------------------------------------------
// Hostile .git/HEAD
// ---------------------------------------------------------------------------
//
// A hook that reads `.git/HEAD` itself, instead of asking git, reads whatever
// sits at that path in any directory the user enters: something another
// user planted in a shared directory, or something an archive unpacked. The
// read must be bounded and must refuse anything that is not an ordinary file
// in a directory only the user can change. These tests describe that reader;
// they are ignored until the hooks have one.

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
#[ignore = "waits for the hooks that read .git/HEAD themselves (bounded read, regular files only, git directory writable by the user alone)"]
fn head_that_is_a_fifo_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::Fifo);
}

#[test]
#[ignore = "waits for the hooks that read .git/HEAD themselves (bounded read, regular files only, git directory writable by the user alone)"]
fn head_that_links_to_a_device_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::DeviceLink);
}

#[test]
#[ignore = "waits for the hooks that read .git/HEAD themselves (bounded read, regular files only, git directory writable by the user alone)"]
fn head_with_a_64_mib_line_cannot_stall_the_prompt() {
    hostile_head_cannot_stall_the_prompt(HostileHead::HugeLine);
}

#[test]
#[ignore = "waits for the hooks that read .git/HEAD themselves (bounded read, regular files only, git directory writable by the user alone)"]
fn head_in_a_git_directory_others_can_write_is_not_read() {
    hostile_head_cannot_stall_the_prompt(HostileHead::OpenDirectory);
}
