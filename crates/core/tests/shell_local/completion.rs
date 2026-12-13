//! The candidates of a completion, which the app asks the shell for: what the
//! shell says at a prompt, what it answers, and what choosing one does to the
//! line. Only zsh can be asked.

use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::process::Command;
use std::time::Duration;

use ssh_client_core::terminal::ShellMark;

use super::support::{Lab, PATIENCE, Place, Setup, Shell, find, read_marks, show};

pub(super) const KEY: &str = "000102030405060708090a0b0c0d0e0f";
pub(super) const TOKEN: &str = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
pub(super) const SECRET: &str = "000102030405060708090a0b0c0d0e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

/// The completion system as a user's file starts it, and two keys of the
/// tests: Ctrl-X L says what is on the line, Ctrl-X M is one native step
/// through the candidates.
const RC: &str = r#"
autoload -Uz compinit && compinit -u -D
__say() { print -rn -- "${(qqqq)BUFFER}|$CURSOR" >| ~/.said.new && command mv -f ~/.said.new ~/.said }
zle -N __say && bindkey '^Xl' __say && bindkey '^Xm' menu-complete
bindkey '^Xk' kill-buffer
_slow() { sleep 2; compadd slow-one slow-two }
compdef _slow slow
"#;

/// One answer of the shell, read as the app reads it.
#[derive(Debug, Clone, PartialEq)]
struct Answer {
    total: usize,
    /// Where the word begins and ends on the line, and the cursor.
    word: (usize, usize),
    cursor: usize,
    line: String,
    candidates: Vec<Candidate>,
}

#[derive(Debug, Clone, PartialEq)]
struct Candidate {
    shown: String,
    /// What stands on the line for it, where that is something else.
    word: String,
    about: String,
}

/// `\\` is a backslash and `\xHH` a character; nothing else is written so.
pub(super) fn decoded(text: &str) -> String {
    let mut plain = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('\\') {
        plain.push_str(&rest[..at]);
        let escape = &rest[at + 1..];
        if let Some(behind) = escape.strip_prefix('\\') {
            plain.push('\\');
            rest = behind;
        } else {
            assert!(escape.starts_with('x'), "an escape in {text:?}");
            let code = u8::from_str_radix(&escape[1..3], 16).expect("two hex digits");
            plain.push(char::from(code));
            rest = &escape[3..];
        }
    }
    plain + rest
}

fn answer(report: &str) -> Option<Answer> {
    let fields: Vec<&str> = report.strip_prefix("C;")?.split(';').collect();
    let number = |at: usize| fields[at].parse().expect("a number");
    let candidates = &fields[5..];
    assert_eq!(candidates.len() % 4, 0, "four fields each: {report}");
    Some(Answer {
        total: number(0),
        word: (number(1), number(2)),
        cursor: number(3),
        line: decoded(fields[4]),
        candidates: candidates
            .chunks(4)
            .map(|fields| Candidate {
                shown: decoded(fields[0]),
                word: decoded(fields[1]),
                about: decoded(fields[2]),
            })
            .collect(),
    })
}

/// What the line editor says about itself, its line and its candidates since
/// `from`. What the shell knows about a line besides is in `knows.rs`.
pub(super) fn reports(lab: &mut Lab, from: usize) -> Vec<String> {
    let all = all_reports(lab, from).into_iter();
    all.filter(|one| !one.starts_with(['U', 'S', 'H']))
        .collect()
}

/// The reports of the line editor in what the tab has sent since `from`.
pub(super) fn all_reports(lab: &mut Lab, from: usize) -> Vec<String> {
    let bytes = lab.terminal().heard_since(0);
    // Read from the first byte, so that the parser knows the session.
    let before = match from {
        0 => 0,
        _ => read_marks(&bytes[..from], KEY).len(),
    };
    read_marks(bytes, KEY)
        .into_iter()
        .skip(before)
        .filter_map(|mark| match mark {
            ShellMark::LineReport { body } => Some(body),
            _ => None,
        })
        .collect()
}

/// The zsh of this machine.
pub(super) fn version() -> Option<String> {
    let mut zsh = Command::new(Shell::Zsh.program()?);
    let said = zsh.args(["-fc", "print -rn $ZSH_VERSION"]).output();
    Some(String::from_utf8(said.expect("zsh runs").stdout).expect("a version"))
}

