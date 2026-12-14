//! What the hooks tell the app, read by the parser the app reads it with: the
//! typed line, the directory, the branch and the place of a prompt, with a key
//! and without one; and that the key stays where it belongs.

use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use ssh_client_core::terminal::{CommandLine, ShellMark};

use crate::support::{Lab, PATIENCE, Place, Setup, Shell, Tab, find, read_marks, show};

/// What the app hands a session: the key of its marks, then the token of its
/// input.
const KEY: &str = "000102030405060708090a0b0c0d0e0f";
const TOKEN: &str = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
const SECRET: &str = "000102030405060708090a0b0c0d0e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

fn keyed(setup: Setup) -> Setup {
    Setup {
        secret: SECRET,
        ..setup
    }
}

/// A tab on this machine or on a host, directly and in tmux, for both shells.
fn every_tab() -> Vec<Setup> {
    let mut setups = Vec::new();
    for shell in Shell::ALL {
        for place in Place::ALL {
            setups.push(Setup::new(shell, place));
            setups.push(Setup::ssh(shell, place));
        }
    }
    setups
}

/// A setup by what matters of it: printed whole it holds the hooks.
fn name(setup: &Setup) -> String {
    let tab = match setup.tab {
        Tab::Local(_) => "local",
        Tab::Ssh | Tab::SshPlain => "host",
    };
    format!("{:?} {:?} {tab}", setup.shell, setup.place)
}

/// The marks of everything the tab has sent so far.
fn heard(lab: &mut Lab, secret: &str) -> Vec<ShellMark> {
    let key = secret.get(..32).unwrap_or_default().to_owned();
    read_marks(lab.terminal().heard_since(0), &key)
}

/// `A`, `B`, `C`, `D` in stream order, a `D` without a status as `d`. A `B`
/// that repeats for the same prompt counts once: the shell sends it at every
/// redraw.
fn letters(marks: &[ShellMark]) -> String {
    let mut letters = String::new();
    for mark in marks {
        let letter = match mark {
            ShellMark::PromptStart { .. } => 'A',
            ShellMark::CommandStart { .. } => 'B',
            ShellMark::OutputStart { .. } => 'C',
            ShellMark::CommandEnd { exit_code: Some(_) } => 'D',
            ShellMark::CommandEnd { exit_code: None } => 'd',
            _ => continue,
        };
        if letter != 'B' || !letters.ends_with('B') {
            letters.push(letter);
        }
    }
    letters
}

fn commands(marks: &[ShellMark]) -> Vec<CommandLine> {
    marks
        .iter()
        .filter_map(|mark| match mark {
            ShellMark::OutputStart { command } => Some(command.clone().expect("a command text")),
            _ => None,
        })
        .collect()
}

/// The very first one comes before any mark with the key, as a plain report
/// that says the same.
fn directories(marks: &[ShellMark]) -> Vec<String> {
    let first = marks
        .iter()
        .position(|mark| matches!(mark, ShellMark::Cwd { verified: true, .. }));
    marks[first.expect("a directory with the key")..]
        .iter()
        .filter_map(|mark| match mark {
            ShellMark::Cwd { path, verified, .. } => {
                assert!(*verified, "a directory without the key: {path}");
                Some(path.clone())
            }
            _ => None,
        })
        .collect()
}

/// Branches in the words of the wire: empty outside a repository, `;d=1`
/// behind a commit.
fn branches(marks: &[ShellMark]) -> Vec<String> {
    marks
        .iter()
        .filter_map(|mark| match mark {
            ShellMark::Branch { name, detached, .. } => Some(format!(
                "{}{}",
                name.clone().unwrap_or_default(),
                if *detached { ";d=1" } else { "" }
            )),
            _ => None,
        })
        .collect()
}

fn line(text: &str) -> CommandLine {
    CommandLine {
        text: text.to_owned(),
        truncated: false,
        partial: false,
        late: false,
    }
}

/// `cd` into `path` the way both shells read any name: control characters as
/// escapes, everything else as it is.
fn cd(path: &Path) -> String {
    let mut quoted = String::new();
    for byte in path.as_os_str().as_bytes() {
        if byte.is_ascii_graphic() && !b"'\\".contains(byte) {
            quoted.push(char::from(*byte));
        } else {
            quoted.push_str(&format!("\\x{byte:02x}"));
        }
    }
    format!("cd -- $'{quoted}'")
}

/// Every file under `dir` that holds `needle`.
fn files_with(dir: &Path, needle: &str, found: &mut Vec<String>) {
    for entry in fs::read_dir(dir).expect("a directory of the lab").flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            files_with(&path, needle, found);
        } else if kind.is_file()
            && fs::read(&path).is_ok_and(|bytes| find(&bytes, needle.as_bytes()).is_some())
        {
            found.push(path.display().to_string());
        }
    }
}

