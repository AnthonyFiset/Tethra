//! How a shell on this machine is started so that it behaves as it does in any
//! terminal (the user's start-up files in their order, the history file, the
//! login shell) and loads the app's hook as well.
//!
//! No file of the user's is edited, and none is named in a generated script:
//! the shell is pointed at a start-up file of the app's, which puts things
//! back as they were, lets the user's files run and then loads the hook. Both
//! start-up files are fixed texts. What differs between two tabs travels in
//! the environment.

use super::shell_integration::{BASH_INTEGRATION, ZSH_INTEGRATION};

/// A shell the app has a hook for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookShell {
    Zsh,
    Bash,
    /// Windows PowerShell 5.1 and PowerShell 7 (`powershell` and `pwsh`).
    PowerShell,
}

/// What it takes to start a shell with its hook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalShellPlan {
    /// The files the directory has to hold before the shell starts: name and
    /// content, in the order in which to write them. Those of the other shell
    /// are with them: `exec bash` in a zsh keeps the hook. The shell executes them,
    /// so nobody but the user may be able to change them.
    pub files: Vec<(&'static str, &'static str)>,
    pub args: Vec<String>,
    /// What is for this shell and for nothing it starts. The first lines of
    /// the start-up file take it out of the environment again, before a file
    /// of the user's runs; a variable added here has to be added there.
    pub env: Vec<(String, String)>,
}

impl LocalShellPlan {
    /// The same for a shell that leaves an empty row between a command and
    /// the prompt behind it.
    pub fn with_prompt_row(mut self) -> Self {
        self.env
            .push(("TETHRA_PROMPT_ROW".to_owned(), "1".to_owned()));
        self
    }
}

/// The plan for `shell`, with its files in the directory `dir`.
///
/// `user_zdotdir` is the `ZDOTDIR` the shell would have inherited. `login` is
/// whether it is to be a login shell, as the system's own terminal starts it.
/// Reads no environment and no file: the caller passes what it found.
pub fn local_shell_plan(
    shell: HookShell,
    dir: &str,
    user_zdotdir: Option<&str>,
    login: bool,
) -> LocalShellPlan {
    let variable = |name: &str, value: &str| (name.to_owned(), value.to_owned());
    match shell {
        HookShell::Zsh => {
            let mut args = vec!["-i".to_owned()];
            if login {
                args.insert(0, "-l".to_owned());
            }
            let mut env = vec![
                variable("ZDOTDIR", dir),
                variable("TETHRA_ZSH_HOOK", &format!("{dir}/tethra.zsh")),
            ];
            if let Some(value) = user_zdotdir {
                env.push(variable("TETHRA_USER_ZDOTDIR", value));
            }
            LocalShellPlan {
                files: START_UP_FILES.to_vec(),
                args,
                env,
            }
        }
        HookShell::Bash => {
            let mut env = vec![variable("TETHRA_BASH_HOOK", &format!("{dir}/tethra.bash"))];
            if login {
                env.push(variable("TETHRA_BASH_LOGIN", "1"));
            }
            LocalShellPlan {
                files: START_UP_FILES.to_vec(),
                args: vec!["--rcfile".into(), format!("{dir}/bashrc"), "-i".into()],
                env,
            }
        }
        // `-NoProfile` so this file runs before any profile, takes the key out
        // of the environment, and then reads the profiles itself. `-Login` is
        // not an option of Windows PowerShell 5.1; the profiles are what a
        // console reads, login or not.
        HookShell::PowerShell => {
            let _ = login;
            let command = format!(". {}", ps_single_quote(&format!("{dir}/bootstrap.ps1")));
            LocalShellPlan {
                files: START_UP_FILES.to_vec(),
                args: vec![
                    "-NoProfile".into(),
                    "-NoExit".into(),
                    "-Command".into(),
                    command,
                ],
                env: vec![variable("TETHRA_PWSH_HOOK", &format!("{dir}/tethra.ps1"))],
            }
        }
    }
}

/// A PowerShell single-quoted string. A `'` in the path is doubled.
fn ps_single_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// The shell named by a program path, if the app has a hook for it.
///
/// `program` may be a full path. The check is the file name, without `.exe`,
/// so `pwsh` and `powershell` are not mistaken for `sh`.
pub fn hook_for_program(program: &str) -> Option<HookShell> {
    let name = program_file_name(program);
    if name.contains("pwsh") || name.contains("powershell") {
        Some(HookShell::PowerShell)
    } else if name.contains("zsh") {
        Some(HookShell::Zsh)
    } else if name.contains("bash") {
        Some(HookShell::Bash)
    } else {
        None
    }
}

