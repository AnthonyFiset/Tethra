//! What the line editor says of its line and of the Escape key, and what it
//! does to the line when the app asks it to.

use std::time::Duration;

use super::completion::{KEY, SECRET, TOKEN, decoded, op, reports};
use super::support::{Lab, PATIENCE, Place, Setup, Shell, find, show};

const NUMBER: usize = 271_828;

/// A line as it was told: the cursor, whether letters are commands, the text,
/// what is suggested behind it, and the number of the last request.
type Line = (usize, bool, String, String, usize);

fn open(shell: Shell, place: Place, rc: &'static str) -> Option<Lab> {
    let setup = Setup {
        secret: SECRET,
        rc,
        ..Setup::new(shell, place)
    };
    Lab::open(setup)
}

fn line(report: &str) -> Option<Line> {
    let fields: Vec<&str> = report.strip_prefix("L;")?.split(';').collect();
    let [cursor, vi, text, behind, number] = fields[..] else {
        return None;
    };
    let cursor = cursor.parse().expect("a number");
    let number = number.parse().expect("a number");
    Some((cursor, vi == "1", decoded(text), decoded(behind), number))
}

/// Types `keys` and returns the last line that is told of, once it is `text`.
fn tells(lab: &mut Lab, keys: &[u8], cursor: usize, text: &str) -> Line {
    let from = lab.type_keys(keys);
    let encoded = text
        .replace('\\', "\\\\")
        .replace(';', "\\x3b")
        .replace('\n', "\\x0a")
        .replace('\t', "\\x09");
    let terminal = lab.terminal();
    let wanted = [0, 1].map(|vi| format!("]7701;L;{cursor};{vi};{encoded};"));
    let there = |heard: &[u8]| {
        wanted.iter().any(|one| {
            find(heard, one.as_bytes()).is_some_and(|at| find(&heard[at..], b"\x07").is_some())
        })
    };
    assert!(
        terminal.hears(from, PATIENCE, there),
        "{text:?} is not told: {}",
        show(terminal.heard_since(from))
    );
    let all = reports(lab, from);
    all.iter().rev().find_map(|one| line(one)).expect("a line")
}

/// The fields for the Escape key in what the last prompt said.
fn escape(lab: &mut Lab) -> String {
    let said = reports(lab, 0);
    let last = said.iter().rev().find(|one| one.starts_with("I;"));
    let last = last.expect("a prompt that says what it can do");
    let at = last.find("esc=").expect("a word about the key");
    last[at..].to_owned()
}

fn edit(start: usize, end: usize, length: usize) -> Vec<u8> {
    op(&format!("{TOKEN};e;{start};{end};{length};{NUMBER}"))
}

#[test]
fn a_line_of_several_lines_is_told() {
    for place in Place::ALL {
        let Some(mut lab) = open(Shell::Zsh, place, "") else {
            continue;
        };
        let from = lab.type_keys(b"echo a");
        lab.terminal().listen(Duration::from_millis(300));
        assert!(reports(&mut lab, from).is_empty(), "a single one is not");
        tells(&mut lab, b"\x16\n", 7, "echo a\n");
        tells(&mut lab, "b;\\漢👍\t".as_bytes(), 12, "echo a\nb;\\漢👍");
        // A tab comes into it with a paste.
        let pasted = tells(
            &mut lab,
            b"\x1b[200~\tx\x1b[201~",
            14,
            "echo a\nb;\\漢👍\tx",
        );
        assert_eq!((pasted.1, pasted.3.as_str()), (false, ""));
        tells(&mut lab, b"\x1b[A", 6, "echo a\nb;\\漢👍\tx");
        // It comes to be a single one, and that is the last there is to say.
        tells(&mut lab, b"\x15", 0, "b;\\漢👍\tx");
        tells(&mut lab, b"\x0b", 0, "");
        let from = lab.type_keys(b"true");
        lab.terminal().listen(Duration::from_millis(300));
        assert!(reports(&mut lab, from).is_empty());
    }
}