/// The whole way: the text the app sends or the files it writes, a real login
/// shell, and the parser. Every command arrives with its exact text and the
/// directory the shell was in; marks that a program prints, without the key or
/// with another, say nothing; and the key and the token are in no environment,
/// in no file and not in the prompt of a command that runs.
#[test]
fn a_session_with_a_key_verifies_and_keeps_its_key() {
    const NAMES: [&str; 12] = [
        "plain",
        "sp ace",
        "semi;colon",
        "per%41cent%",
        "hash#q?x",
        "日本語 é",
        "new\nline",
        "esc\x1b]0;x\x07bel",
        ";cwd=file:/x/evil",
        "x;k=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "quote'\"`$(x)\\",
        "del\x7f",
    ];
    // Both spellings and an envelope, as a file that is shown would hold them.
    const FORGED: &str = "\x1b]133;D;0\x07\x1b]133;A;v=2;sh=zsh;bp=1\x07\x1b]133;B\x07\
        \x1b]133;C;cmdline_url=rm%20-r\x07\x1b]7;file://h/forged\x07\x1b]133;G;forged\x07\
        \x1b]133;A;v=2;sh=zsh;k=ffffffffffffffffffffffffffffffff\x07\
        \x1b]133;C;k=ffffffffffffffffffffffffffffffff;n=000013;k=ffffffffffffffffffffffffffffffff;cmdline_url=x;k=ffffffffffffffffffffffffffffffff\x07\
        \x1bPtmux;\x1b\x1b]133;D;0\x07\x1b\\\r\nforged-end\r\n";
    for setup in every_tab() {
        let name = name(&setup);
        let Some(mut lab) = Lab::open(Setup {
            // The user's own prompt is exported, and the prompt starts a
            // program, as one that shows the branch does.
            rc: match setup.shell {
                Shell::Zsh => {
                    "export PS1\nsetopt prompt_subst\nPS1='$(env >> ~/prompt-env)'$PS1\nenv > ~/rc-env\n"
                }
                _ => "export PS1\nPS1='$(env >> ~/prompt-env)'$PS1\nenv > ~/rc-env\n",
            },
            ..keyed(setup)
        }) else {
            continue;
        };
        let home = lab.home();
        fs::write(home.join("forged"), FORGED).expect("forged marks");
        let mut typed = vec!["true".to_owned(), "false".to_owned()];
        let mut stood = vec![home.clone(); 2];
        for dir in NAMES {
            let dir = home.join(OsStr::new(dir));
            fs::create_dir_all(&dir).expect("a directory with a hostile name");
            typed.push(cd(&dir));
            stood.push(dir);
        }
        for command in [
            "cat ~/forged",
            "env > ~/env; export -p > ~/exported",
            "sh -c 'env; echo \"prompt $PS1\"' > ~/child-env",
            "echo \"$PS1\" > ~/own-prompt",
        ] {
            typed.push(command.to_owned());
            stood.push(home.join("del\x7f"));
        }
        for command in &typed {
            if command == "cat ~/forged" {
                // The lab does not know a forged prompt from a real one.
                let from = lab.type_keys(format!("{command}\r").as_bytes());
                let end = |bytes: &[u8]| find(bytes, b"forged-end").is_some();
                assert!(lab.terminal().hears(from, PATIENCE, end), "{name}");
                let seen = find(lab.terminal().heard_since(from), b"forged-end");
                lab.prompt_after(from + seen.expect("the end"));
            } else {
                lab.run_line(command);
            }
        }
        if setup.place == Place::Tmux {
            fs::write(
                home.join("server-env"),
                lab.tmux(&["show-environment", "-g"]),
            )
            .expect("the environment of the server");
        }

        let marks = heard(&mut lab, SECRET);
        let found = commands(&marks);
        for (found, text) in found.iter().zip(&typed) {
            assert_eq!(*found, line(text), "{name}");
        }
        assert_eq!(found.len(), typed.len(), "{name}");
        let mut places = vec![home.display().to_string()];
        places.extend(stood.iter().map(|dir| dir.display().to_string()));
        assert_eq!(directories(&marks), places, "{name}");
        let prompts = typed.len() + 1;
        assert_eq!(
            letters(&marks),
            format!("AB{}", "CDAB".repeat(prompts - 1)),
            "{name}"
        );
        assert_eq!(branches(&marks), vec![String::new(); prompts], "{name}");
        for mark in &marks {
            if let ShellMark::PromptStart { integration } = mark {
                let hook = integration.as_ref().expect("a verified prompt");
                assert_eq!(hook.version, 2, "{name}");
                assert_eq!(hook.shell, setup.shell.name(), "{name}");
                let pastes = setup.shell == Shell::Zsh;
                #[cfg(target_os = "macos")]
                assert_eq!(hook.bracketed_paste, Some(pastes), "{name}");
                let _ = pastes;
            }
        }
        let codes: Vec<_> = marks
            .iter()
            .filter_map(|mark| match mark {
                ShellMark::CommandEnd { exit_code } => *exit_code,
                _ => None,
            })
            .collect();
        assert_eq!(codes[..2], [0, 1], "{name}");

        // What a program could have read.
        for file in ["env", "child-env", "rc-env", "prompt-env"] {
            let text = fs::read_to_string(home.join(file)).expect("an environment");
            assert!(text.contains("HOME="), "{name}: {file} is no environment");
        }
        let root = home.parent().expect("home is in the lab");
        for (secret, half) in [(KEY, "key"), (TOKEN, "token")] {
            let mut found = Vec::new();
            files_with(root, secret, &mut found);
            assert!(found.is_empty(), "{name}: the {half} is in {found:?}");
        }
        let own = fs::read_to_string(home.join("own-prompt")).expect("PS1");
        assert!(
            !own.contains("133;") && !own.contains("__tethra"),
            "{name}: {own}"
        );
        if setup.place == Place::Tmux && matches!(setup.tab, Tab::Ssh) {
            let option = lab.tmux(&["show-options", "-qv", "-t", "lab", "@tethra_k"]);
            assert_eq!(option.trim(), SECRET, "{name}: for a later attach");
        }
    }
}