/// A short name for a shell that has no hook, for the hint the tab shows.
/// `None` when [`hook_for_program`] finds one: that shell gets command blocks.
pub fn plain_shell_name(program: &str) -> Option<&'static str> {
    if hook_for_program(program).is_some() {
        return None;
    }
    Some(match program_file_name(program).as_str() {
        "cmd" => "cmd",
        "fish" => "fish",
        "sh" | "dash" | "ash" => "sh",
        "ksh" | "ksh93" | "mksh" => "ksh",
        "csh" | "tcsh" => "csh",
        "nu" => "nu",
        "xonsh" => "xonsh",
        _ => "other",
    })
}

/// File name of `program`, lower case, without a trailing `.exe`.
fn program_file_name(program: &str) -> String {
    let file = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let file = file
        .strip_suffix(".exe")
        .or_else(|| file.strip_suffix(".EXE"))
        .unwrap_or(file);
    file.to_ascii_lowercase()
}

/// Each start-up file behind the hook it loads. The other shells' files are
/// here too: a shell that takes the place of this one keeps a hook.
const START_UP_FILES: [(&str, &str); 6] = [
    ("tethra.zsh", ZSH_INTEGRATION),
    (".zshenv", ZSH_BOOTSTRAP_ZSHENV),
    ("tethra.bash", BASH_INTEGRATION),
    ("bashrc", BASH_BOOTSTRAP_RCFILE),
    ("tethra.ps1", PWSH_INTEGRATION),
    ("bootstrap.ps1", PWSH_BOOTSTRAP),
];

/// `.zshenv` of the app's directory, here or on a host.
pub(super) const ZSH_BOOTSTRAP_ZSHENV: &str = include_str!("hooks/zshenv");

/// The file bash reads in place of `~/.bashrc`, here or on a host.
pub(super) const BASH_BOOTSTRAP_RCFILE: &str = include_str!("hooks/bashrc");

/// The hook for PowerShell 5.1 and 7.
pub(super) const PWSH_INTEGRATION: &str = include_str!("hooks/tethra.ps1");

/// The file PowerShell runs instead of a profile, then the profiles, then the hook.
pub(super) const PWSH_BOOTSTRAP: &str = include_str!("hooks/bootstrap.ps1");

#[cfg(test)]
mod tests {
    use super::*;

    fn variables(plan: &LocalShellPlan) -> Vec<(&str, &str)> {
        plan.env
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect()
    }

    #[test]
    fn zsh_is_pointed_at_the_directory_and_told_the_users_own() {
        let plan = local_shell_plan(HookShell::Zsh, "/private dir", None, true);
        assert_eq!(plan.args, ["-l", "-i"]);
        assert_eq!(
            variables(&plan),
            [
                ("ZDOTDIR", "/private dir"),
                ("TETHRA_ZSH_HOOK", "/private dir/tethra.zsh"),
            ]
        );
        assert_eq!(plan.files, START_UP_FILES);

        // An empty value is a value: zsh then looks in the root directory.
        for theirs in ["/home/user/.config/zsh", ""] {
            let plan = local_shell_plan(HookShell::Zsh, "/private dir", Some(theirs), false);
            assert_eq!(plan.args, ["-i"]);
            assert_eq!(
                variables(&plan),
                [
                    ("ZDOTDIR", "/private dir"),
                    ("TETHRA_ZSH_HOOK", "/private dir/tethra.zsh"),
                    ("TETHRA_USER_ZDOTDIR", theirs),
                ]
            );
        }
    }

    #[test]
    fn bash_gets_an_rcfile_and_is_told_to_act_as_a_login_shell() {
        let args = ["--rcfile", "/private dir/bashrc", "-i"];
        let hook = ("TETHRA_BASH_HOOK", "/private dir/tethra.bash");
        // ZDOTDIR says nothing to bash, and a zsh started from it finds the
        // one it inherits.
        for zdotdir in [None, Some("/home/user/.config/zsh")] {
            let plan = local_shell_plan(HookShell::Bash, "/private dir", zdotdir, true);
            assert_eq!(plan.args, args);
            assert_eq!(variables(&plan), [hook, ("TETHRA_BASH_LOGIN", "1")]);
            let plan = local_shell_plan(HookShell::Bash, "/private dir", zdotdir, false);
            assert_eq!(plan.args, args);
            assert_eq!(variables(&plan), [hook]);
            assert_eq!(plan.files, START_UP_FILES);
        }
    }

