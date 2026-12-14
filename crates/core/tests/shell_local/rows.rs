//! The empty row that the hooks leave between a command and the next prompt.

use std::time::{Duration, Instant};

use super::support::{Lab, Place, Setup, Shell, show};

/// A tab of each kind in tmux, where the screen can be read.
fn tabs(shell: Shell) -> [Setup; 2] {
    [
        Setup::new(shell, Place::Tmux),
        Setup::ssh(shell, Place::Tmux),
    ]
}

/// How many rows are empty between the output of a command and the prompt
/// behind it, in a shell that has had a prompt before.
fn empty_rows(lab: &mut Lab) -> usize {
    lab.run_line("echo LAST-ROW");
    let screen = lab.screen();
    let last = screen
        .iter()
        .rposition(|row| row == "LAST-ROW")
        .expect("the output");
    let behind = &screen[last + 1..];
    let empty = behind.iter().position(|row| !row.is_empty());
    empty.expect("a prompt")
}

/// From the second prompt of a shell on, and one row each time. The screen of
/// a whole session, row by row.
#[test]
fn one_empty_row_stands_between_two_commands() {
    for shell in Shell::ALL {
        for setup in tabs(shell) {
            let Some(mut lab) = Lab::open(setup) else {
                continue;
            };
            let what = format!("{shell:?} {:?}", setup.tab);
            lab.run_line("echo one; echo two");
            lab.run_line("true");
            // Output that does not end its line: zsh marks that and goes on a
            // new row by itself. bash does not, so there the line end gives
            // the prompt a row of its own, and none is empty.
            lab.run_line("printf open");
            lab.run_line("");
            let prompt = shell.prompt();
            let last = prompt.trim_end();
            let mut expected = vec![
                format!("{prompt}echo one; echo two"),
                "one".to_owned(),
                "two".to_owned(),
                String::new(),
                format!("{prompt}true"),
                String::new(),
                format!("{prompt}printf open"),
            ];
            match shell {
                Shell::Zsh => expected.extend(["open%".to_owned(), String::new()]),
                _ => expected.push("open".to_owned()),
            }
            expected.extend([last.to_owned(), String::new(), last.to_owned()]);
            assert_eq!(lab.screen(), expected, "{what}");
        }
    }
}

/// Empty means no blanks either: a row of those turns into several when the
/// window becomes narrower.
#[test]
fn the_row_holds_nothing() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Tmux) else {
            continue;
        };
        lab.run_line("echo LAST-ROW");
        lab.run_line("true");
        let pane = lab.tmux(&[
            "capture-pane",
            "-p",
            "-N",
            "-t",
            super::support::TMUX_SESSION,
        ]);
        let row = pane
            .lines()
            .skip_while(|row| row.trim_end() != "LAST-ROW")
            .nth(1);
        assert_eq!(row, Some(""), "{shell:?}");
    }
}

/// It belongs to no command: it comes after the mark that ends one and before
/// the mark of the next prompt. In tmux it is outside the envelope, or tmux
/// would not know of it.
#[test]
fn the_empty_row_is_between_the_marks() {
    for shell in Shell::ALL {
        for place in Place::ALL {
            let Some(mut lab) = Lab::start(shell, place) else {
                continue;
            };
            let first = lab.restart_shell("");
            let turn = lab.run_line("echo out");
            let after = |bytes: &[u8]| {
                let written = show(bytes);
                let end = written.rfind("133;G;").expect("the branch");
                let prompt = written.rfind("133;A;").expect("the prompt");
                written[end..prompt].to_owned()
            };
            let row = after(&turn.bytes);
            // Where tmux draws them itself, it says it in its own way.
            if place == Place::Direct {
                assert_eq!(row.matches("\\r\\n").count(), 1, "{shell:?}: {row}");
                // Nothing above a shell's first prompt.
                let row = after(&first.bytes);
                assert!(!row.contains("\\n"), "{shell:?}: {row}");
            }
        }
    }
}

#[test]
fn no_row_where_the_user_wants_none() {
    for shell in Shell::ALL {
        for setup in tabs(shell) {
            let Some(mut lab) = Lab::open(Setup {
                row: false,
                ..setup
            }) else {
                continue;
            };
            lab.run_line("true");
            assert_eq!(empty_rows(&mut lab), 0, "{shell:?} {:?}", setup.tab);
        }
    }
}