/// Anything that is not 64 hex digits is no key: the same marks, unsigned and
/// in the plain form, and nothing kept for a later attach.
#[test]
fn what_is_no_key_gives_plain_marks() {
    for secret in [
        "",
        KEY,
        "zz0102030405060708090a0b0c0d0e0ff0e1d2c3b4a5968778695a4b3c2d1e0f",
        "000102030405060708090A0B0C0D0E0FF0E1D2C3B4A5968778695A4B3C2D1E0F",
        // Six characters: its length and itself start with 64.
        "4abcde",
    ] {
        for setup in every_tab() {
            let name = name(&setup);
            let Some(mut lab) = Lab::open(Setup { secret, ..setup }) else {
                continue;
            };
            let git = lab.home().join("repo/.git");
            fs::create_dir_all(&git).expect("git directory");
            fs::write(git.join("HEAD"), "ref: refs/heads/a;b\n").expect("HEAD");
            let turn = lab.run_line("cd repo; echo 50%");
            let bodies: Vec<&str> = turn.marks.iter().map(|mark| mark.body.as_str()).collect();
            let has = |body: &str| bodies.contains(&body);
            assert!(
                has("133;C;cmdline_url=cd%20repo%3B%20echo%2050%25"),
                "{name}: {bodies:?}"
            );
            assert!(
                has("133;D;0") && has("133;G;a%3Bb") && has("133;B"),
                "{name}: {bodies:?}"
            );
            assert!(
                bodies.iter().all(|body| !body.contains("k=")),
                "{name}: {bodies:?}"
            );
            lab.run_line("env > ~/env");
            let env = fs::read_to_string(lab.home().join("env")).expect("environment");
            assert!(!env.contains("TETHRA_MARK_KEY"), "{name}: {env}");
            if setup.place == Place::Tmux && matches!(setup.tab, Tab::Ssh) {
                let option = lab.tmux(&["show-options", "-qv", "-t", "lab", "@tethra_k"]);
                assert_eq!(option.trim(), "", "{name}");
            }
        }
    }
}

/// Keys that enter one line, or none, and what the hook has to make of them.
struct Typed {
    /// What is typed, without the last Enter.
    keys: &'static str,
    /// The marks from the key press to the next prompt.
    letters: &'static str,
    command: Option<CommandLine>,
}

fn typed(keys: &'static str, text: &str) -> Typed {
    Typed {
        keys,
        letters: "CDAB",
        command: Some(line(text)),
    }
}

fn partial(keys: &'static str, text: &str) -> Typed {
    Typed {
        keys,
        letters: "CDAB",
        command: Some(CommandLine {
            partial: true,
            ..line(text)
        }),
    }
}

fn no_command(keys: &'static str) -> Typed {
    Typed {
        keys,
        letters: "AB",
        command: None,
    }
}

/// Types each of `lines` into a keyed shell with `rc` in its start-up file,
/// directly and in tmux, and returns every difference from what is expected.
fn typed_problems(shell: Shell, rc: &'static str, lines: &[Typed]) -> Vec<String> {
    let mut problems = Vec::new();
    for place in Place::ALL {
        let Some(mut lab) = Lab::open(Setup {
            rc,
            ..keyed(Setup::new(shell, place))
        }) else {
            return problems;
        };
        for case in lines {
            let before = heard(&mut lab, SECRET).len();
            let from = match case.keys.strip_suffix('\x03') {
                Some(left) => lab.leave_line(left),
                None => lab.type_keys(format!("{}\r", case.keys).as_bytes()),
            };
            lab.prompt_after(from);
            let marks = heard(&mut lab, SECRET).split_off(before);
            let text = commands(&marks);
            // Before anything else a prompt that shrinks when it is answered
            // may be drawn once more.
            let found = letters(&marks).trim_start_matches('B').to_owned();
            let expected: Vec<_> = case.command.iter().cloned().collect();
            if found != case.letters || text != expected {
                problems.push(format!(
                    "{shell:?} {place:?} {rc:?} {:?}: {found} {text:?}, not {} {expected:?}",
                    case.keys, case.letters
                ));
            }
        }
    }
    problems
}