/// tmux gives a thumb with a skin tone, a flag and a family two cells, and zsh
/// counts their characters. From the terminal it cannot be told what is left
/// of one.
#[test]
fn a_line_with_a_sign_of_several_characters_is_told() {
    for place in Place::ALL {
        let Some(mut lab) = open(Shell::Zsh, place, "") else {
            continue;
        };
        let from = lab.type_keys("echo ab\u{e9}\u{6f22}\u{1f44d}".as_bytes());
        lab.terminal().listen(Duration::from_millis(300));
        assert!(reports(&mut lab, from).is_empty(), "one character each");
        lab.type_keys(b"\x15");
        for (sign, left) in [
            ("\u{1f44d}\u{1f3fd}", "\u{1f44d}"),
            ("\u{1f1e8}\u{1f1e6}", "\u{1f1e8}"),
            ("\u{1f469}\u{200d}\u{1f467}", "\u{1f469}\u{200d}"),
        ] {
            let length = 7 + sign.chars().count();
            tells(
                &mut lab,
                format!("echo ab{sign}").as_bytes(),
                length,
                &format!("echo ab{sign}"),
            );
            tells(&mut lab, b"\x7f", length - 1, &format!("echo ab{left}"));
            // It is deleted as a whole when the app asks for that.
            tells(&mut lab, &edit(7, length - 1, length - 1), 7, "echo ab");
            let from = lab.type_keys(b"c");
            lab.terminal().listen(Duration::from_millis(300));
            assert!(
                reports(&mut lab, from).is_empty(),
                "{place:?}: told after {sign}"
            );
            lab.type_keys(b"\x15");
        }
    }
}

/// What zsh and bash draw behind such a sign comes to stand in the wrong place
/// in tmux. The row says what the line is all the same: zsh draws it anew by
/// itself, bash when it is asked to.
#[test]
fn a_row_with_a_sign_of_several_characters_says_what_the_line_is() {
    let row = |lab: &mut Lab, keys: &[u8], text: &str| {
        lab.type_keys(keys);
        let shown = |lab: &Lab| {
            let rows = lab.screen();
            let found = rows.iter().any(|row| {
                let row = row.trim_end();
                row.ends_with(text) && row.len() > text.len()
            });
            found.then_some(()).ok_or(rows)
        };
        let there = lab.wait_until(PATIENCE, |lab| shown(lab).is_ok());
        assert!(there, "{text:?} is not shown: {:?}", shown(lab).err());
    };
    for sign in ["\u{1f44d}\u{1f3fd}", "\u{1f1e8}\u{1f1e6}"] {
        if let Some(mut lab) = open(Shell::Zsh, Place::Tmux, "") {
            lab.type_keys(format!("echo ab{sign} cd").as_bytes());
            row(&mut lab, &edit(7, 9, 12), "echo ab cd");
            lab.type_keys(format!("\x15echo ab{sign} cd").as_bytes());
            // In front of it, and then the command runs.
            row(
                &mut lab,
                b"\x1b[D\x1b[D\x1b[D\x1b[D\x1b[Dx\r",
                &format!("echo abx{sign} cd"),
            );
        }
        if let Some(mut lab) = open(Shell::Bash, Place::Tmux, "") {
            lab.type_keys(format!("echo ab{sign} cd").as_bytes());
            let keys = b"\x1b[D\x1b[D\x1b[D\x7f\x7f\x1b[7704~";
            row(&mut lab, keys, "echo ab cd");
        }
    }
}