/// A prompt that brings an empty row gets no second one, however it does it.
#[test]
fn a_prompt_with_a_row_of_its_own_gets_no_other() {
    const STARSHIP: &str = "setopt prompt_subst
starship() { [[ -f $STARSHIP_CONFIG && $(<$STARSHIP_CONFIG) == *false* ]] || print; print -n 'zp%% ' }
PROMPT='$('starship' prompt --status=\"$?\")'
";
    const NO_ROW: &str = "print 'add_newline = false' > ~/starship.toml
STARSHIP_CONFIG=~/starship.toml
setopt prompt_subst
starship() { print -n 'zp%% ' }
PROMPT='$('starship' prompt --status=\"$?\")'
";
    let zsh = [
        "PS1=$'\\nzp%% '\n",
        "PS1=$'%{\\e]0;title\\a%}%B%F{blue}\\n%f%bzp%% '\n",
        "setopt prompt_subst; NL=$'\\n'; PS1='${NL}zp%% '\n",
        "precmd() { print \"\" }\n",
        "above() { if [[ -n $1 ]]; then :; else echo; fi }; precmd_functions+=(above)\n",
        "above() { [[ -n $HOME ]] && printf '\\n' }; precmd_functions+=(above)\n",
        STARSHIP,
        NO_ROW,
        "setopt prompt_subst\nspaceship_prompt() { print; print -n 'zp%% ' }\nPROMPT='$(spaceship_prompt)'\n",
        "prompt_pure_render() { print }\nprompt_pure_precmd() { prompt_pure_render }\nprecmd_functions+=(prompt_pure_precmd)\n",
        "setopt prompt_subst; NL=$'\\n'; POWERLEVEL9K_PROMPT_ADD_NEWLINE=true\n_p9k_precmd() { PS1='%{%f%}${:-$NL}zp%% ' }\nprecmd_functions+=(_p9k_precmd)\n",
        // Not what it looks like: these bring none.
        "precmd() { print -n ''; echo text >/dev/null }\n",
        "setopt prompt_subst; PS1='$(:)zp%% '\n",
    ];
    let bash = [
        "PS1='\\nbp\\$ '\n",
        "PS1='\\[\\e]0;title\\a\\]\\[\\e[1m\\]\\n\\[\\e[0m\\]bp\\$ '\n",
        "PS1=$'\\nbp\\\\$ '\n",
        "PROMPT_COMMAND='echo'\n",
        "PROMPT_COMMAND='history -a; echo \"\"'\n",
        "PROMPT_COMMAND='[ -n \"$HOME\" ] && printf \"\\n\"'\n",
        "above() { local x; echo; }; PROMPT_COMMAND=above\n",
        "PROMPT_COMMAND='PS1=\"\\nbp\\\\$ \"'\n",
        "PROMPT_COMMAND='echo text >/dev/null'\n",
        "PROMPT_COMMAND='printf \"\"; echo -n'\n",
    ];
    for (shell, prompts) in [(Shell::Zsh, &zsh[..]), (Shell::Bash, &bash[..])] {
        for &rc in prompts {
            println!("{rc}");
            let Some(mut lab) = Lab::open(Setup {
                rc,
                ..Setup::new(shell, Place::Tmux)
            }) else {
                continue;
            };
            lab.run_line("true");
            let rows = empty_rows(&mut lab);
            assert_eq!(rows, 1, "{shell:?}: {rc}\n{}", lab.screen().join("\n"));
        }
    }
}

/// The functions that make a prompt can be long: the one of git has twelve
/// thousand characters. To read them must not keep the user waiting.
#[test]
fn a_long_prompt_function_costs_no_time() {
    let mut rc = String::from("above() {\n local x\n");
    for number in 0..120 {
        rc.push_str(&format!(
            " if [ \"$x\" = \"value {number}\" ]; then x=\"${{x//a/b}}\"; local y{number}=$(true); fi\n"
        ));
    }
    rc.push_str(" echo\n}\n");
    for (shell, name) in [
        (Shell::Zsh, "precmd_functions+=(above)\n"),
        (Shell::Bash, "PROMPT_COMMAND=above\n"),
    ] {
        let Some(mut lab) = Lab::open(Setup {
            rc: Box::leak(format!("{rc}{name}").into_boxed_str()),
            ..Setup::new(shell, Place::Tmux)
        }) else {
            continue;
        };
        let start = Instant::now();
        lab.run_line("true");
        assert!(start.elapsed() < Duration::from_secs(5), "{shell:?}");
        assert_eq!(empty_rows(&mut lab), 1, "{shell:?}");
    }
}

/// A prompt that the line editor draws again stays where it is, also where a
/// widget runs the functions that come before a prompt.
#[test]
fn a_prompt_that_is_drawn_again_gets_no_row() {
    let rc = "autoload -Uz compinit; compinit -u -D
bindkey -e
again() { zle reset-prompt }; zle -N again; bindkey '^Xr' again
moved() { local f; for f in $precmd_functions; do $f; done; zle reset-prompt }
zle -N moved; bindkey '^Xm' moved
";
    let Some(mut lab) = Lab::open(Setup {
        rc,
        ..Setup::new(Shell::Zsh, Place::Tmux)
    }) else {
        return;
    };
    lab.run_line("mkdir one two");
    let before = lab.screen();
    // The list of both names appears under the prompt and goes again.
    for keys in [&b"\x18r"[..], b"\x18m", b"\x18r", b"rmdir \t", b"\x15"] {
        lab.type_keys(keys);
        lab.terminal().listen(Duration::from_millis(300));
    }
    assert_eq!(lab.screen(), before);
    // Ctrl-L: the prompt is on the first row.
    lab.type_keys(b"\x0c");
    lab.terminal().listen(Duration::from_millis(300));
    assert_eq!(lab.pane("#{cursor_y}").trim(), "0");
    // `clear` is a command, and the row behind it is the first one.
    lab.run_line("clear");
    assert_eq!(lab.pane("#{cursor_y}").trim(), "1");
}

/// A shell started in the shell has no hook and leaves no row, and the one
/// around it goes on as before.
#[test]
fn a_shell_inside_the_shell_leaves_no_row() {
    for shell in Shell::ALL {
        let Some(mut lab) = Lab::start(shell, Place::Tmux) else {
            continue;
        };
        let inner = match shell {
            Shell::Zsh => "PS1='in: ' zsh -f",
            _ => "PS1='in: ' bash --norc --noprofile",
        };
        for line in [inner, "echo 1", "echo 2"] {
            lab.type_keys(format!("{line}\r").as_bytes());
            lab.terminal().listen(Duration::from_millis(500));
        }
        lab.run_line("exit");
        let screen = lab.screen();
        let shown = screen.join("\n");
        assert!(
            shown.contains("in: echo 1\n1\nin: echo 2\n2\nin: exit\n"),
            "{shell:?}:\n{shown}"
        );
        assert_eq!(empty_rows(&mut lab), 1, "{shell:?}");
    }
}
