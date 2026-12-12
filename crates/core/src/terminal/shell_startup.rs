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
    /// content, in the order in which to write them. The shell executes them,
    /// so nobody but the user may be able to change them.
    pub files: Vec<(&'static str, &'static str)>,
    pub args: Vec<String>,
    /// What is for this shell and for nothing it starts. The first lines of
    /// the start-up file take it out of the environment again, before a file
    /// of the user's runs; a variable added here has to be added there.
    pub env: Vec<(String, String)>,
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
                files: vec![
                    ("tethra.zsh", ZSH_INTEGRATION),
                    (".zshenv", ZSH_BOOTSTRAP_ZSHENV),
                ],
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
                files: vec![
                    ("tethra.bash", BASH_INTEGRATION),
                    ("bashrc", BASH_BOOTSTRAP_RCFILE),
                ],
                args: vec!["--rcfile".into(), format!("{dir}/bashrc"), "-i".into()],
                env,
            }
        }
    }
}

/// `.zshenv` of the app's directory.
const ZSH_BOOTSTRAP_ZSHENV: &str = r#"# Tethra starts zsh with ZDOTDIR set to the directory of this file, so zsh
# reads it in place of the user's .zshenv. ZDOTDIR goes back to what it was at
# once: zsh then finds the user's other start-up files, the history and
# .zlogout by itself, where they are in any terminal.

# What the app hands to this shell alone. It leaves the environment here,
# before a file of the user's runs: neither those files nor any program this
# shell starts get to see it.
typeset -g __tethra_hookfile=${TETHRA_ZSH_HOOK-}
if (( ${+TETHRA_USER_ZDOTDIR} )); then
  export ZDOTDIR=$TETHRA_USER_ZDOTDIR
else
  unset ZDOTDIR
fi
unset TETHRA_ZSH_HOOK TETHRA_USER_ZDOTDIR
# The mark of a shell that has the hook. An app that was started from a tab
# has it from that tab, and it would keep the hook out of this shell.
unset TETHRA_SHELL_INTEGRATION