#[test]
fn a_part_of_a_told_line_is_deleted_on_demand() {
    for place in Place::ALL {
        let Some(mut lab) = open(Shell::Zsh, place, "") else {
            continue;
        };
        tells(&mut lab, "a漢c\x16\ndef".as_bytes(), 7, "a漢c\ndef");
        assert_eq!(tells(&mut lab, &edit(1, 5, 7), 1, "aef").4, NUMBER);
        // It is answered for a single line too.
        tells(&mut lab, &edit(3, 3, 3), 3, "aef");
        tells(&mut lab, b"\x16\nx", 5, "aef\nx");
        // The cursor alone, and what does not fit the line or is no number.
        tells(&mut lab, &edit(0, 0, 5), 0, "aef\nx");
        for wrong in [
            "e;0;1;4;1",
            "e;3;2;5;1",
            "e;0;6;5;1",
            "e;0;1;5",
            "e;0;1;5;1;1",
            "e;;1;5;1",
            "e;x;1;5;1",
            "e;BUFFER;1;5;1",
            "e;0;1;0x5;1",
            "e;-1;1;5;1",
            "e;0;1;5;x",
        ] {
            tells(&mut lab, &op(&format!("{TOKEN};{wrong}")), 0, "aef\nx");
        }
        // Who does not have the token is not heard.
        let from = lab.type_keys(&op(&format!("{KEY};e;0;1;5;1")));
        lab.terminal().listen(Duration::from_millis(300));
        assert!(
            reports(&mut lab, from)
                .iter()
                .all(|one| !one.contains("L;0;0;ef"))
        );
        tells(&mut lab, b"\x1b[C", 1, "aef\nx");
        let one_back = tells(&mut lab, b"\x1b[D", 0, "aef\nx");
        assert!(!one_back.1);
    }
}

/// What an app could not show as it is, is not sent.
#[test]
fn a_line_that_is_too_long_or_has_control_characters_is_only_mentioned() {
    // Just past the length the hook still sends whole, then a short line
    // with a character it cannot show. A fresh shell each time: interrupting
    // a line of that length does not return to a prompt within any pause
    // the next paste could rely on.
    for text in [format!("{}\n", "x".repeat(16_385)), "a\n\u{7}".to_owned()] {
        let Some(mut lab) = open(Shell::Zsh, Place::Direct, "") else {
            return;
        };
        let from = paste_for_mention(&mut lab, &text);
        assert!(
            reports(&mut lab, from).iter().all(|one| one == "L;-"),
            "a line that cannot be shown was sent: {:?}",
            reports(&mut lab, from)
        );
    }
}

/// `7701;L;-`, the mark for a line that is too long or cannot be shown.
const ONLY_MENTIONED: &[u8] = b"]7701;L;-;k=";

/// Paste `text` and wait until the shell says it is only mentioned.
///
/// The paste is written in small pieces and the output is taken between
/// them, so a full terminal cannot stop the shell from reading the rest.
/// The wait after that is for the mark itself. It is two minutes, and it
/// starts when the paste has been written: a 17_000 character line was
/// still being drawn when 30 s, and then 90 s, had gone.
fn paste_for_mention(lab: &mut Lab, text: &str) -> usize {
    let mut paste = b"\x1b[200~".to_vec();
    paste.extend(text.as_bytes());
    paste.extend(b"\x1b[201~");
    let from = lab.terminal().position();
    for piece in paste.chunks(256) {
        lab.type_keys(piece);
        lab.terminal().listen(Duration::ZERO);
        if find(lab.terminal().heard_since(from), ONLY_MENTIONED).is_some() {
            return from;
        }
    }
    let mentioned = lab
        .terminal()
        .hears(from, Duration::from_secs(120), |heard| {
            find(heard, ONLY_MENTIONED).is_some()
        });
    assert!(
        mentioned,
        "the shell never said the line was only mentioned; tail {:?}",
        {
            let heard = lab.terminal().heard_since(from);
            let start = heard.len().saturating_sub(180);
            String::from_utf8_lossy(&heard[start..]).into_owned()
        }
    );
    from
}

