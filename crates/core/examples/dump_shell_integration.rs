//! Prints a shell integration script exactly as the app would send it.
//!
//! Tools that record real shells read the script from here, so they always
//! run what this build ships and never copy it out of the source by pattern.
//!
//! ```text
//! dump_shell_integration zsh                    the zsh hook script
//! dump_shell_integration bash                   the bash hook script
//! dump_shell_integration pwsh                   the PowerShell hook script
//! dump_shell_integration local-zsh <dir>        how a local zsh tab starts, with its start-up
//!                                               files in <dir>: files, args and env as JSON
//! dump_shell_integration local-bash <dir>       the same for bash
//! dump_shell_integration local-pwsh <dir>       the same for PowerShell
//! dump_shell_integration ssh-default            the command an SSH session runs
//! dump_shell_integration ssh-zsh                the same, forcing zsh
//! dump_shell_integration ssh-bash               the same, forcing bash
//! dump_shell_integration ssh-persistent <name>  the command of a persistent (tmux) session
//! dump_shell_integration tmux-version           the version stamped on persistent sessions
//! ```
//!
//! The command for a host has a place for the key of its session. With
//! `--secret <64 hex digits>` as the last two arguments it is filled in, as
//! the app does when it opens the session; without them the place stays.

use std::io::Write;
use std::process::ExitCode;

use ssh_client_core::terminal::{
    BASH_INTEGRATION, HookShell, PWSH_HOOK, SessionSecret, TMUX_INTEGRATION_VERSION,
    ZSH_INTEGRATION, fill_mark_key, local_shell_plan, ssh_bash_wrapper_command,
    ssh_default_wrapper_command, ssh_persistent_wrapper_command, ssh_pwsh_wrapper_command,
    ssh_zsh_wrapper_command,
};

const USAGE: &str = "usage: dump_shell_integration \
zsh | bash | pwsh | local-zsh <dir> | local-bash <dir> | local-pwsh <dir> | ssh-default \
| ssh-zsh | ssh-bash | ssh-pwsh | ssh-persistent <name> | tmux-version  [--secret <hex>]";

/// What the app does to open a local tab: a login shell, and no `ZDOTDIR` of
/// the user's.
fn local_plan(shell: HookShell, dir: Option<&str>) -> Result<String, String> {
    let dir = dir.ok_or("a local tab needs a directory for its start-up files")?;
    let plan = local_shell_plan(shell, dir, None, true);
    let plan = serde_json::json!({ "files": plan.files, "args": plan.args, "env": plan.env });
    Ok(plan.to_string())
}

/// The script for one request. The single place that names the functions the
/// app calls, so a change to their arguments is made once here.
fn script_for(what: &str, argument: Option<&str>) -> Result<String, String> {
    match what {
        "zsh" => Ok(ZSH_INTEGRATION.to_string()),
        "bash" => Ok(BASH_INTEGRATION.to_string()),
        "pwsh" => Ok(PWSH_HOOK.to_string()),
        "local-zsh" => local_plan(HookShell::Zsh, argument),
        "local-bash" => local_plan(HookShell::Bash, argument),
        "local-pwsh" => local_plan(HookShell::PowerShell, argument),
        "ssh-default" => Ok(ssh_default_wrapper_command()),
        "ssh-zsh" => Ok(ssh_zsh_wrapper_command()),
        "ssh-bash" => Ok(ssh_bash_wrapper_command()),
        "ssh-pwsh" => Ok(ssh_pwsh_wrapper_command()),
        "ssh-persistent" => {
            let name = argument.ok_or("ssh-persistent needs a session name")?;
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
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut secret = None;
    if let Some(at) = args.iter().position(|arg| arg == "--secret") {
        secret = args
            .get(at + 1)
            .and_then(|hex| SessionSecret::from_hex(hex));
        if secret.is_none() || args.len() != at + 2 {
            eprintln!("dump_shell_integration: --secret takes 64 lower-case hex digits\n{USAGE}");
            return ExitCode::from(2);
        }
        args.truncate(at);
    }
    let Some(what) = args.first() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    match script_for(what, args.get(1).map(String::as_str)) {
        Ok(script) => {
            let script = match &secret {
                Some(secret) => fill_mark_key(&script, Some(secret)).to_string(),
                None => script,
            };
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
