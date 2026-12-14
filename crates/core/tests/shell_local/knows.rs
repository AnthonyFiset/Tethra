//! What only the shell knows about a line while it is typed: the names that
//! would be no command, and what its history has. Only zsh tells.

use std::time::Duration;

use super::completion::{SECRET, TOKEN, all_reports, decoded, op, version};
use super::support::{Lab, PATIENCE, Place, Setup, Shell, find, show};

const RC: &str = r#"
bindkey '^Xk' kill-buffer
alias gs='git status' && alias -s zzz=cat && alias -g GG='| cat'
here() { : }
command mkdir -p folder far/away/in && cdpath=(far)
place=$PWD/far; path+=(/usr)
"#;

fn open(place: Place, rc: &'static str) -> Option<Lab> {
    version()?;
    let setup = Setup {
        secret: SECRET,
        rc,
        ..Setup::new(Shell::Zsh, place)
    };
    Lab::open(setup)
}

/// Types `line` on an empty one and returns the last report of each kind.
fn type_line(lab: &mut Lab, line: &str) -> (String, String) {
    lab.type_keys(b"\x18k");
    lab.terminal().listen(Duration::from_millis(80));
    let from = lab.type_keys(line.as_bytes());
    lab.terminal().listen(Duration::from_millis(250));
    let said = all_reports(lab, from);
    let last = |kind: &str| {
        let body = said.iter().rev().find_map(|one| one.strip_prefix(kind));
        body.unwrap_or_default().to_owned()
    };
    (last("U;"), decoded(&last("S;")))
}

/// Asks with `what` and returns the answer.
fn older(lab: &mut Lab, what: &str) -> Vec<String> {
    let from = lab.type_keys(&op(&format!("{TOKEN};h;{what}")));
    let there = |heard: &[u8]| {
        find(heard, b"]7701;H;").is_some_and(|at| find(&heard[at..], b"\x07").is_some())
    };
    let terminal = lab.terminal();
    assert!(
        terminal.hears(from, PATIENCE, there),
        "no answer to {what}: {}",
        show(terminal.heard_since(from))
    );
    let said = all_reports(lab, from);
    let answer = said.iter().find_map(|one| one.strip_prefix("H;"));
    let answer = answer.expect("an answer").split(';').map(decoded);
    answer.collect()
}

/// A name is told when the shell would find nothing for it, and never when
/// there is a way in which it might.
#[test]
fn a_name_that_is_no_command_is_told() {
    for place in Place::ALL {
        let Some(mut lab) = open(place, RC) else {
            continue;
        };
        for (line, unknown) in [
            ("gitx status", "gitx"),
            ("gitx", "gitx"),
            ("true; gitx a && gity|gitz", "gitx;gity;gitz"),
            ("sudo gitx; A=1 b[2]=3 gity; x=(a b) gitz", "gitx;gity;gitz"),
            ("if gitx; then gity; fi", "gitx;gity"),
            ("{ gitx; } 2>&1 >out gity | ( gitz )", "gitx;gitz"),
            ("sudo -u nobody gitx", "gitx"),
            ("./no-such/file", "./no-such/file"),
            ("for a in do gitx; do gity; done; gitz", "gity;gitz"),
            ("for ((i=0;i<3;i++)); do gity; done", "gity"),
            // It is there, in one way or another.
            ("gs; here; cd; if; true; ls", ""),
            ("folder", ""),
            ("away", ""),
            ("place", ""),
            ("away/in", ""),
            ("place/away", ""),
            ("local/bin", ""),
            ("away/out", "away/out"),
            ("a.zzz", ""),
            ("true GG cat", ""),
            ("sh -c x; /bin/ls", ""),
            // The shell makes another word of it first, or it is no name.
            ("=gitx", ""),
            ("git* a", ""),
            ("~gitx", ""),
            ("$gitx a", ""),
            ("'gitx' a", ""),
            ("git\"x\" a", ""),
            ("gi\\tx a", ""),
            ("!gitx", ""),
            ("%1", ""),
            ("`gitx", ""),
            // It is no command here.
            ("case a in gitx) true;; gity) true;; esac", ""),
            ("for gitx (gity gitz) true", ""),
            ("[[ a && gitx ]] && true", ""),
            ("gitx() { gity }", ""),
            ("cat <<gitx; gity", ""),
            ("true # a; gitx", ""),
            ("true > gitx < gity", ""),
            // It is asked about, or it is what an option takes.
            ("command -v gitx; gity", "gity"),
            ("sudo -e gitx", ""),
            ("sudo -l gitx", ""),
            ("sudo -Hu gitx true", ""),
            ("sudo -Hu gitx gity", "gity"),
            ("sudo -ugitx -- gity", "gity"),
            ("sudo --user gitx true", ""),
            ("sudo --user=gitx gity", "gity"),
            ("env -iu gitx true", ""),
            ("env --unset gitx true", ""),
            ("nice --adjustment 5 true", ""),
            ("nice -5 gitx", "gitx"),
            ("exec -la gitx true", ""),
            // What is in front may have made it one.
            ("cat gitx && gitx", ""),
            ("here; gitx", ""),
            ("source folder; gitx", ""),
            ("PATH=/tmp gitx", ""),
            ("cd /tmp && ./gitx", ""),
        ] {
            assert_eq!(type_line(&mut lab, line).0, unknown, "{place:?} {line}");
        }
    }
}

