//! Prints a shell integration script exactly as the app would send it.
//!
//! Tools that record real shells read the script from here, so they always
//! run what this build ships and never copy it out of the source by pattern.
//!
//! ```text
//! dump_shell_integration zsh                    the zsh hook script
//! dump_shell_integration bash                   the bash hook script
//! dump_shell_integration ssh-default            the command an SSH session runs
//! dump_shell_integration ssh-zsh                the same, forcing zsh
//! dump_shell_integration ssh-bash               the same, forcing bash
//! dump_shell_integration ssh-persistent <name>  the command of a persistent (tmux) session
//! dump_shell_integration tmux-version           the version stamped on persistent sessions
//! ```

use std::io::Write;
use std::process::ExitCode;

use ssh_client_core::terminal::{
    BASH_INTEGRATION, TMUX_INTEGRATION_VERSION, ZSH_INTEGRATION, ssh_bash_wrapper_command,
    ssh_default_wrapper_command, ssh_persistent_wrapper_command, ssh_zsh_wrapper_command,
};

const USAGE: &str = "usage: dump_shell_integration \
zsh | bash | ssh-default | ssh-zsh | ssh-bash | ssh-persistent <name> | tmux-version";

/// The script for one request. The single place that names the functions the
/// app calls, so a change to their arguments is made once here.
fn script_for(what: &str, session_name: Option<&str>) -> Result<String, String> {
    match what {
        "zsh" => Ok(ZSH_INTEGRATION.to_string()),
        "bash" => Ok(BASH_INTEGRATION.to_string()),
        "ssh-default" => Ok(ssh_default_wrapper_command()),
        "ssh-zsh" => Ok(ssh_zsh_wrapper_command()),
        "ssh-bash" => Ok(ssh_bash_wrapper_command()),
        "ssh-persistent" => {
            let name = session_name.ok_or("ssh-persistent needs a session name")?;
            let valid = !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            if !valid {
                return Err("session name: letters, digits, '-' and '_' only".to_string());
            }
            Ok(ssh_persistent_wrapper_command(name))
        }
        "tmux-version" => Ok(TMUX_INTEGRATION_VERSION.to_string()),
        other => Err(format!("unknown script '{other}'")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(what) = args.first() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    match script_for(what, args.get(1).map(String::as_str)) {
        Ok(script) => {
            // Bytes as they are: no added newline, so a hash of the output is a
            // hash of the script.
            let mut out = std::io::stdout().lock();
            if out
                .write_all(script.as_bytes())
                .and_then(|()| out.flush())
                .is_err()
            {
                return ExitCode::from(1);
            }
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("dump_shell_integration: {message}\n{USAGE}");
            ExitCode::from(2)
        }
    }
}