/// An older one says that it cannot be asked.
fn is_vouched_for(version: &str) -> bool {
    let mut numbers = version.split('.').map(|part| part.parse().unwrap_or(0));
    (numbers.next(), numbers.next()) >= (Some(5), Some(9))
}

/// A tab whose shell answers, or none on a machine without such a shell.
fn open(place: Place, rc: &'static str) -> Option<Lab> {
    version().filter(|version| is_vouched_for(version))?;
    start(place, rc)
}

fn start(place: Place, rc: &'static str) -> Option<Lab> {
    let setup = Setup {
        secret: SECRET,
        rc,
        ..Setup::new(Shell::Zsh, place)
    };
    Lab::open(setup)
}

/// The same bytes as the app sends them.
pub(super) fn op(text: &str) -> Vec<u8> {
    format!("\x1b[7701~{text}\x07").into_bytes()
}

/// Types `line` on an empty one.
fn type_line(lab: &mut Lab, line: &str) {
    lab.type_keys(b"\x18k");
    lab.type_keys(line.as_bytes());
    let typed = on_the_line(lab).0;
    assert_eq!(typed, quoted(line), "typed");
}

fn quoted(line: &str) -> String {
    format!("$'{}'", line.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// What is on the line, as zsh quotes it, and where the cursor is.
fn on_the_line(lab: &mut Lab) -> (String, usize) {
    let file = lab.home().join(".said");
    let _ = fs::remove_file(&file);
    lab.type_keys(b"\x18l");
    assert!(
        lab.wait_until(PATIENCE, |_| file.exists()),
        "nothing about the line: {}",
        show(lab.terminal().heard_since(0))
    );
    let text = fs::read_to_string(&file).expect("the line");
    let (line, cursor) = text.rsplit_once('|').expect("a cursor");
    (line.to_owned(), cursor.parse().expect("a number"))
}

/// Sends an op and returns the answer.
fn ask(lab: &mut Lab, what: &str) -> Answer {
    let from = lab.type_keys(&op(&format!("{TOKEN};{what}")));
    let end = format!(";k={KEY}\x07");
    let terminal = lab.terminal();
    let complete = |heard: &[u8]| {
        find(heard, b"\x1b]7701;C;").is_some_and(|at| find(&heard[at..], end.as_bytes()).is_some())
    };
    assert!(
        terminal.hears(from, PATIENCE, complete),
        "no answer to {what}: {}",
        show(terminal.heard_since(from))
    );
    let answers: Vec<Answer> = reports(lab, from)
        .iter()
        .filter_map(|r| answer(r))
        .collect();
    assert_eq!(answers.len(), 1, "one answer to {what}");
    answers[0].clone()
}

fn names(answer: &Answer) -> Vec<&str> {
    let candidates = answer.candidates.iter();
    candidates.map(|one| one.shown.as_str()).collect()
}

fn tabs() -> impl Iterator<Item = (Place, Lab)> {
    let places = Place::ALL.into_iter();
    places.filter_map(|place| Some((place, open(place, RC)?)))
}

/// Files whose names are text that a careless shell would act on.
fn hostile_files(lab: &Lab) -> Vec<&'static str> {
    let names = vec![
        "$(touch PWNED)",
        "`touch PWNED`",
        "a b",
        "a'b",
        "a\"b",
        "a;b|c&d",
        "a\\b",
        "line\nend",
        "screen\x1b]0;x\x07\x1b[2J",
        "*",
        "~",
        "-n",
        "\u{e9}\u{4e2d}",
        "c1\u{9b}31m",
    ];
    fs::create_dir(lab.home().join("hostile")).expect("a directory");
    for name in &names {
        fs::write(lab.home().join("hostile").join(name), "").expect("a file");
    }
    names
}

#[test]
fn a_prompt_says_whether_it_can_be_asked() {
    let said = |rc: &'static str, place: Place| {
        let mut lab = start(place, rc)?;
        lab.run_line("true");
        Some(reports(&mut lab, 0))
    };
    let cases = [
        ("", false),
        (RC, true),
        (
            "autoload -Uz compinit && compinit -u -D; bindkey '^I' self-insert\n",
            false,
        ),
        // A front end that draws the list itself.
        (
            "autoload -Uz compinit && compinit -u -D; fzf-tab-complete() { zle expand-or-complete }; zle -N fzf-tab-complete; bindkey '^I' fzf-tab-complete\n",
            false,
        ),
        // A widget of the user's that goes on to the one of zsh.
        (
            "autoload -Uz compinit && compinit -u -D; dots() { print -n ...; zle expand-or-complete }; zle -N dots; bindkey '^I' dots\n",
            true,
        ),
    ];
    for (rc, can) in cases {
        for place in Place::ALL {
            let (Some(version), Some(reports)) = (version(), said(rc, place)) else {
                continue;
            };
            let can = can && is_vouched_for(&version);
            let expected = format!(
                "I;v=1;s=zsh;sv={version};c={};esc=0;two=0;l=1;h=1",
                u8::from(can)
            );
            assert_eq!(reports, [expected.clone(), expected], "{place:?} {rc}");
        }
    }
}