    /// A variable the plan hands over and the start-up file forgets would
    /// reach the user's files and every program started in the tab.
    #[test]
    fn nothing_handed_over_is_left_when_the_first_file_of_the_users_runs() {
        for (shell, startup, first_file) in [
            (HookShell::Zsh, ZSH_BOOTSTRAP_ZSHENV, "\n  source \""),
            (HookShell::Bash, BASH_BOOTSTRAP_RCFILE, " && . /etc/profile"),
            (
                HookShell::PowerShell,
                PWSH_BOOTSTRAP,
                "$PROFILE.AllUsersAllHosts",
            ),
        ] {
            // A Windows checkout may store the file with CR LF. The bytes the
            // shell is given are LF; the check is of the text, not the ends.
            let startup = startup.replace("\r\n", "\n");
            let (before, _) = startup.split_once(first_file).expect("reads a file");
            let taken: Vec<&str> = before
                .lines()
                .filter_map(|line| line.strip_prefix("unset "))
                .flat_map(str::split_whitespace)
                .chain(before.lines().filter_map(|line| {
                    let rest = line.trim_start().strip_prefix("Remove-Item Env:")?;
                    Some(rest.split_whitespace().next()?.trim_end_matches(','))
                }))
                .collect();
            let plan = local_shell_plan(shell, "/private", Some("/theirs"), true).with_prompt_row();
            // The app adds the key, a host the order to remove the files, and
            // a shell that gives its place to this one says so.
            let more = ["TETHRA_MARK_KEY", "TETHRA_HOOK_RM", "TETHRA_TAKES_OVER"];
            let names = plan.env.iter().map(|(name, _)| name.as_str());
            for name in names.chain(more) {
                // The variable zsh itself reads gets the user's value back.
                let back = name == "ZDOTDIR" && before.contains("\n  unset ZDOTDIR\n");
                assert!(back || taken.contains(&name), "{shell:?}: {name}");
            }
        }
    }

    #[test]
    fn powershell_is_started_without_a_profile_and_points_at_the_hook() {
        let plan = local_shell_plan(HookShell::PowerShell, "/private dir", None, true);
        assert_eq!(
            plan.args,
            [
                "-NoProfile",
                "-NoExit",
                "-Command",
                ". '/private dir/bootstrap.ps1'",
            ]
        );
        assert_eq!(
            variables(&plan),
            [("TETHRA_PWSH_HOOK", "/private dir/tethra.ps1")]
        );
        let quoted = local_shell_plan(HookShell::PowerShell, "/a'b", None, false);
        assert_eq!(quoted.args[3], ". '/a''b/bootstrap.ps1'");
        assert!(PWSH_BOOTSTRAP.contains("Remove-Item Env:TETHRA_MARK_KEY"));
        assert!(PWSH_BOOTSTRAP.contains("$PROFILE.CurrentUserCurrentHost"));
        let hook = PWSH_INTEGRATION;
        assert!(hook.contains("133;A;v=2;sh="));
        assert!(hook.contains("133;B"));
        assert!(hook.contains("133;D;"));
        assert!(hook.contains("cmdline_url="));
        assert!(hook.contains("__tethra_enclose"));
        assert!(hook.contains("$Host.UI.ReadLine()"));
        assert!(hook.contains("Get-Module -Name PSReadLine"));
        assert!(hook.contains("function global:prompt"));
        // The directory is read from .git, not by starting git.
        assert!(!hook.lines().any(|line| {
            let words = line.trim_start();
            words.starts_with("git ") || words.contains("| git ") || words.contains("& git ")
        }));
        let (before, _) = PWSH_BOOTSTRAP
            .split_once("$PROFILE.AllUsersAllHosts")
            .expect("profiles");
        assert!(before.contains("Remove-Item Env:TETHRA_MARK_KEY"));
    }