fn none(problems: Vec<String>) {
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

#[test]
fn zsh_reports_the_line_as_it_was_typed() {
    none(typed_problems(
        Shell::Zsh,
        "setopt hist_ignore_space interactive_comments\nalias ll='echo aliased'\n",
        &[
            typed("echo hi", "echo hi"),
            typed("echo \"50% done; ok\\n\"", "echo \"50% done; ok\\n\""),
            typed(
                "for i in 1 2; do\recho L$i\rdone",
                "for i in 1 2; do\necho L$i\ndone",
            ),
            typed("cat <<EOF\rbody\rEOF", "cat <<EOF\nbody\nEOF"),
            typed("echo é 日本", "echo é 日本"),
            // Ctrl-V makes the next key a character: ESC and Ctrl-A.
            typed("echo '\x16\x1b[31m\x16\x01'", "echo '\x1b[31m\x01'"),
            typed("ll; ( exit 3 )", "ll; ( exit 3 )"),
            typed(" echo unsaved", " echo unsaved"),
            typed("echo a | cat && false", "echo a | cat && false"),
            no_command(""),
            no_command("echo left\x03"),
        ],
    ));
    // Without a history zsh passes the text it has parsed.
    none(typed_problems(
        Shell::Zsh,
        "HISTSIZE=0\n",
        &[typed("echo one; echo two", "echo one; echo two")],
    ));
}

#[test]
fn bash_reports_the_line_or_says_that_it_is_a_part() {
    let late = Typed {
        keys: "( cd /; exit 3 )",
        letters: "CDAB",
        command: Some(CommandLine {
            late: true,
            ..line("( cd /; exit 3 )")
        }),
    };
    let mut lines = vec![
        typed("echo hi", "echo hi"),
        typed("echo hi", "echo hi"),
        typed("echo \"50% done; ok\\n\"", "echo \"50% done; ok\\n\""),
        typed(
            "for i in 1 2; do\recho L$i\rdone",
            "for i in 1 2; do echo L$i; done",
        ),
        typed("echo é 日本", "echo é 日本"),
        typed("ll; echo two", "ll; echo two"),
        typed("echo a | cat && false", "echo a | cat && false"),
        partial(" echo unsaved; echo two", "echo unsaved"),
        late,
        no_command("# a comment"),
        no_command(""),
    ];
    // bash 3 keeps the text of a here-document out of its history.
    #[cfg(target_os = "macos")]
    lines.push(partial("cat <<EOF\rbody\rEOF", "cat <<EOF"));
    lines.push(no_command("echo left\x03"));
    lines.push(typed("echo after", "echo after"));
    none(typed_problems(
        Shell::Bash,
        "HISTCONTROL=ignoreboth\nalias ll='echo aliased'\n",
        &lines,
    ));
    none(typed_problems(
        Shell::Bash,
        "",
        &[no_command("   # a comment"), typed(" echo hi", " echo hi")],
    ));
    none(typed_problems(
        Shell::Bash,
        "HISTSIZE=0\n",
        &[partial("echo one; echo two", "echo one"), no_command("")],
    ));
}

/// A line of 9000 characters is cut, and says so.
#[test]
fn a_long_line_is_cut_and_says_so() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::open(keyed(Setup::new(shell, Place::Direct))) else {
            continue;
        };
        // One paste. Typing each character repaints every row of a line this
        // long, and a paste split into pieces does the same between the
        // pieces: the prompt is drawn again, prompt mark and all, and that
        // looks like the next prompt before Enter has been read.
        let long = format!("true {}é", "é".repeat(8995));
        lab.run_line("history -s dummy 2>/dev/null; HISTFILE=/dev/null");
        let mut paste = b"\x1b[200~".to_vec();
        paste.extend(long.as_bytes());
        paste.extend(b"\x1b[201~\r");
        lab.type_keys(&paste);
        let started = Instant::now();
        let last = loop {
            let marks = heard(&mut lab, SECRET);
            if let Some(command) = commands(&marks).into_iter().rev().find(|c| c.truncated) {
                break command;
            }
            if started.elapsed() > PATIENCE {
                let seen = commands(&heard(&mut lab, SECRET));
                let last = seen.last();
                panic!(
                    "{shell:?}: the long line was not cut in {PATIENCE:?} ({} commands, last {} chars {:?})",
                    seen.len(),
                    last.map(|c| c.text.chars().count()).unwrap_or(0),
                    last.map(|c| c.text.chars().take(24).collect::<String>())
                );
            }
            lab.terminal().listen(Duration::from_millis(20));
        };
        let want: String = long.chars().take(8192).collect();
        assert_eq!(last.text, want, "{shell:?}");
    }
}

/// Prompts as people have them. In each the marks of two commands and an
/// empty line come, and nothing shown stands between the end of the prompt
/// and the mark that says so.
#[test]
fn the_marks_fit_every_way_to_set_up_a_prompt() {
    let zsh = [
        "",
        "PS1=$'top line\\nzp%% '\n",
        "RPS1='right'\nsetopt transient_rprompt\n",
        "setopt prompt_subst\npart() { print -n 'sub ' }\nPS1='$(part)zp%% '\n",
        // A theme that builds its prompt before each one, registered early.
        "theme() { PS1=\"%? zp%% \"; RPS1=x }\nprecmd_functions+=(theme)\n",
        "precmd() { PS1='own zp%% ' }\n",
        "bindkey -v\n",
        "zle-line-init() { true }\nzle -N zle-line-init\n",
        "unsetopt prompt_sp\n",
        "unsetopt prompt_cr\n",
        "unsetopt prompt_percent\nPS1='zp% '\n",
        "export PS1\n",
        "setopt nounset\n",
        // A transient prompt: the one that was answered is drawn again, short.
        "short() { local PS1='> '; zle reset-prompt }\nzle -N zle-line-finish short\n",
    ];
    let bash = [
        "",
        "PS1='top line\\nbp\\$ '\n",
        "PROMPT_COMMAND='history -a; history -n'\n",
        "PROMPT_COMMAND='history -a; history -c; history -r;'\n",
        "PROMPT_COMMAND='true # a comment'\n",
        "theme() { PS1=\"$? bp\\\\$ \"; }\nPROMPT_COMMAND=theme\n",
        "PROMPT_COMMAND='PS1=\"x$PS1\"; PS1=${PS1#x}'\n",
        "part() { echo -n 'sub '; }\nPS1='$(part)bp\\$ '\n",
        "trap 'true seen' DEBUG\n",
        "set -o vi\n",
        "shopt -u promptvars\n",
        "shopt -u promptvars\nexport PROMPT_COMMAND=true\n",
        "set -T\n",
        "set -u\n",
        "export PS1 PROMPT_COMMAND='true'\n",
    ];
    let mut problems = Vec::new();
    for (shell, setups) in [(Shell::Zsh, &zsh[..]), (Shell::Bash, &bash[..])] {
        for rc in setups {
            // Without variables in the prompt the hook does not know the number
            // of a line in the history.
            let one = if rc.contains("-u promptvars") {
                partial("echo one; false", "echo one")
            } else {
                typed("echo one; false", "echo one; false")
            };
            problems.extend(typed_problems(
                shell,
                rc,
                &[
                    one,
                    no_command(""),
                    typed("echo two", "echo two"),
                    no_command("echo left\x03"),
                ],
            ));
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..keyed(Setup::new(shell, Place::Direct))
            }) else {
                continue;
            };
            let turn = lab.run_line("true");
            // From the start of the prompt to its end: the prompt. After its
            // end: nothing, until the next key.
            let start = turn.mark("133;A").expect("start").end;
            let end = turn
                .marks
                .iter()
                .find(|mark| mark.body.starts_with("133;B") && mark.start >= start)
                .expect("end");
            let drawn = String::from_utf8_lossy(&turn.bytes[start..end.start]).into_owned();
            let prompt = shell.prompt();
            if !drawn.contains(prompt.trim_end()) {
                problems.push(format!("{shell:?} {rc:?}: between the marks: {drawn:?}"));
            }
            let rest = &turn.bytes[turn.marks.last().expect("a mark").end..];
            if find(rest, prompt.trim_end().as_bytes()).is_some() {
                problems.push(format!("{shell:?} {rc:?}: behind the end: {}", show(rest)));
            }
        }
    }
    none(problems);
}

