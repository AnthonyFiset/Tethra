//! A shell that takes the place of the one of the tab: `exec zsh` and what
//! else reloads a configuration.

use std::collections::BTreeMap;
use std::fs;
use std::process::Command;

use super::support::{Lab, Place, Setup, Shell, Tab, Turn, read_marks, show};

const SECRET: &str = "c0ffee5ec2e7c0ffee5ec2e7c0ffee5e7ab1e0fc0ffee5ec2e7c0ffee5ec2e70";

/// The ways people reload. `omz` is what oh-my-zsh's does, two functions down.
const RC: &str = r#"
alias again='exec zsh'
anew() { echo anew; exec bash -l; }
files() { exec 7<~/three; read -r line <&7; echo "line $line"; }
"#;
const ZSH_RC: &str = r#"
function _omz::reload {
  local zsh="${ZSH_ARGZERO:-${functrace[-1]%:*}}"
  [[ "$zsh" = -* || -o login ]] && exec -l "${zsh#-}" || exec "$zsh"
}
function omz { local command="$1"; shift; _omz::$command "$@" }
"#;

/// A tab whose other shell has a prompt of the same kind.
fn lab(setup: Setup) -> Option<Lab> {
    let lab = Lab::open(setup)?;
    let home = lab.home();
    // Both show this one, so that the lab sees either at its prompt.
    let prompt = setup.shell.prompt();
    let rc = |ps1: &str| format!("PS1='{ps1}'\nPATH=\"$HOME/../bin:$PATH\"\n{RC}");
    fs::write(home.join(".zshrc"), rc(&prompt.replace('%', "%%")) + ZSH_RC).expect("rc");
    for name in [".bash_profile", ".bashrc"] {
        fs::write(home.join(name), rc(prompt)).expect("rc");
    }
    fs::write(home.join("three"), "one\ntwo\nthree\n").expect("a file");
    fs::write(home.join("environment"), "env >~/seen\n").expect("a script");
    Some(lab)
}

fn every_tab() -> Vec<Setup> {
    let mut all = Vec::new();
    for shell in [Shell::Zsh, Shell::Bash] {
        for place in Place::ALL {
            for setup in [Setup::new(shell, place), Setup::ssh(shell, place)] {
                all.push(Setup {
                    secret: SECRET,
                    ..setup
                });
            }
        }
    }
    all
}