    /// The same command, exit status and directory, whether bash or PowerShell
    /// sent the marks. Only the shell's name differs.
    #[test]
    fn powershell_marks_match_bash_for_the_same_command() {
        use crate::terminal::{ShellMark, ShellMarkParser};

        let key = "000102030405060708090a0b0c0d0e0f";
        let stream = |shell: &str| {
            let osc = |body: &str| format!("\u{1b}]{body}\u{7}");
            let k = format!(";k={key}");
            let enclose = |letter: &str, content: &str| {
                let n = format!("{:06}", content.len());
                osc(&format!("133;{letter}{k};n={n}{k};{content}{k}"))
            };
            let url = "file://rig/home/rig";
            format!(
                "{cwd}{branch}{start}{report}PS> {begin}{command}one\r\n{end}",
                cwd = osc(&format!("7;{url}")),
                branch = enclose("G", &format!(";cwd={url}")),
                start = osc(&format!("133;A;v=2;sh={shell};bp=0{k}")),
                report = osc(&format!("7701;I;v=1;s={shell};c=0;esc=0{k}")),
                begin = osc(&format!("133;B{k}")),
                command = enclose("C", "cmdline_url=echo%20one"),
                end = osc(&format!("133;D;0{k}")),
            )
        };
        let read = |shell: &str| {
            let mut parser = ShellMarkParser::with_key(crate::terminal::MarkKey::from_hex(key));
            parser.push(stream(shell).as_bytes())
        };
        let bash = read("bash");
        let pwsh = read("pwsh");
        let kind = |mark: &ShellMark| match mark {
            ShellMark::PromptStart { .. } => "A",
            ShellMark::CommandStart { .. } => "B",
            ShellMark::OutputStart { .. } => "C",
            ShellMark::CommandEnd { .. } => "D",
            ShellMark::Cwd { .. } => "cwd",
            ShellMark::Branch { .. } => "branch",
            ShellMark::LineReport { .. } => "line",
        };
        let kinds = |marks: &[ShellMark]| marks.iter().map(kind).collect::<Vec<_>>();
        assert_eq!(kinds(&bash), kinds(&pwsh));
        let command = |marks: &[ShellMark]| {
            marks.iter().find_map(|mark| match mark {
                ShellMark::OutputStart {
                    command: Some(command),
                } => Some(command.text.clone()),
                _ => None,
            })
        };
        assert_eq!(command(&bash).as_deref(), Some("echo one"));
        assert_eq!(command(&bash), command(&pwsh));
        let exit = |marks: &[ShellMark]| {
            marks.iter().find_map(|mark| match mark {
                ShellMark::CommandEnd { exit_code } => Some(*exit_code),
                _ => None,
            })
        };
        assert_eq!(exit(&bash), Some(Some(0)));
        assert_eq!(exit(&bash), exit(&pwsh));
        let shell_of = |marks: &[ShellMark]| {
            marks.iter().find_map(|mark| match mark {
                ShellMark::PromptStart {
                    integration: Some(integration),
                } => Some(integration.shell.clone()),
                _ => None,
            })
        };
        assert_eq!(shell_of(&bash).as_deref(), Some("bash"));
        assert_eq!(shell_of(&pwsh).as_deref(), Some("pwsh"));
    }

    #[test]
    fn a_shell_with_no_hook_is_named_and_one_with_a_hook_is_not() {
        assert_eq!(
            super::hook_for_program(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            Some(HookShell::PowerShell)
        );
        assert_eq!(
            super::hook_for_program("/usr/bin/pwsh"),
            Some(HookShell::PowerShell)
        );
        assert_eq!(super::hook_for_program("/bin/zsh"), Some(HookShell::Zsh));
        assert_eq!(super::hook_for_program("/bin/bash"), Some(HookShell::Bash));
        assert_eq!(super::plain_shell_name("pwsh.exe"), None);
        assert_eq!(
            super::plain_shell_name(r"C:\Windows\System32\cmd.exe"),
            Some("cmd")
        );
        assert_eq!(super::plain_shell_name("/usr/bin/fish"), Some("fish"));
        assert_eq!(super::plain_shell_name("/bin/dash"), Some("sh"));
        assert_eq!(super::plain_shell_name("/usr/local/bin/nu"), Some("nu"));
        assert_eq!(super::plain_shell_name("/opt/bin/elvish"), Some("other"));
    }

    /// A real pwsh or Windows PowerShell, when one is installed. The profile
    /// it is given must not see the key, and its prompt text stays in the
    /// prompt the hook returns.
    #[test]
    fn powershell_hook_marks_a_command_and_hides_the_key() {
        let programs = pwsh_programs();
        if programs.is_empty() {
            assert!(
                std::env::var_os("TETHRA_REQUIRE_PWSH").is_none(),
                "pwsh is not installed and TETHRA_REQUIRE_PWSH is set"
            );
            eprintln!("skipped: pwsh is not installed");
            return;
        }
        for program in programs {
            powershell_session(&program);
        }
    }

    /// `emulate -L` outside a function switches `localoptions` on for the
    /// whole session, and zsh then undoes every option a function of the
    /// user's sets.
    #[test]
    fn options_are_changed_inside_a_function_only() {
        for line in ZSH_BOOTSTRAP_ZSHENV.lines() {
            let words = line.trim_start();
            if words.starts_with("builtin emulate") || words.starts_with("builtin setopt") {
                assert!(line.starts_with("    "), "{line}");
            } else if !words.starts_with('#') {
                assert!(
                    !line.contains("emulate") && !line.contains("setopt"),
                    "{line}"
                );
            }
        }
    }

    fn pwsh_programs() -> Vec<std::path::PathBuf> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut found = Vec::new();
        for name in ["pwsh", "pwsh.exe", "powershell", "powershell.exe"] {
            let Some(program) = std::env::split_paths(&path)
                .map(|dir| dir.join(name))
                .find(|candidate| candidate.is_file())
            else {
                continue;
            };
            if !found.contains(&program) {
                found.push(program);
            }
        }
        found
    }