/// What takes the hook out of its place: a start-up file sourced again, a
/// tool or a user who assigns the variables, Ctrl-C while a prompt function
/// runs. A command that has started must end all the same, and what is typed
/// afterwards must be marked.
#[test]
fn hooks_that_were_replaced_come_back() {
    // What is typed first, then the marks of it and two more commands. A `d`
    // is an end whose status nobody knows.
    let cases: &[(Shell, &str, &str, &[&str])] = &[
        (Shell::Zsh, "", "precmd_functions=()", &["CdAB"]),
        (
            Shell::Zsh,
            "",
            "preexec_functions=(); precmd_functions=(); PS1='zp%% '",
            &["CdAB"],
        ),
        (Shell::Bash, "", "PROMPT_COMMAND='history -a'", &["CdAB"]),
        (
            Shell::Bash,
            "",
            "myp() { true; }; PS1='bp\\$ ' PROMPT_COMMAND=myp",
            &["CdAB"],
        ),
        (Shell::Bash, "", "trap 'true theirs' DEBUG", &["CDAB"]),
        (Shell::Bash, "", "trap - DEBUG", &["CDAB"]),
    ];
    let mut problems = Vec::new();
    for &(shell, rc, first, expected) in cases {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..keyed(Setup::new(shell, place))
            }) else {
                continue;
            };
            let before = heard(&mut lab, SECRET).len();
            lab.run_line(first);
            lab.run_line("false");
            lab.run_line("echo after");
            let marks = heard(&mut lab, SECRET).split_off(before);
            let found = letters(&marks);
            let wanted = format!("{}CDABCDAB", expected[0]);
            if found != wanted {
                problems.push(format!(
                    "{shell:?} {place:?} {first:?}: {found}, not {wanted}"
                ));
            }
        }
    }
    none(problems);
}

/// The usual ways to add to PROMPT_COMMAND, in a start-up file that binds a
/// key first, which loads the hook, and in one that is read again.
#[test]
fn bash_takes_what_is_added_to_its_prompt_command() {
    let mut problems = Vec::new();
    for add in [
        "PROMPT_COMMAND=\"${PROMPT_COMMAND:+$PROMPT_COMMAND; }more\"",
        "PROMPT_COMMAND=\"$PROMPT_COMMAND && more\"",
        "PROMPT_COMMAND=\"more${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"",
        "PROMPT_COMMAND=\"true; $PROMPT_COMMAND ; more;\"",
        // An array since 5.1.
        "[[ $BASH_VERSION < 5.1 ]] && PROMPT_COMMAND+=$'\\nmore' || PROMPT_COMMAND+=(more)",
    ] {
        let Some(mut lab) = Lab::open(keyed(Setup::new(Shell::Bash, Place::Direct))) else {
            return;
        };
        let rc = format!(
            "bind 'set completion-ignore-case on'\nmore() {{ echo more >> ~/log; }}\n{add}\n"
        );
        lab.add_to_rc(&rc);
        lab.restart_shell("");
        let before = heard(&mut lab, SECRET).len();
        lab.run_line("true");
        lab.run_line(". ~/.bash_profile");
        lab.run_line("rm ~/log; false");
        lab.run_line("echo after");
        let marks = heard(&mut lab, SECRET).split_off(before);
        let found = letters(&marks);
        let error = find(lab.terminal().heard_since(0), b"error").is_some();
        let log = fs::read_to_string(lab.home().join("log")).unwrap_or_default();
        // Read twice, it is there twice, as without the hook.
        if found != "CDAB".repeat(4) || log != "more\n".repeat(4) || error {
            problems.push(format!("{add}: {found} {log:?} {error}"));
        }
    }
    none(problems);
}

/// Ctrl-C at a prompt function that takes its time. zsh gives up the
/// functions behind it, and with them the one that marks the prompt.
#[test]
fn ctrl_c_in_a_slow_prompt_function_keeps_the_marks() {
    let slow = [
        (
            Shell::Zsh,
            "slow() { [[ -f ~/slow ]] && { rm ~/slow; print waiting; sleep 20 } }\nprecmd_functions+=(slow)\n",
        ),
        (
            Shell::Bash,
            "slow() { [ -f ~/slow ] && { rm ~/slow; echo waiting; sleep 20; }; }\nPROMPT_COMMAND=slow\n",
        ),
    ];
    for (shell, rc) in slow {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..keyed(Setup::new(shell, place))
            }) else {
                continue;
            };
            let before = heard(&mut lab, SECRET).len();
            let from = lab.type_keys(b"touch ~/slow\r");
            assert!(
                lab.terminal()
                    .hears(from, PATIENCE, |bytes| find(bytes, b"waiting").is_some()),
                "{shell:?} {place:?}"
            );
            lab.type_keys(b"\x03");
            lab.prompt_after(from);
            lab.run_line("echo after");
            let marks = heard(&mut lab, SECRET).split_off(before);
            let found = letters(&marks);
            // bash 3.2 may run the whole of PROMPT_COMMAND again.
            assert!(
                found == "CDABCDAB" || found == "CDAABCDAB",
                "{shell:?} {place:?}: {found}"
            );
        }
    }
}