/// Plugins draw in the same hook, from before ours or after it, and one that shows every command that runs
/// is not to show ours at each key.
#[test]
fn others_that_draw_the_line_are_not_disturbed() {
    const RC: &str = r#"
autoload -Uz add-zle-hook-widget
__suggests() { [[ $BUFFER == *$'\n'e* ]] && POSTDISPLAY=' -- more' || POSTDISPLAY= }
zle -N __suggests; add-zle-hook-widget line-pre-redraw __suggests
__paints() { region_highlight=("0 2 fg=green") }
zle -N __paints
add-zle-hook-widget line-pre-redraw __paints
setopt warn_create_global ksh_arrays nomatch
"#;
    // One that comes late, as the plugins of some managers do.
    const LATE: &str = r#"
autoload -Uz add-zle-hook-widget
__paints() { region_highlight=("0 1 fg=green"); POSTDISPLAY=${BUFFER[-1]} }
zle -N __paints
__late() { add-zle-hook-widget line-pre-redraw __paints; precmd_functions=(${precmd_functions:#__late}) }
precmd_functions+=(__late)
"#;
    for rc in [RC, LATE] {
        let Some(mut lab) = open(Shell::Zsh, Place::Direct, rc) else {
            return;
        };
        tells(&mut lab, b"ab\x16\ne", 4, "ab\ne");
        let told = tells(&mut lab, b"f", 5, "ab\nef");
        assert!([" -- more", "f"].contains(&told.3.as_str()), "{told:?}");
        tells(&mut lab, b"\x7f\x7f", 3, "ab\n");
        assert!(find(lab.terminal().heard_since(0), b"\x1b[32m").is_some());
    }
    let Some(mut lab) = open(Shell::Zsh, Place::Direct, RC) else {
        return;
    };
    let told = tells(&mut lab, b"ab\x16\ne", 4, "ab\ne");
    assert_eq!(told.3, " -- more");
    tells(&mut lab, &edit(1, 2, 4), 1, "a\ne");
    lab.type_keys(b"\x03");
    lab.run_line("setopt xtrace");
    lab.terminal().listen(Duration::from_millis(500));
    let from = lab.type_keys(b"abc");
    lab.terminal().listen(Duration::from_millis(400));
    let shown = show(lab.terminal().heard_since(from));
    assert!(!shown.contains("__tethra"), "{shown}");
}

/// The paste widget that oh-my-zsh turns on waits for a key after each paste, if
/// it is let, and until then nobody is told what the line is.
#[test]
fn a_paste_is_told_also_through_the_widget_of_others() {
    const RC: &str = "autoload -Uz bracketed-paste-magic url-quote-magic
zle -N bracketed-paste bracketed-paste-magic; zle -N self-insert url-quote-magic\n";
    for place in Place::ALL {
        let Some(mut lab) = open(Shell::Zsh, place, RC) else {
            return;
        };
        tells(&mut lab, b"\x1b[200~ab\ne\x1b[201~", 4, "ab\ne");
        tells(&mut lab, b"f", 5, "ab\nef");
    }
}

#[test]
fn the_shell_says_what_escape_does() {
    // What changes it, and the time after which it counts by itself.
    let zsh: [(&str, &str); 6] = [
        ("true", "esc=0;two=0;l=1;h=1"),
        ("bindkey -v", "esc=400;two=0;l=1;h=1"),
        ("KEYTIMEOUT=5", "esc=50;two=0;l=1;h=1"),
        ("bindkey -e; KEYTIMEOUT=40", "esc=0;two=0;l=1;h=1"),
        ("bindkey '^[^[' kill-buffer", "esc=0;two=1;l=1;h=1"),
        ("bindkey '^[' kill-buffer", "esc=400;two=1;l=1;h=1"),
    ];
    let bash = [
        ("true", "esc=0"),
        ("set -o vi", "esc=500"),
        ("set -o emacs", "esc=0"),
    ];
    for (shell, cases) in [(Shell::Zsh, &zsh[..]), (Shell::Bash, &bash[..])] {
        for place in Place::ALL {
            let Some(mut lab) = open(shell, place, "") else {
                continue;
            };
            for (command, said) in cases {
                lab.run_line(command);
                assert_eq!(escape(&mut lab), *said, "{shell:?} {place:?} {command}");
            }
        }
    }
}

/// A shell that was not given a key has nobody to say it to.
#[test]
fn without_a_key_nothing_is_said() {
    for shell in [Shell::Zsh, Shell::Bash] {
        let Some(mut lab) = Lab::open(Setup::new(shell, Place::Direct)) else {
            continue;
        };
        lab.type_keys(b"a\x16\nb");
        lab.terminal().listen(Duration::from_millis(300));
        assert!(find(lab.terminal().heard_since(0), b"]7701;").is_none());
    }
}