/// Plugins put their widgets around those of others, some around all there are
/// and as late as the first prompt. What is behind them completes all the same.
#[test]
fn widgets_around_widgets_can_be_asked() {
    const RC: &str = r#"
autoload -Uz compinit add-zsh-hook && compinit -u -D
bindkey '^Xk' kill-buffer
special() { if [[ $LBUFFER == *'**' ]]; then LBUFFER+=x; else zle ${before:-expand-or-complete}; fi }
zle -N special && bindkey '^I' special
call() { zle "$1" -- "${@:2}" }
around() {
  add-zsh-hook -d precmd around
  zle -N first-special special
  around_special() { call first-special $@ } && zle -N special around_special
}
add-zsh-hook precmd around
"#;
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    for name in ["one", "only"] {
        fs::write(lab.home().join(name), "").expect("a file");
    }
    lab.run_line("true");
    let last = reports(&mut lab, 0).pop().expect("a report");
    assert!(last.contains(";c=1;"), "{last}");
    lab.type_keys(b"cat on");
    assert_eq!(names(&ask(&mut lab, "m")), ["one", "only"]);
    assert_eq!(ask(&mut lab, "p;2").line, "cat only ");
}

/// The hook on a host is the same without its comments.
#[test]
fn the_shell_of_a_host_can_be_asked() {
    if !version().is_some_and(|version| is_vouched_for(&version)) {
        return;
    }
    for place in Place::ALL {
        let Some(mut lab) = Lab::open(Setup {
            secret: SECRET,
            rc: RC,
            ..Setup::ssh(Shell::Zsh, place)
        }) else {
            continue;
        };
        hostile_files(&lab);
        type_line(&mut lab, "cat hostile/a");
        let answer = ask(&mut lab, "m");
        let mut listed = names(&answer);
        listed.sort_unstable();
        assert_eq!(
            listed,
            ["a b", "a\"b", "a'b", "a;b|c&d", "a\\b"],
            "{place:?}"
        );
        let number = names(&answer).iter().position(|name| *name == "a'b");
        let choice = format!("p;{}", number.expect("the name") + 1);
        assert_eq!(ask(&mut lab, &choice).line, "cat hostile/a\\'b ");
    }
}

/// A shell without a key says nothing of it and has no such key sequence.
#[test]
fn a_shell_without_a_key_cannot_be_asked() {
    let Some(mut lab) = Lab::open(Setup {
        rc: RC,
        ..Setup::new(Shell::Zsh, Place::Direct)
    }) else {
        return;
    };
    let bound = lab.run_line("bindkey '^[[7701~'; zle -la | grep -c __tethra_op");
    let text = bound.text();
    assert!(text.contains("undefined-key"), "{text}");
    let heard = lab.terminal().heard_since(0);
    assert!(find(heard, b"]7701").is_none(), "{}", show(heard));
}