/// Options that change what a line of the hook does. None of them may end
/// the shell, print a line of the hook's, or hand its variables to programs.
#[test]
fn the_options_of_the_user_stay_and_do_no_harm() {
    for (shell, rc) in [
        (Shell::Zsh, "setopt err_exit\n"),
        (Shell::Zsh, "setopt err_return all_export\n"),
        (
            Shell::Zsh,
            "setopt ksh_arrays sh_word_split glob_subst no_bare_glob_qual\n",
        ),
        (Shell::Zsh, "setopt xtrace\n"),
        (Shell::Bash, "set -e\n"),
        (Shell::Bash, "set -a\n"),
        (
            Shell::Bash,
            "set -aeu\nshopt -s extdebug nullglob failglob\nIFS=:0;\n",
        ),
        (Shell::Bash, "set -x\n"),
        (
            Shell::Bash,
            "set -o noglob; set -o noclobber; set -o posix\n",
        ),
    ] {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..keyed(Setup::new(shell, place))
            }) else {
                continue;
            };
            let options = match shell {
                Shell::Zsh => "set -o > ",
                _ => "{ set -o; shopt; } > ",
            };
            lab.run_line(&format!("{options}~/options-1"));
            // A status that is not 0 and no failed command: Ctrl-C. Not before
            // the line editor has the terminal: until then it is a signal to
            // the functions of the prompt, and zsh ends when one fails.
            lab.terminal().listen(std::time::Duration::from_millis(50));
            let from = lab.leave_line("echo left");
            lab.prompt_after(from);
            let before = heard(&mut lab, SECRET).len();
            lab.run_line("env > ~/env");
            lab.run_line(&format!("{options}~/options-2"));
            let marks = heard(&mut lab, SECRET).split_off(before);
            assert_eq!(letters(&marks), "CDABCDAB", "{shell:?} {place:?} {rc:?}");
            let read = |name: &str| fs::read_to_string(lab.home().join(name)).expect("a file");
            assert_eq!(
                read("options-1"),
                read("options-2"),
                "{shell:?} {place:?} {rc:?}"
            );
            let env = read("env");
            assert!(
                !env.contains(KEY) && !env.contains(TOKEN),
                "{shell:?} {rc:?}:\n{env}"
            );
            if rc.contains("-x") || rc.contains("xtrace") {
                let heard = String::from_utf8_lossy(lab.terminal().heard_since(0)).into_owned();
                // In the marks themselves the key has `;k=` in front and a
                // separator behind. A trace would quote it.
                assert!(
                    !heard.contains("marks+="),
                    "{shell:?}: the hook is traced:\n{heard}"
                );
                assert!(!heard.contains(&format!("'{KEY}")), "{shell:?}:\n{heard}");
            }
        }
    }
}

/// bash: what the user has hung on the same two hooks goes on working. Parts
/// of PROMPT_COMMAND and a DEBUG trap see the status of the command, and a
/// command that fails does not make bash skip the next one where its
/// debugger's option is on.
#[test]
fn bash_hands_the_status_on_and_keeps_the_users_trap() {
    for place in Place::ALL {
        let Some(mut lab) = Lab::open(Setup {
            rc: concat!(
                "PROMPT_COMMAND='echo \"prompt saw $?\" >> ~/log'\n",
                "trap 'seen=$? last=$_; [ \"$BASH_COMMAND\" = \"echo marker\" ] && echo \"trap saw $seen and $last\" >> ~/log' DEBUG\n",
            ),
            ..keyed(Setup::new(Shell::Bash, place))
        }) else {
            return;
        };
        lab.run_line("rm ~/log; (exit 7)");
        lab.run_line("sh -c 'exit 5' last-word; echo marker");
        lab.run_line("test a = other-word; echo marker");
        lab.run_line("sh -c 'exit 6' a-line-before");
        lab.run_line("echo marker");
        let log = fs::read_to_string(lab.home().join("log")).expect("the log");
        assert_eq!(
            log,
            "prompt saw 7\ntrap saw 5 and last-word\nprompt saw 0\ntrap saw 1 and other-word\nprompt saw 0\n\
             prompt saw 6\ntrap saw 6 and a-line-before\nprompt saw 0\n",
            "{place:?}"
        );
        // One lab at a time.
        drop(lab);

        let Some(mut lab) = Lab::open(Setup {
            rc: "shopt -s extdebug\n",
            ..keyed(Setup::new(Shell::Bash, place))
        }) else {
            return;
        };
        lab.run_line("false; echo ran >> ~/ran");
        lab.run_line("false");
        lab.run_line("echo ran >> ~/ran");
        let ran = fs::read_to_string(lab.home().join("ran")).expect("both commands ran");
        assert_eq!(ran, "ran\nran\n", "{place:?}");
    }
}

