//! The text that starts a project's agent, in a file on the machine where the
//! shell of its tab runs. The app types one short line that reads the file: a
//! terminal can damage a long text that is typed into a shell that starts.

use std::path::PathBuf;

use serde::Serialize;
use ssh_client_core::agents;
use tauri::State;
use ts_rs::TS;

use crate::session_cmds::{ensure_unlocked, host_error};
use crate::{AppState, parse_uuid};

/// A file that a shell can read, with the name of that shell.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct LaunchFileDto {
    /// Absolute path on the machine of the project.
    path: String,
    /// The shell of a new tab there (`zsh`); `null` where a host did not say.
    shell: Option<String>,
}

/// Puts `script` into a private file on the machine of the project. The file
/// removes itself when it is read, and is gone after a minute if nobody does.
/// The script holds no secret: it names the file that has the keys. `shell` is
/// the program the user has set for terminals on this machine, if any.
#[tauri::command]
pub async fn write_launch_script(
    state: State<'_, AppState>,
    project_id: String,
    script: String,
    shell: Option<String>,
) -> Result<LaunchFileDto, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&project_id, "project")?;
    let file = agents::write_launch_script(&state.repo, &state.manager, id, &script)
        .await
        .map_err(host_error)?;
    let shell = match file.on_host {
        true => file.shell,
        false => {
            let default = state.local_pty.default_shell().map(|spec| spec.program);
            local_shell_name(shell, default)
        }
    };
    Ok(LaunchFileDto {
        path: file.path,
        shell,
    })
}

/// Name of the shell that `open_local_terminal` starts.
fn local_shell_name(chosen: Option<String>, default: Option<PathBuf>) -> Option<String> {
    let program = chosen
        .filter(|program| !program.trim().is_empty())
        .map(PathBuf::from)
        .or(default)?;
    Some(program.file_name()?.to_string_lossy().into_owned())
}

/// Removes the files of a launch that does not happen, keys included. A path
/// that is not of a file this app has made is left alone. Not refused while
/// the vault is locked: a lock is one reason why a launch does not happen. A
/// file on a host is out of reach then, and the host removes it by itself.
#[tauri::command]
pub async fn discard_launch_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<(), String> {
    agents::discard_launch_files(&state.manager, &paths).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_set_for_terminals_is_the_one_that_reads_the_file() {
        let name = |chosen: Option<&str>| {
            local_shell_name(chosen.map(Into::into), Some("/bin/zsh".into()))
        };
        assert_eq!(
            name(Some("/opt/homebrew/bin/fish")).as_deref(),
            Some("fish")
        );
        assert_eq!(name(Some("bash")).as_deref(), Some("bash"));
        for none in [None, Some(""), Some("  ")] {
            assert_eq!(name(none).as_deref(), Some("zsh"));
        }
        assert_eq!(local_shell_name(None, None), None);
    }
}