#[test]
fn the_candidates_come_with_what_is_said_about_them() {
    for (place, mut lab) in tabs() {
        for name in [
            "list/one file",
            "list/other",
            "list/sub/x",
            "list/only-dir/x",
        ] {
            let path = lab.home().join(name);
            fs::create_dir_all(path.parent().expect("a directory")).expect("a directory");
            fs::write(path, "").expect("a file");
        }
        type_line(&mut lab, "cat list/");
        let answer = ask(&mut lab, "m");
        assert_eq!(answer.total, 4, "{place:?}");
        assert_eq!(names(&answer), ["one file", "only-dir/", "other", "sub/"]);
        assert_eq!(answer.candidates[0].word, "one\\ file");
        assert_eq!((answer.word, answer.cursor), ((4, 9), 9));
        assert_eq!(answer.line, "cat list/");
        // The beginning that they share goes into the line.
        type_line(&mut lab, "cat list/on && true");
        lab.type_keys(&b"\x1b[D".repeat(8));
        let answer = ask(&mut lab, "m");
        assert_eq!(names(&answer), ["one file", "only-dir/"]);
        assert_eq!((answer.word, answer.cursor), ((4, 11), 11));
        assert_eq!(answer.line, "cat list/on && true");
        // Descriptions, also of options that share one.
        type_line(&mut lab, "compdef -");
        let answer = ask(&mut lab, "m");
        let about = |name: &str| {
            let one = answer.candidates.iter().find(|one| one.shown == name);
            one.map(|one| one.about.clone())
        };
        assert_eq!(answer.total, answer.candidates.len(), "{place:?}");
        let said = about("-n").expect("an option of compdef");
        assert!(!said.is_empty() && !said.starts_with("--"), "{said:?}");
        // Nothing was listed, and nothing has run.
        let heard = lab.terminal().heard_since(0);
        assert!(find(heard, b"one\\ file").is_none() || place == Place::Tmux);
    }
}

/// What puts the same on the line is there once, though several functions add
/// it: a name that is a command and a builtin, or an alias and a function.
#[test]
fn a_name_is_there_once() {
    for (place, mut lab) in tabs() {
        lab.run_line("alias zz-one=x zz-two=x; zz-one() :; compdef '_twice' twice");
        lab.run_line("_twice() { compadd -- b a; compadd -d '(x y)' -- a b; compadd -Q -- b; compadd -V v -- d c d; compadd -S / -- a }");
        for (line, listed) in [
            ("zz-", &["zz-one", "zz-two"][..]),
            ("twice ", &["x", "y", "a", "d", "c"]),
        ] {
            type_line(&mut lab, line);
            let answer = ask(&mut lab, "m");
            let mut sorted = names(&answer);
            let mut expected = listed.to_vec();
            sorted.sort_unstable();
            expected.sort_unstable();
            assert_eq!(sorted, expected, "{place:?} {line}");
            assert_eq!(answer.total, listed.len(), "{place:?} {line}");
        }
    }
}

/// bash would look for every command there is, and type the first one.
#[test]
fn tab_types_nothing_where_bash_has_no_word_yet() {
    let Some(mut lab) = Lab::start(Shell::Bash, Place::Direct) else {
        return;
    };
    // The first of all commands is `:`, which says nothing and succeeds.
    for (before, word) in [("", "one"), ("true; ", "two")] {
        lab.type_keys(format!("{before}\t").as_bytes());
        lab.terminal().listen(Duration::from_millis(500));
        let turn = lab.run_line(&format!("echo {word}"));
        let shown = show(&turn.bytes);
        // Behind the mark that says that the command begins.
        assert!(shown.contains(&format!("\\a{word}\\r")), "{shown}");
    }
}

/// With nothing to choose from the line is what Tab makes of it.
#[test]
fn without_a_choice_it_is_tab() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    fs::create_dir_all(lab.home().join("alpha-1/beta dir")).expect("a directory");
    fs::create_dir_all(lab.home().join("alpha-2")).expect("a directory");
    let cases = [
        ("cd alpha-1/", 1),
        ("ls alpha-1/bet", 1),
        ("ls nothing-like-it", 0),
        ("ls alp", 2),
        ("ls alpha-*", 0),
        ("ls $((1+1))", 0),
        ("setopt no_bee", 1),
        ("  ", 0),
    ];
    for (line, total) in cases {
        type_line(&mut lab, line);
        let answer = ask(&mut lab, "m");
        let asked = on_the_line(&mut lab);
        assert_eq!(answer.total, total, "{line}");
        assert_eq!(answer.cursor, asked.1, "{line}");
        type_line(&mut lab, line);
        lab.type_keys(b"\t");
        assert_eq!(asked, on_the_line(&mut lab), "{line}");
        assert!(answer.total > 1 || answer.candidates.is_empty(), "{line}");
    }
}