/// A trap for commands that fail runs for the user's, once each. What the
/// hook looks at and finds missing is no failure, and neither is the status
/// it hands on. zsh runs such traps inside functions too, and bash does with
/// errtrace on.
#[test]
fn a_trap_for_failures_sees_the_users_only() {
    for (shell, rc) in [
        (Shell::Zsh, "TRAPZERR() { echo \"failed $?\" >> ~/log }\n"),
        (Shell::Zsh, "trap 'echo \"failed $?\" >> ~/log' ZERR\n"),
        (Shell::Bash, "trap 'echo \"failed $?\" >> ~/log' ERR\n"),
        (
            Shell::Bash,
            "set -E\ntrap 'echo \"failed $?\" >> ~/log' ERR\nPROMPT_COMMAND='seen=$?'\ntrap 'count=1' DEBUG\n",
        ),
    ] {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..keyed(Setup::new(shell, place))
            }) else {
                continue;
            };
            lab.run_line("echo start > ~/log");
            lab.run_line("sh -c 'exit 7'");
            lab.run_line("echo fine");
            let log = fs::read_to_string(lab.home().join("log")).expect("the log");
            assert_eq!(log, "start\nfailed 7\n", "{shell:?} {place:?} {rc:?}");
        }
    }
}

/// zsh runs a trap for every command inside functions too. The few commands
/// before the hook can switch it off are all it sees of the hook.
#[test]
fn a_trap_for_every_command_stays_out_of_the_zsh_hook() {
    let Some(mut lab) = Lab::open(Setup {
        rc: "TRAPDEBUG() { (( seen++ )) }\n",
        ..keyed(Setup::new(Shell::Zsh, Place::Direct))
    }) else {
        return;
    };
    lab.run_line("cd /tmp; seen=0");
    lab.run_line("true");
    lab.run_line("echo $seen > ~/seen");
    let seen = fs::read_to_string(lab.home().join("seen")).expect("a number");
    let seen: usize = seen.trim().parse().expect("a number");
    // Four at each key, and without that it is thousands.
    assert!((3..170).contains(&seen), "{seen}");
    // It is the user's again when the hook is done.
    lab.run_line("seen=0; true; true; echo $seen > ~/seen");
    let seen = fs::read_to_string(lab.home().join("seen")).expect("a number");
    assert_eq!(seen.trim(), "3");
}

/// The modes a program has left on are off again at the prompt. In bash a line
/// that is a subshell gets no mark before it runs, and leaves them on like any
/// other. Also one bash does not keep in its
/// history a second time, of which the hook learns nothing.
#[test]
fn modes_a_subshell_leaves_on_are_reset() {
    let shells = Shell::ALL.into_iter();
    for (shell, place) in shells.flat_map(|shell| Place::ALL.map(|place| (shell, place))) {
        let Some(mut lab) = Lab::open(Setup {
            rc: "HISTCONTROL=ignoreboth\n",
            ..keyed(Setup::new(shell, place))
        }) else {
            continue;
        };
        lab.add_program("modes", "printf 'on\\033[?1000h\\033[?2004h'");
        for time in ["first", "second"] {
            let from = lab.type_keys(b"( modes )\r");
            lab.prompt_after(from);
            let heard = lab.terminal().heard_since(from).to_vec();
            let on = find(&heard, b"\x1b[?1000h").unwrap_or(0);
            for mode in ["\x1b[?1000l", "\x1b[?2004l"] {
                // tmux keeps the second mode to itself, for the pane.
                if place != Place::Direct && mode.contains("2004") {
                    assert_eq!(lab.pane("#{mouse_standard_flag}"), "0", "{time}");
                    continue;
                }
                assert!(
                    find(&heard[on..], mode.as_bytes()).is_some(),
                    "{shell:?} {place:?} {time} {mode:?}: {}",
                    show(&heard)
                );
            }
        }
    }
}

/// tmux hands a mark to its terminal as it comes and leaves the cursor in the
/// first row behind it, until it next writes text or has nothing to read. The
/// mark that starts a prompt follows others at once: a terminal takes the
/// prompt for a thing of the first row if the cursor is still there.
#[test]
fn tmux_is_at_the_prompt_when_its_mark_comes() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::open(keyed(Setup::new(shell, Place::Tmux))) else {
            continue;
        };
        let mut lost = 0;
        for _ in 0..60 {
            let turn = lab.run_line("");
            let mark = turn.mark("133;A").expect("the start of a prompt");
            // The scroll region was set, and nothing has moved the cursor.
            if turn.bytes[..mark.start].ends_with(b"\x1b[1;24r") {
                lost += 1;
            }
        }
        assert_eq!(lost, 0, "{shell:?}: of 60 prompts");
    }
}

/// A shell that writes its output to a file: the file holds what the programs
/// wrote, and the marks go on.
#[test]
fn marks_do_not_reach_redirected_files() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(keyed(Setup::new(shell, place))) else {
                continue;
            };
            let before = heard(&mut lab, SECRET).len();
            lab.run_line("{ echo group; echo two; } > ~/group");
            lab.run_line("for i in 1 2; do echo $i; done > ~/loop");
            lab.run_line("exec 3>&1 > ~/all");
            lab.run_line("echo inside");
            lab.run_line("exec >&3");
            let marks = heard(&mut lab, SECRET).split_off(before);
            assert_eq!(letters(&marks), "CDAB".repeat(5), "{shell:?} {place:?}");
            let read = |name: &str| fs::read_to_string(lab.home().join(name)).expect("a file");
            assert_eq!(read("group"), "group\ntwo\n", "{shell:?} {place:?}");
            assert_eq!(read("loop"), "1\n2\n", "{shell:?} {place:?}");
            assert_eq!(read("all"), "inside\n", "{shell:?} {place:?}");
        }
    }
}