/// What a program started here finds in its environment.
fn environment(lab: &mut Lab) -> BTreeMap<String, String> {
    lab.run_line("sh ~/environment");
    let text = fs::read_to_string(lab.home().join("seen")).expect("the variables");
    text.lines()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

fn says(turn: &Turn, sequence: &str, shell: &str, what: &str) {
    assert_eq!(turn.sequence(), sequence, "{what}:\n{}", show(&turn.bytes));
    assert_eq!(turn.exit_status(), Some(0), "{what}");
    let prompt = turn.mark("133;A").expect("a prompt");
    assert!(
        prompt.body.contains(&format!("sh={shell};")),
        "{what}: {}",
        prompt.body
    );
    // Every one of them is signed with the key of the session.
    read_marks(&turn.bytes, &SECRET[..32]);
}

#[test]
fn a_shell_in_the_place_of_the_first_one_keeps_the_hook() {
    for setup in every_tab() {
        let Some(mut lab) = lab(setup) else { continue };
        let tab = format!("{:?} {:?} {:?}", setup.shell, setup.place, setup.tab);
        let mut shell = setup.shell.name();
        // The rc files are there since the tab has opened.
        let first = if shell == "zsh" {
            "exec zsh -l"
        } else {
            "exec bash --login"
        };
        says(
            &lab.run_line(first),
            "CDGAB",
            shell,
            &format!("{tab}: {first}"),
        );
        let before = environment(&mut lab);

        for (line, next) in [
            ("exec zsh", "zsh"),
            ("omz reload", "zsh"),
            ("again", "zsh"),
            ("exec -l zsh", "zsh"),
            ("cd / && exec bash", "bash"),
            ("exec bash", "bash"),
            ("SHELL=/bin/bash; exec $SHELL -l", "bash"),
            ("again", "zsh"),
            ("true; SHELL=/bin/bash; exec \"$SHELL\"", "bash"),
            ("exec -l bash", "bash"),
            ("exec zsh -il", "zsh"),
            ("anew", "bash"),
        ] {
            if line == "omz reload" && shell != "zsh" {
                continue;
            }
            let turn = lab.run_line(line);
            says(&turn, "CDGAB", next, &format!("{tab}, {shell}: {line}"));
            shell = next;
            // A command in it is one as before.
            let turn = lab.run_line("echo he\"\"re; (exit 3)");
            assert_eq!(turn.sequence(), "CDGAB", "{tab}: after {line}");
            assert_eq!(turn.exit_status(), Some(3), "{tab}: after {line}");
            assert!(turn.text().contains("here"), "{tab}: after {line}");
        }

        let after = environment(&mut lab);
        let ours = |name: &&String| name.contains("TETHRA") || name.contains("tethra");
        let names: Vec<&String> = after.keys().filter(ours).collect();
        let had: Vec<&String> = before.keys().filter(ours).collect();
        assert_eq!(names, had, "{tab}: a variable is left");
        assert_eq!(after.get("ZDOTDIR"), before.get("ZDOTDIR"), "{tab}");
        assert_eq!(
            after.get("SHLVL"),
            before.get("SHLVL"),
            "{tab}: as deep as before"
        );
        assert!(
            after.values().all(|value| !value.contains(&SECRET[..32])),
            "{tab}"
        );
        assert!(
            after.values().all(|value| !value.contains(&SECRET[32..])),
            "{tab}"
        );
        // Neither the function nor a file of it stays.
        let turn = lab.run_line("typeset -f exec; ls -d ${TMPDIR:-/nothing}/tethra-si.*");
        assert!(
            !turn.text().contains("__tethra_exec"),
            "{tab}:\n{}",
            turn.text()
        );
        assert!(
            !turn.text().contains("/tethra-si.X") && !turn.text().contains("tethra.zsh"),
            "{tab}"
        );
        let left = fs::read_dir(lab.home().parent().expect("the lab")).expect("the lab");
        let left: Vec<String> = left
            .map(|entry| {
                entry
                    .expect("a name")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.starts_with("tethra-si."))
            .collect();
        assert_eq!(left, Vec::<String>::new(), "{tab}: its files stay");

        // The lab itself starts a local shell with the key in a command.
        if matches!(setup.tab, Tab::Ssh) {
            let listed = Command::new("ps")
                .args(["-axww", "-o", "command="])
                .output();
            let listed = String::from_utf8_lossy(&listed.expect("ps").stdout).into_owned();
            for half in [&SECRET[..32], &SECRET[32..]] {
                assert_eq!(listed.matches(half).count(), 0, "{tab}: the key is in ps");
            }
        }
    }
}

#[test]
fn every_other_exec_is_the_shells_own() {
    for setup in every_tab() {
        let Some(mut lab) = lab(setup) else { continue };
        let tab = format!("{:?} {:?} {:?}", setup.shell, setup.place, setup.tab);
        lab.run_line(if setup.shell == Shell::Zsh {
            "exec zsh -l"
        } else {
            "exec bash -l"
        });
        // A file stays open for the commands that follow, also where a shell
        // is named in the same line.
        lab.run_line("exec 5<~/three; : exec zsh");
        let turn = lab.run_line("read -r line <&5; echo \"got $line\"");
        assert!(turn.text().contains("got one"), "{tab}:\n{}", turn.text());
        lab.run_line("files; : bash");
        let turn = lab.run_line("read -r line <&7; echo \"got $line\"");
        assert!(turn.text().contains("got two"), "{tab}:\n{}", turn.text());
        lab.run_line("exec 5<&- 7<&-");

        // A shell in a subshell, one that is given a command, and a function
        // of the user's.
        let turn = lab.run_line("(exec bash -c 'echo in\"\"side $((6*7))')");
        assert!(turn.text().contains("inside 42"), "{tab}:\n{}", turn.text());
        assert_eq!(turn.sequence(), "CDGAB", "{tab}");
        lab.run_line("exec() { echo \"mine $*\"; }");
        let turn = lab.run_line("exec zsh; exec bash");
        assert!(turn.text().contains("mine zsh"), "{tab}:\n{}", turn.text());
        assert!(turn.text().contains("mine bash"), "{tab}:\n{}", turn.text());
        lab.run_line("unset -f exec");

        // One that cannot start. bash goes on, and so does the next command;
        // zsh ends at that, with or without us.
        if setup.shell == Shell::Bash {
            // One that is there and cannot run is told nothing for nobody: no
            // other program sees the key when its files go again.
            let saw = lab.home().join("saw");
            lab.add_program(
                "rm",
                &format!("env >>'{}'; exec /bin/rm \"$@\"", saw.display()),
            );
            let broken = lab.home().join("zsh");
            fs::write(&broken, "#!/none/zsh\n").expect("a program");
            let runs = std::os::unix::fs::PermissionsExt::from_mode(0o755);
            fs::set_permissions(&broken, runs).expect("it may run");
            lab.run_line("rm -f ~/nothing; exec ~/zsh; hash -r; rm -f ~/nothing");
            let saw = fs::read_to_string(saw).expect("what rm saw");
            assert!(!saw.contains("TETHRA_MARK_KEY="), "{tab}:\n{saw}");
            assert!(!saw.contains(&SECRET[..32]), "{tab}");
            assert!(!saw.contains(&SECRET[32..]), "{tab}");
            for line in ["exec ~/none/zsh", "exec /bin/../none/bash -l", "exec ~/zsh"] {
                let turn = lab.run_line(line);
                assert_eq!(turn.sequence(), "CDGAB", "{tab}: {line}");
                assert_ne!(turn.exit_status(), Some(0), "{tab}: {line}");
            }
            assert!(
                !environment(&mut lab)
                    .keys()
                    .any(|name| name == "TETHRA_MARK_KEY")
            );
        }
    }
}