/// Candidate n is what n steps through the shell's own menu put on the line,
/// and the blank that the shell adds behind the only match.
#[test]
fn a_choice_is_what_the_menu_of_the_shell_gives() {
    for (place, mut lab) in tabs() {
        let expected = hostile_files(&lab);
        for line in ["cat hostile/", "cat 'hostile/", "cat \"hostile/", "cat h/a"] {
            type_line(&mut lab, line);
            let answer = ask(&mut lab, "m");
            assert_eq!(answer.total, answer.candidates.len(), "{place:?} {line}");
            assert!(answer.total > 1, "{place:?} {line}");
            if line.ends_with("hostile/") {
                let mut listed = names(&answer);
                let mut expected = expected.clone();
                listed.sort_unstable();
                expected.sort_unstable();
                assert_eq!(listed, expected, "{place:?} {line}");
            }
            for number in 1..=answer.total {
                type_line(&mut lab, line);
                ask(&mut lab, "m");
                let chosen = ask(&mut lab, &format!("p;{number}"));
                assert_eq!((chosen.total, chosen.candidates.len()), (1, 0));
                let (chosen, cursor) = on_the_line(&mut lab);
                type_line(&mut lab, line);
                lab.type_keys(&b"\x18m".repeat(number));
                let (stepped, at) = on_the_line(&mut lab);
                let what = format!("{place:?} {line} {number}");
                // It adds none behind some words that end in quotes of its own.
                let finished = format!("{} '", stepped.strip_suffix('\'').expect("a quote"));
                let same =
                    (&chosen, cursor) == (&finished, at + 1) || (&chosen, cursor) == (&stepped, at);
                assert!(same, "{what}: {chosen} {cursor}, {stepped} {at}");
            }
        }
        lab.run_line("\x18ktrue");
        for directory in [lab.home(), lab.home().join("hostile")] {
            assert!(!directory.join("PWNED").exists(), "a name was run");
        }
    }
}

/// The list is in the order of the shell's own, whatever the functions give
/// with a match: a group named before it gets one, or twice, or not at all.
#[test]
fn the_order_is_that_of_the_shell() {
    const RC: &str = r#"
autoload -Uz compinit && compinit -u -D
__say() { print -rn -- "${(qqqq)BUFFER}|$CURSOR" >| ~/.said.new && command mv -f ~/.said.new ~/.said }
zle -N __say && bindkey '^Xl' __say && bindkey '^Xm' menu-complete && bindkey '^Xk' kill-buffer
_groups() {
  local -a asked
  case $words[2] in
    (asked) compadd -J two -O asked -- b; compadd -J one -- a1 a2; compadd -J two -- b1 b2 ;;
    (default) compadd -J one -- a1 a2; compadd -- b1 b2 ;;
    (twice) compadd -J one -J two -- a1 a2; compadd -J two -- b1; compadd -J one -- c1 ;;
    (given) compadd -V one -- b2 b1; compadd -J one -- a1; compadd -J one -o nosort -- c2 c1 ;;
    (unnamed) compadd -o nosort -- b a; compadd -o reverse -- c d ;;
    (ways) compadd -J one -o reverse -- c d; compadd -J one -o numeric -- h10 h9 ;;
  esac
}
compdef _groups groups
"#;
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    for case in ["asked", "default", "twice", "given", "unnamed", "ways"] {
        let line = format!("groups {case} ");
        type_line(&mut lab, &line);
        let answer = ask(&mut lab, "m");
        let mut steps = Vec::new();
        for number in 1..=answer.total {
            type_line(&mut lab, &line);
            lab.type_keys(&b"\x18m".repeat(number));
            steps.push(on_the_line(&mut lab).0);
        }
        let listed = names(&answer).into_iter();
        let listed: Vec<String> = listed
            .map(|name| quoted(&format!("{line}{name}")))
            .collect();
        assert_eq!(listed, steps, "{case}");
    }
}