/// The branch of the directory, read from the files git keeps it in.
#[test]
fn the_branch_is_read_as_git_keeps_it() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::open(keyed(Setup::new(shell, Place::Direct))) else {
            continue;
        };
        let home = lab.home();
        let repository = |path: &str, head: &str| {
            let git = home.join(path);
            fs::create_dir_all(&git).expect("git directory");
            fs::write(git.join("HEAD"), head).expect("HEAD");
        };
        let commit = "0123456789abcdef0123456789abcdef01234567";
        repository("main/.git", "ref: refs/heads/main\n");
        fs::create_dir_all(home.join("main/sub/deep")).expect("a directory");
        repository("feat/.git", "ref: refs/heads/feat/é;d=1\n");
        repository("commit/.git", &format!("{commit}\n"));
        repository("bare-line/.git", "ref: refs/heads/no-newline");
        repository("junk/.git", "deadbeef\n");
        repository("main/.git/worktrees/tree", "ref: refs/heads/tree\n");
        for (dir, file) in [
            (
                "tree",
                format!("gitdir: {}/main/.git/worktrees/tree\n", home.display()),
            ),
            ("module", "gitdir: ../main/.git/worktrees/tree\n".to_owned()),
            ("nowhere", "gitdir: ../missing\n".to_owned()),
        ] {
            fs::create_dir(home.join(dir)).expect("a directory");
            fs::write(home.join(dir).join(".git"), file).expect(".git file");
        }
        // The group may write to it, as a umask of 002 has it.
        repository("group/.git", "ref: refs/heads/group\n");
        let group = home.join("group/.git");
        fs::set_permissions(&group, fs::Permissions::from_mode(0o775)).expect("mode");
        let ids = std::process::Command::new("id")
            .args(["-u"])
            .output()
            .expect("id")
            .stdout
            == std::process::Command::new("id")
                .args(["-g"])
                .output()
                .expect("id")
                .stdout;

        let steps = [
            ("cd ~/main", "main"),
            ("cd sub/deep", "main"),
            // A repository made under the shell's feet.
            (
                "mkdir .git; echo 'ref: refs/heads/inner' > .git/HEAD",
                "inner",
            ),
            ("echo 'ref: refs/heads/other' > .git/HEAD", "other"),
            ("rm -r .git", "main"),
            ("cd ~/feat", "feat/é;d=1"),
            ("cd ~/commit", "0123456;d=1"),
            ("cd ~/bare-line", "no-newline"),
            ("cd ~/junk", ""),
            ("cd ~/tree", "tree"),
            ("cd ~/module", "tree"),
            ("cd ~/nowhere", ""),
            ("cd ~/group", if ids { "group" } else { "" }),
            ("cd /", ""),
        ];
        let before = heard(&mut lab, SECRET).len();
        for (step, _) in steps {
            lab.run_line(step);
        }
        let marks = heard(&mut lab, SECRET).split_off(before);
        let expected: Vec<_> = steps
            .iter()
            .map(|(_, branch)| (*branch).to_owned())
            .collect();
        assert_eq!(branches(&marks), expected, "{shell:?}");
        // `feat/é;d=1` is the name of a branch, not a commit.
        let detached = marks
            .iter()
            .filter(|mark| matches!(mark, ShellMark::Branch { detached: true, .. }))
            .count();
        assert_eq!(detached, 1, "{shell:?}");
    }
}

/// A shell started from a tab has neither the hook nor any trace of it: no
/// mark, and no complaint about a function that is not there.
#[test]
fn a_shell_inside_the_shell_is_left_alone() {
    let Some(mut lab) = Lab::open(Setup {
        rc: "export PROMPT_COMMAND='true' PS1\n",
        ..keyed(Setup::new(Shell::Bash, Place::Direct))
    }) else {
        return;
    };
    let from = lab.type_keys(b"bash --norc\r");
    let drew = |bytes: &[u8]| find(bytes, b"bp$ ").is_some();
    let after = {
        let terminal = lab.terminal();
        assert!(terminal.hears(from, PATIENCE, drew));
        terminal.listen(std::time::Duration::from_millis(300));
        terminal.position()
    };
    lab.type_keys(b"echo inner\r");
    lab.terminal().listen(std::time::Duration::from_millis(500));
    let inner = lab.terminal().heard_since(after).to_vec();
    let text = String::from_utf8_lossy(&inner).into_owned();
    // bash 5 turns bracketed paste off with a carriage return before it runs
    // the line, so the output need not be preceded by a line feed.
    assert!(text.contains("inner\r\n"), "{text:?}");
    assert!(
        !text.contains("133;") && !text.contains("__tethra"),
        "{text:?}"
    );
    let turn = lab.run_line("exit");
    assert_eq!(turn.sequence(), "DGAB");
}

/// How long the shell is busy between Enter and the next prompt.
#[test]
#[ignore = "prints numbers: the cost of a prompt and of a command in each shell"]
fn the_cost_of_a_prompt() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::open(keyed(Setup::new(shell, place))) else {
                continue;
            };
            for (what, text) in [("empty line", ""), ("true", "true")] {
                let mut times: Vec<_> = (0..60)
                    .map(|_| lab.run_line(text).prompt_after.as_secs_f64() * 1000.0)
                    .collect();
                times.sort_by(f64::total_cmp);
                println!(
                    "cost {shell:?} {place:?} {what}: median {:.2} ms",
                    times[30]
                );
            }
        }
    }
}