    fn powershell_session(program: &std::path::Path) {
        use std::fs;
        use std::process::Command;

        use crate::terminal::{MarkKey, ShellMark, ShellMarkParser};

        const KEY: &str = "000102030405060708090a0b0c0d0e0f";
        const FULL: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

        let root = std::env::temp_dir().join(format!(
            "tethra-pwsh-{}-{}",
            std::process::id(),
            program
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("sh")
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("temp dir");
        let hook = root.join("tethra.ps1");
        let boot = root.join("bootstrap.ps1");
        let profile = root.join("profile.ps1");
        fs::write(&hook, super::PWSH_INTEGRATION).expect("hook");
        fs::write(&boot, super::PWSH_BOOTSTRAP).expect("bootstrap");
        fs::write(
            &profile,
            "if ($env:TETHRA_MARK_KEY) { function prompt { 'LEAKED> ' } } \
         else { function prompt { if (-not $?) { 'FAILED> ' } else { 'CUSTOM> ' } } }\n",
        )
        .expect("profile");

        let command = format!(
            ". {boot}; if ($env:TETHRA_MARK_KEY) {{ throw 'KEY_STILL_SET' }}; \
         $p1 = [string](prompt); [Console]::Out.Write($p1); \
         __tethra_ran 'echo one'; $global:LASTEXITCODE = 4; \
         Write-Error 'x' -ErrorAction Ignore; \
         $p2 = [string](prompt); [Console]::Out.Write($p2); \
         if ((${{function:PSConsoleHostReadLine}}).ToString() -notmatch '__tethra_ran') {{ throw 'READLINE_NOT_WRAPPED' }}",
            boot = super::ps_single_quote(&boot.display().to_string()),
        );
        let done = Command::new(program)
            .args(["-NoProfile", "-Command", &command])
            .current_dir(&root)
            .env("HOME", &root)
            .env("USERPROFILE", &root)
            .env("TETHRA_MARK_KEY", FULL)
            .env("TETHRA_PWSH_HOOK", &hook)
            .env("TETHRA_PROMPT_ROW", "0")
            .env("TETHRA_PWSH_ONLY_PROFILE", &profile)
            .env("TETHRA_PWSH_NO_READLINE", "1")
            .output()
            .expect("run powershell");
        let stdout = String::from_utf8_lossy(&done.stdout);
        let stderr = String::from_utf8_lossy(&done.stderr);
        assert!(
            done.status.success(),
            "{program:?} status {:?}\n{stdout}\n{stderr}",
            done.status.code()
        );
        assert!(stdout.contains("CUSTOM> "), "{program:?}\n{stdout}");
        assert!(
            stdout.contains("FAILED> "),
            "the prompt did not see the failed command\n{program:?}\n{stdout}"
        );
        assert!(!stdout.contains("LEAKED"), "{program:?}\n{stdout}");
        assert!(!stdout.contains(FULL), "the whole secret is in the output");

        let key = MarkKey::from_hex(KEY).expect("key");
        let mut parser = ShellMarkParser::with_key(Some(key));
        let marks = parser.push(stdout.as_bytes());
        let shell = marks.iter().find_map(|mark| match mark {
            ShellMark::PromptStart {
                integration: Some(integration),
            } => Some(integration.shell.clone()),
            _ => None,
        });
        assert_eq!(shell.as_deref(), Some(shell_name(program)), "{program:?}");
        assert!(marks.iter().any(|mark| matches!(
            mark,
            ShellMark::OutputStart {
                command: Some(command),
            } if command.text == "echo one" && !command.truncated
        )));
        assert!(
            marks
                .iter()
                .any(|mark| matches!(mark, ShellMark::CommandEnd { exit_code: Some(4) }))
        );
        assert!(marks.iter().any(|mark| matches!(
            mark,
            ShellMark::Cwd { verified: true, path, .. } if path.contains("tethra-pwsh-")
        )));
        let _ = fs::remove_dir_all(&root);
    }

    fn shell_name(program: &std::path::Path) -> &'static str {
        let name = program
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if name.contains("powershell") {
            "powershell"
        } else {
            "pwsh"
        }
    }
}