/// No byte of a name reaches the terminal as a control character.
#[test]
fn names_arrive_encoded() {
    for (place, mut lab) in tabs() {
        hostile_files(&lab);
        type_line(&mut lab, "cat hostile/");
        let from = lab.terminal().position();
        ask(&mut lab, "m");
        let heard = lab.terminal().heard_since(from);
        let start = find(heard, b"\x1b]7701;C;").expect("an answer") + 2;
        let end = start + find(&heard[start..], b"\x07").expect("its end");
        let text = std::str::from_utf8(&heard[start..end]).expect("UTF-8");
        assert!(!text.chars().any(char::is_control), "{place:?} {text:?}");
        assert!(text.contains(r"screen\x1b]0\x3bx\x07\x1b[2J"), "{text}");
        assert!(text.contains(r"c1\x9b31m"), "{text}");
    }
}

/// What does not carry the token, or names no candidate, changes nothing.
#[test]
fn only_the_app_is_listened_to() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    for name in ["one", "only"] {
        fs::write(lab.home().join(name), "").expect("a file");
    }
    let stranger = format!("{KEY};m");
    let chooses = format!("{KEY};p;1");
    let after = format!("{TOKEN};m;x");
    for text in ["", "m", ";m", "*;m", "p;1", &stranger, &chooses, &after] {
        type_line(&mut lab, "cat on");
        ask(&mut lab, "m");
        let from = lab.type_keys(&op(text));
        assert_eq!(on_the_line(&mut lab), (quoted("cat on"), 6), "{text}");
        assert!(reports(&mut lab, from).is_empty(), "{text}");
    }
    for number in [
        "",
        "0",
        "3",
        "-1",
        "1+1",
        "1;1",
        "0000001",
        "x[$(touch PWNED)]",
        "PWNED",
    ] {
        type_line(&mut lab, "cat on");
        ask(&mut lab, "m");
        let answer = ask(&mut lab, &format!("p;{number}"));
        assert_eq!(
            (answer.total, answer.line.as_str()),
            (0, "cat on"),
            "{number}"
        );
        assert_eq!(on_the_line(&mut lab), (quoted("cat on"), 6), "{number}");
    }
    assert!(!lab.home().join("PWNED").exists());
    // The end of one never comes: the shell goes on reading the keyboard.
    type_line(&mut lab, "cat on");
    lab.type_keys(format!("\x1b[7701~{TOKEN};").as_bytes());
    std::thread::sleep(Duration::from_millis(900));
    lab.type_keys(b"e");
    assert_eq!(on_the_line(&mut lab), (quoted("cat one"), 7));
}

/// The list was about a line that is not there any more.
#[test]
fn an_old_answer_is_not_chosen_from() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    for name in ["one", "only"] {
        fs::write(lab.home().join(name), "").expect("a file");
    }
    for (keys, line) in [
        ("l", "cat onl"),
        ("\x1b[D", "cat on"),
        ("\x7fz", "cat oz"),
        ("\x18k", ""),
    ] {
        type_line(&mut lab, "cat on");
        assert_eq!(ask(&mut lab, "m").total, 2);
        lab.type_keys(keys.as_bytes());
        let answer = ask(&mut lab, "p;1");
        assert_eq!((answer.total, answer.line.as_str()), (0, line));
        assert_eq!(on_the_line(&mut lab).0, quoted(line));
    }
    // Nor twice, nor at the next prompt.
    type_line(&mut lab, "cat on");
    ask(&mut lab, "m");
    assert_eq!(ask(&mut lab, "p;2").line, "cat only ");
    assert_eq!(ask(&mut lab, "p;2").total, 0);
    type_line(&mut lab, "cat on");
    ask(&mut lab, "m");
    lab.run_line("");
    type_line(&mut lab, "cat on");
    assert_eq!(ask(&mut lab, "p;1").total, 0);
}

