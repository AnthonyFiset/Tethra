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
    }
}

/// Each start-up file behind the hook it loads.
const START_UP_FILES: [(&str, &str); 4] = [
    ("tethra.zsh", ZSH_INTEGRATION),
    (".zshenv", ZSH_BOOTSTRAP_ZSHENV),
    ("tethra.bash", BASH_INTEGRATION),
    ("bashrc", BASH_BOOTSTRAP_RCFILE),
];

/// `.zshenv` of the app's directory, here or on a host.
pub(super) const ZSH_BOOTSTRAP_ZSHENV: &str = include_str!("hooks/zshenv");

/// The file bash reads in place of `~/.bashrc`, here or on a host.
pub(super) const BASH_BOOTSTRAP_RCFILE: &str = include_str!("hooks/bashrc");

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
        ] {
            // A Windows checkout may store the file with CR LF. The bytes the
            // shell is given are LF; the check is of the text, not the ends.
            let startup = startup.replace("\r\n", "\n");
            let (before, _) = startup.split_once(first_file).expect("reads a file");
            let taken: Vec<&str> = before
                .lines()
                .filter_map(|line| line.strip_prefix("unset "))
                .flat_map(str::split_whitespace)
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
}