/// Nothing is said while nothing changes, and a name that has gone is taken back.
#[test]
fn a_name_is_told_once() {
    let Some(mut lab) = open(Place::Direct, RC) else {
        return;
    };
    type_line(&mut lab, "gitx");
    let from = lab.type_keys(b" some more; true\x1b[D\x1b[C");
    lab.terminal().listen(Duration::from_millis(300));
    assert_eq!(
        all_reports(&mut lab, from),
        ["U;gitx;t", "U;gitx", "U;gitx;tru", "U;gitx"]
    );
    let from = lab.type_keys(b"\x18k");
    lab.terminal().listen(Duration::from_millis(300));
    assert_eq!(all_reports(&mut lab, from), ["U;"]);
    // A program that was put there in the meantime is found.
    lab.run_line("command mkdir bin; path=($PWD/bin $path); hash -r");
    assert_eq!(type_line(&mut lab, "fresh").0, "fresh");
    lab.run_line("\x18kprint > bin/fresh; command chmod +x bin/fresh");
    assert_eq!(type_line(&mut lab, "fresh").0, "");
}

/// The newest command of the history that goes on from the line.
#[test]
fn the_history_says_how_a_line_goes_on() {
    for place in Place::ALL {
        let Some(mut lab) = open(place, RC) else {
            continue;
        };
        lab.run_line(r"print -rs -- 'true one'; print -rs -- $'true é\U1F44D;\\ 2'; print -s -- $'false a\nb'; print -s -- ' true secret'");
        for (line, goes_on) in [
            ("t", ""),
            ("tr", "true \u{e9}\u{1f44d};\\ 2"),
            ("true o", "true one"),
            ("true one", "true one"),
            // Of several lines, or behind a blank.
            ("fals", ""),
            (" tr", ""),
        ] {
            assert_eq!(type_line(&mut lab, line).1, goes_on, "{place:?} {line}");
        }
        // Each is told once, as long as it is the one.
        lab.type_keys(b"\x18k");
        let from = lab.type_keys(b"true one\x7f\x7f");
        lab.terminal().listen(Duration::from_millis(300));
        let said = all_reports(&mut lab, from);
        let found = said.iter().filter(|one| one.starts_with("S;")).count();
        assert_eq!(found, 2, "{place:?} {said:?}");
    }
}

/// Other shells write into the same file, and this one takes that in at its next prompt.
#[test]
fn a_history_that_another_shell_adds_to_is_followed() {
    let rc = "bindkey '^Xk' kill-buffer; HISTFILE=$HOME/.h HISTSIZE=100 SAVEHIST=100; setopt share_history\n";
    let Some(mut lab) = open(Place::Direct, rc) else {
        return;
    };
    lab.run_line("true");
    lab.run_line(r"HISTFILE=$HOME/.h SAVEHIST=100 HISTSIZE=100 zsh -fic 'print -s tell from-elsewhere; fc -A' ");
    lab.run_line("true");
    assert_eq!(type_line(&mut lab, "tell").1, "tell from-elsewhere");
    assert!(older(&mut lab, "1;elsewh").contains(&"tell from-elsewhere".to_owned()));
}

/// A long history is not looked through to its end at a key, and is when the app asks.
#[test]
fn the_rest_of_a_long_history_is_looked_through_on_demand() {
    let Some(mut lab) = open(Place::Direct, "bindkey '^Xk' kill-buffer; HISTSIZE=30000\n") else {
        return;
    };
    lab.run_line("print -s true first; for i in {1..20000}; do print -s -- echo $i; done");
    let from = lab.type_keys(b"\x18ktrue f");
    lab.terminal().listen(Duration::from_millis(300));
    assert!(all_reports(&mut lab, from).contains(&"S;".to_owned()));
    let from = lab.type_keys(&op(&format!("{TOKEN};s")));
    lab.terminal().listen(Duration::from_millis(500));
    assert_eq!(all_reports(&mut lab, from), ["S;true first"]);
    let first = older(&mut lab, "7;");
    assert_eq!(
        (&first[..2], first.len()),
        (&["7".into(), "1".into()][..], 302)
    );
    assert_eq!(older(&mut lab, "8;echo 1234").len(), 13);
}

/// The commands of the history, for the list: each once, the newest first, and
/// none that stands behind a blank.
#[test]
fn the_history_is_told_on_demand() {
    for place in Place::ALL {
        let Some(mut lab) = open(place, RC) else {
            continue;
        };
        lab.run_line(r"print -s -- 'true One'; print -s -- $'false a\nb;c'; print -s -- 'true One'; print -s -- ' secret'; print -s -- $'bell \a'");
        lab.type_keys(b"half a line");
        assert_eq!(older(&mut lab, "4;one")[..3], ["4", "0", "true One"]);
        assert_eq!(older(&mut lab, "5;ONE"), ["5", "0"]);
        assert_eq!(older(&mut lab, r"6;b;c")[2], "false a\nb;c");
        let all = older(&mut lab, "7;");
        assert_eq!(all[2..].iter().filter(|one| *one == "true One").count(), 1);
        assert!(!all.iter().any(|one| one.starts_with(' ')));
        assert!(!all.iter().any(|one| one.starts_with("bell ")), "{all:?}");
        // The line is as it was, and who has no token gets nothing.
        let from = lab.type_keys(&op("0123;h;1;"));
        lab.terminal().listen(Duration::from_millis(300));
        assert_eq!(all_reports(&mut lab, from), Vec::<String>::new());
    }
}