/// At most 200 candidates and 16 KiB, and the number is the true one.
#[test]
fn a_long_list_is_cut_at_a_candidate() {
    for (place, mut lab) in tabs() {
        for (directory, count, length) in [("many", 5000, 4), ("long", 150, 200)] {
            fs::create_dir(lab.home().join(directory)).expect("a directory");
            for number in 0..count {
                let name = format!("{number:04}{}", "x".repeat(length));
                fs::write(lab.home().join(directory).join(name), "").expect("a file");
            }
            type_line(&mut lab, &format!("cat {directory}/"));
            let from = lab.terminal().position();
            let answer = ask(&mut lab, "m");
            assert_eq!(answer.total, count, "{place:?} {directory}");
            let report = reports(&mut lab, from).remove(0);
            assert!(report.len() <= 16 * 1024 + 32, "{}", report.len());
            let sent = answer.candidates.len();
            match length {
                4 => assert_eq!(sent, 200),
                _ => assert!(report.len() > 16 * 1024 - 300, "{}", report.len()),
            }
            let last = ask(&mut lab, &format!("p;{sent}"));
            let name = &answer.candidates[sent - 1].shown;
            assert_eq!(last.line, format!("cat {directory}/{name} "));
        }
    }
}

/// An asked completion leaves the shell as it was: Tab, the functions of the
/// completion system, and the answer to a completion that was interrupted.
#[test]
fn nothing_of_it_stays_behind() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    let state = "print -r -- ${(k)functions[(I)(compadd|compdescribe|__tethra_c_(main|corrected|approximate))]} ${#functions[_main_complete]} ${#functions[_approximate]} $#comppostfuncs end > ~/state";
    // The first use loads the functions.
    type_line(&mut lab, "cat no-such-fil");
    lab.type_keys(b"\t");
    type_line(&mut lab, "cat no-such-fil");
    lab.run_line(&format!("\x18kautoload +X _approximate; {state}"));
    let before = fs::read_to_string(lab.home().join("state")).expect("the state");
    type_line(&mut lab, "cat no-such-fil");
    ask(&mut lab, "m");
    type_line(&mut lab, "slow ");
    let started = std::time::Instant::now();
    let from = lab.type_keys(&op(&format!("{TOKEN};m")));
    std::thread::sleep(Duration::from_millis(400));
    lab.type_keys(b"\x03");
    assert!(
        lab.terminal()
            .hears(from, PATIENCE, |heard| find(heard, b"]7701;").is_some()),
        "the app waits for ever"
    );
    assert!(started.elapsed() < Duration::from_millis(1900), "ended");
    lab.run_line(&format!("\x18k{state}"));
    let after = fs::read_to_string(lab.home().join("state")).expect("the state");
    assert_eq!(after, before);
    type_line(&mut lab, "slow ");
    assert_eq!(ask(&mut lab, "m").total, 2);
}

/// The path of a file as the shell gets it, whatever is in its name.
#[test]
fn a_chosen_name_reaches_the_command_whole() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    hostile_files(&lab);
    type_line(&mut lab, "rm hostile/");
    let total = ask(&mut lab, "m").total;
    for left in (1..=total).rev() {
        type_line(&mut lab, "rm hostile/");
        if ask(&mut lab, "m").total > 1 {
            ask(&mut lab, "p;1");
        }
        lab.run_line("");
        let files = fs::read_dir(lab.home().join("hostile")).expect("the directory");
        assert_eq!(files.count(), left - 1, "one file went");
    }
    assert!(!lab.home().join(OsStr::from_bytes(b"PWNED")).exists());
}

/// Where the word is, also with the cursor inside it and with quotes, which
/// zsh takes out of the line while it completes.
#[test]
fn the_word_is_found_on_the_line() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    fs::create_dir_all(lab.home().join("d/ab1")).expect("a directory");
    fs::create_dir_all(lab.home().join("d/ab2")).expect("a directory");
    let cases = [
        ("cat d/a", "d/ab"),
        ("cat 'd/a", "'d/ab"),
        ("cat \"d/a", "\"d/ab"),
        ("cat d/a d/a ; d/a", "d/ab"),
        ("cat 'd/a' 'd/a'", "'d/ab'"),
        ("cat x 'd'/a", "'d/ab"),
        ("echo $(cat d/a", "d/ab"),
        ("sh -c \"cat d/a", "\"cat d/ab"),
    ];
    for (line, word) in cases {
        // At its end, and inside it.
        for left in 0..3 {
            type_line(&mut lab, line);
            lab.type_keys(&b"\x1b[D".repeat(left));
            let answer = ask(&mut lab, "m");
            let on_line = answer.line.get(answer.word.0..answer.word.1);
            assert_eq!(on_line, Some(word), "{line} {left}: {answer:?}");
        }
    }
}

