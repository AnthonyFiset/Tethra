//! The attaching client, and only that.
//!
//! The line that starts the server (`tmux -u -L tethra -f … new-session`) is
//! the shell's process. `-CC` on it would make the shell a control client and
//! the tab would never get a prompt. Only `exec tmux …`, the process whose
//! stdout is the tab, changes.

/// `exec tmux -u -L tethra` clients become `tmux -u -CC`. Anything else, including
/// a script that is not a Tethra wrapper, is left as it is. Applying this twice
/// does not add a second `-CC`.
pub fn with_control_client(script: &str) -> String {
    const PAIRS: &[(&str, &str)] = &[
        (
            "exec tmux -u -L tethra -f /dev/null new-session -A -s ",
            "exec tmux -u -CC -L tethra -f /dev/null new-session -A -s ",
        ),
        (
            "exec tmux -u -L tethra new-session -A -s ",
            "exec tmux -u -CC -L tethra new-session -A -s ",
        ),
        (
            "exec tmux -u -L tethra attach-session -t ",
            "exec tmux -u -CC -L tethra attach-session -t ",
        ),
    ];
    let mut out = script.to_string();
    for (from, to) in PAIRS {
        out = out.replace(from, to);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::{ssh_persistent_plain_script, ssh_persistent_wrapper_script};

    #[test]
    fn the_attaching_client_is_control_mode_and_the_server_is_not() {
        for script in [
            ssh_persistent_wrapper_script("tethra-test1"),
            ssh_persistent_plain_script("tethra-test1"),
        ] {
            assert!(!script.contains("-CC"), "the fallback client gained -CC");
            let control = with_control_client(&script);
            assert!(control.contains("exec tmux -u -CC -L tethra "));
            assert!(!control.contains("exec tmux -u -L tethra "));
            assert!(
                control.contains("tmux -u -L tethra -f "),
                "the process that starts the server must not be a control client"
            );
            assert!(!control.contains("-CC -CC"));
            assert_eq!(with_control_client(&control), control);
        }
    }

    #[test]
    fn a_script_without_that_client_is_unchanged() {
        let script = "echo exec tmux\n";
        assert_eq!(with_control_client(script), script);
    }
}