if [[ -o interactive && -n $__tethra_hookfile ]]; then
  # Loads the hook at the first prompt, when every start-up file has run.
  __tethra_boot() {
    local -i ec=$?
    # The hook is read as it was written, whatever the user's files have set.
    builtin emulate -L zsh
    builtin setopt no_aliases
    # A start-up file that edits a line (vared) runs what is due while it
    # waits for a key. That is too early; precmd_functions still has us.
    builtin zle && return ec
    local hookfile=$__tethra_hookfile
    local -i pending=${zsh_scheduled_events[(I)*:__tethra_boot]}
    (( pending )) && builtin sched -$pending
    precmd_functions=(${precmd_functions:#__tethra_boot})
    builtin unset __tethra_hookfile
    builtin unfunction __tethra_boot
    [[ -r $hookfile ]] || return ec
    builtin source "$hookfile"
    # The hook adds its functions behind those the user's files added. They
    # go in front: the end of a command is then reported also when a prompt
    # function of the user's is slow and gets interrupted.
    precmd_functions=(__tethra_precmd ${precmd_functions:#__tethra_precmd})
    preexec_functions=(__tethra_preexec ${preexec_functions:#__tethra_preexec})
    __tethra_precmd
    return ec
  }
  # Twice: a start-up file may assign precmd_functions. The event is left
  # then, which zsh runs after those functions and before the prompt.
  typeset -ga precmd_functions
  precmd_functions+=(__tethra_boot)
  zmodload zsh/sched 2>/dev/null && sched +0 __tethra_boot
else
  unset __tethra_hookfile
fi

# Last, and at the top level: what it declares has to be global, and zsh has
# to hear what it says about the files that follow (unsetopt rcs).
if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then
  source "${ZDOTDIR-$HOME}/.zshenv"
fi
"#;

/// The file bash reads in place of `~/.bashrc`.
const BASH_BOOTSTRAP_RCFILE: &str = r#"# Tethra starts bash with --rcfile naming this file. It reads what bash would
# have read by itself, in the same order, and loads the app's hook.

# What the app hands to this shell alone. It leaves the environment here,
# before a file of the user's runs: neither those files nor any program this
# shell starts get to see it.
__tethra_hookfile=${TETHRA_BASH_HOOK:-}
__tethra_login=${TETHRA_BASH_LOGIN:-}
unset TETHRA_BASH_HOOK TETHRA_BASH_LOGIN
# The mark of a shell that has the hook. An app that was started from a tab
# has it from that tab, and it would keep the hook out of this shell.
unset TETHRA_SHELL_INTEGRATION

# Loads the hook, once, without the user's aliases in its functions.
__tethra_load() {
  unset -f __tethra_load
  local aliases=
  shopt -q expand_aliases && aliases=1
  shopt -u expand_aliases
  [ -r "$__tethra_hookfile" ] && . "$__tethra_hookfile"
  [ -n "$aliases" ] && shopt -s expand_aliases
  unset __tethra_hookfile
}
# The hook binds a few keys. They go over the user's inputrc, which the first
# `bind` makes bash read and which a start-up file may name, and under the
# keys the start-up files bind themselves. So the hook is loaded before their
# first `bind`, and after all of them if they have none.
bind() {
  unset -f bind
  __tethra_load
  bind "$@"
}
# When the user's files have run. One of them may have replaced what the hook
# set, if it was loaded before that, so the hook sets it again. $__tethra_trap
# holds the command that sets the DEBUG trap those files left; afterwards it
# is the one that sets the hook's and theirs together.
__tethra_boot() {
  unset -f __tethra_boot
  unset __tethra_login
  if [ -n "${__tethra_hookfile+waiting}" ]; then
    # The user may have a function of that name by now.
    case $(declare -f bind) in *__tethra_load*) unset -f bind ;; esac
    __tethra_load
  fi
  declare -F __tethra_hook >/dev/null || return 0
  __tethra_hook
  local ours=$(trap -p DEBUG)
  case ${ours:+$__tethra_trap} in
    '' | *__tethra_*) ;;
    *) __tethra_trap=${ours%"' DEBUG"}$'\n'${__tethra_trap#"trap -- '"} ;;
  esac
}

if [ -n "$__tethra_login" ]; then
  # With an --rcfile bash is never a login shell: what one does is done here.
  # The trap does a little more than it should: it also runs when the tab is
  # closed, where a login shell leaves its logout file out.
  logout() { exit "$@"; }
  trap '[ -r ~/.bash_logout ] && . ~/.bash_logout' EXIT
  [ -r /etc/profile ] && . /etc/profile
  if [ -r ~/.bash_profile ]; then
    . ~/.bash_profile
  elif [ -r ~/.bash_login ]; then
    . ~/.bash_login
  elif [ -r ~/.profile ]; then
    . ~/.profile
  fi
elif [ -r ~/.bashrc ]; then
  . ~/.bashrc
fi
# Out here, because a function does not see the DEBUG trap it is called with,
# and bash 3.2 puts that one back when the function returns. The backslash
# keeps the user's aliases out.
__tethra_trap=$(\builtin trap -p DEBUG)
__tethra_boot
\builtin eval "$__tethra_trap"
\builtin unset __tethra_trap
"#;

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
        assert_eq!(
            plan.files,
            [
                ("tethra.zsh", ZSH_INTEGRATION),
                (".zshenv", ZSH_BOOTSTRAP_ZSHENV)
            ]
        );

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
            assert_eq!(
                plan.files,
                [
                    ("tethra.bash", BASH_INTEGRATION),
                    ("bashrc", BASH_BOOTSTRAP_RCFILE)
                ]
            );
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
            let (before, _) = startup.split_once(first_file).expect("reads a file");
            let taken: Vec<&str> = before
                .lines()
                .filter_map(|line| line.strip_prefix("unset "))
                .flat_map(str::split_whitespace)
                .collect();
            let plan = local_shell_plan(shell, "/private", Some("/theirs"), true);
            for (name, _) in &plan.env {
                // The variable zsh itself reads gets the user's value back.
                let back = name == "ZDOTDIR" && before.contains("\n  unset ZDOTDIR\n");
                assert!(back || taken.contains(&name.as_str()), "{shell:?}: {name}");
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