/// What was run before at this place comes first, and then the kinds in the
/// order in which the function offers them: git names the commands of every day
/// before those that other commands are made of, in one group.
#[test]
fn what_is_most_likely_meant_comes_first() {
    const RC: &str = r#"
autoload -Uz compinit && compinit -u -D
__say() { print -rn -- "${(qqqq)BUFFER}|$CURSOR" >| ~/.said.new && command mv -f ~/.said.new ~/.said }
zle -N __say && bindkey '^Xl' __say && bindkey '^Xk' kill-buffer
tool() { : }
_tool() {
  if (( CURRENT == 2 )); then
    _alternative 'daily:daily:(check-out cherry-pick)' 'inner:inner:(check-attr check-ignore)'
  else
    local -a visited=('feature/one:seen')
    _describe -t visited visited visited
    _alternative 'branches:branch:(main feature/one feature/two)' 'folders:folder:_files -/'
  fi
}
compdef _tool tool
"#;
    for place in Place::ALL {
        let Some(mut lab) = open(place, RC) else {
            continue;
        };
        fs::create_dir_all(lab.home().join("zoo/deep")).expect("a directory");
        type_line(&mut lab, "tool ch");
        let offered = ["check-out", "cherry-pick", "check-attr", "check-ignore"];
        assert_eq!(names(&ask(&mut lab, "m")), offered, "{place:?}");
        // One that is there twice is taken, as one that is there once.
        type_line(&mut lab, "tool x feature/o");
        let only = ask(&mut lab, "m");
        assert_eq!((only.total, only.line.as_str()), (1, "tool x feature/one "));
        lab.type_keys(b"\x18k");
        lab.run_line("print -s tool check-ignore now; print -s tool x zoo/deep");
        lab.run_line("tool x main");
        lab.run_line("tool cherry-pick; tool check-attr");
        type_line(&mut lab, "true && tool ch");
        let order = ["cherry-pick", "check-ignore", "check-out", "check-attr"];
        let answer = ask(&mut lab, "m");
        assert_eq!(names(&answer), order, "{place:?}");
        assert_eq!(ask(&mut lab, "p;1").line, "true && tool cherry-pick ");
        type_line(&mut lab, "tool x ");
        let answer = ask(&mut lab, "m");
        let order = ["main", "zoo/", "feature/one", "feature/two"];
        assert_eq!(names(&answer), order, "{place:?}");
        assert_eq!(answer.candidates[2].about, "seen");
    }
}

/// What a plugin shows behind the line stays what it is while the line does,
/// and goes when there is more on it.
#[test]
fn a_suggestion_of_a_plugin_is_no_part_of_the_line() {
    const RC: &str = r#"
autoload -Uz compinit && compinit -u -D
__say() { print -rn -- "${(qqqq)BUFFER}|$CURSOR" >| ~/.said.new && command mv -f ~/.said.new ~/.said }
zle -N __say && bindkey '^Xl' __say && bindkey '^Xk' kill-buffer
__show() { POSTDISPLAY=' more'; region_highlight=("$#BUFFER $(( $#BUFFER + 5 )) fg=8") }
zle -N __show && bindkey '^Xs' __show
__behind() { print -r -- "[$POSTDISPLAY] $region_highlight" >| ~/behind }
zle -N __behind && bindkey '^Xb' __behind
tool() { : }
_tool() { compadd check-out check-in cherry }
compdef _tool tool
"#;
    for place in Place::ALL {
        let Some(mut lab) = open(place, RC) else {
            continue;
        };
        for (line, behind) in [("tool che", "[ more] 8 13 fg=8"), ("tool chec", "[]")] {
            type_line(&mut lab, line);
            lab.type_keys(b"\x18s");
            ask(&mut lab, "m");
            lab.type_keys(b"\x18b");
            lab.terminal().listen(Duration::from_millis(200));
            let said = fs::read_to_string(lab.home().join("behind")).expect("what is behind");
            assert!(said.starts_with(behind), "{place:?} {line}: {said}");
        }
    }
}
