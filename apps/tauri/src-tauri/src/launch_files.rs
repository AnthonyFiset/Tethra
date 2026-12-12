//! The text that starts a project's agent, in a file on the machine where the
//! shell of its tab runs. The app types one short line that reads the file: a
//! terminal can damage a long text that is typed into a shell that starts.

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
/// The script holds no secret: it names the file that has the keys.
#[tauri::command]
pub async fn write_launch_script(
    state: State<'_, AppState>,
    project_id: String,
    script: String,
) -> Result<LaunchFileDto, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&project_id, "project")?;
    let file = agents::write_launch_script(&state.repo, &state.manager, id, &script)
        .await
        .map_err(host_error)?;
    let shell = match file.on_host {
        true => file.shell,
        // The one `open_local_terminal` starts.
        false => state.local_pty.default_shell().and_then(|spec| {
            let name = spec.program.file_name()?;
            Some(name.to_string_lossy().into_owned())
        }),
    };
    Ok(LaunchFileDto {
        path: file.path,
        shell,
    })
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
