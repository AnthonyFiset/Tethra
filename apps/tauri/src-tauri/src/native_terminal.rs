//! Safe Tauri glue for the native macOS Metal GPU terminal engine.
//!
//! All AppKit / Metal / CoreText `unsafe` lives inside `crates/terminal-metal`;
//! this module stays 100% `#![forbid(unsafe_code)]`.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ssh_client_core::model::PtySize;
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use terminal_metal::{
    ClipboardNotice, NativeTerminalAction, NativeTerminalConfig, NativeTerminalEvent,
    NativeTerminalManager, PasteOutcome, PasteReason, TerminalRect,
};
use tokio::sync::{Mutex, mpsc};
use ts_rs::TS;
use uuid::Uuid;

use crate::{AppState, LocalSessions, Sessions, parse_uuid};

/// Serialized per-session write channels so keystrokes / pastes from the
/// AppKit view reach SSH/local PTYs strictly in order with zero JS IPC hops.
type InputDispatchMap = Arc<Mutex<HashMap<Uuid, mpsc::UnboundedSender<Vec<u8>>>>>;

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct NativeSearchResultDto {
    pub active_index: usize,
    pub total: usize,
}

/// Why a paste is held until the user has agreed to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativePasteReasonDto {
    /// The receiver would run each line as it arrives.
    Multiline,
    /// Control codes were taken out of text bound for such a receiver.
    ControlsRemoved,
    /// Such a receiver would take a TAB in the text as the Tab key.
    Tab,
    /// The text is larger than a paste goes through unasked.
    Large,
}

impl From<PasteReason> for NativePasteReasonDto {
    fn from(reason: PasteReason) -> Self {
        match reason {
            PasteReason::Multiline => Self::Multiline,
            PasteReason::ControlsRemoved => Self::ControlsRemoved,
            PasteReason::Tab => Self::Tab,
            PasteReason::Large => Self::Large,
        }
    }
}

impl From<NativePasteReasonDto> for PasteReason {
    fn from(reason: NativePasteReasonDto) -> Self {
        match reason {
            NativePasteReasonDto::Multiline => Self::Multiline,
            NativePasteReasonDto::ControlsRemoved => Self::ControlsRemoved,
            NativePasteReasonDto::Tab => Self::Tab,
            NativePasteReasonDto::Large => Self::Large,
        }
    }
}

/// What became of a paste into a native terminal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativePasteOutcomeDto {
    /// Written to the terminal.
    Sent { bytes: usize },
    /// Nothing was written: the user has to agree first. `text` is what
    /// would be written, with LF line ends: what they are shown and what is
    /// pasted when they agree. `lines` and `bytes` are its own.
    NeedsConfirm {
        text: String,
        lines: usize,
        bytes: usize,
        removed: usize,
        reasons: Vec<NativePasteReasonDto>,
    },
    /// Nothing was left to paste.
    Empty,
    /// Refused: larger than a paste may be.
    TooLarge { bytes: usize },
    /// The native engine has no such session.
    NoSession,
}

impl From<PasteOutcome> for NativePasteOutcomeDto {
    fn from(outcome: PasteOutcome) -> Self {
        match outcome {
            PasteOutcome::Sent { bytes } => Self::Sent { bytes },
            PasteOutcome::NeedsConfirm {
                text,
                lines,
                removed,
                reasons,
            } => Self::NeedsConfirm {
                bytes: text.len(),
                text,
                lines,
                removed,
                reasons: reasons.into_iter().map(Into::into).collect(),
            },
            PasteOutcome::Empty => Self::Empty,
            PasteOutcome::TooLarge { bytes } => Self::TooLarge { bytes },
            PasteOutcome::NoSession => Self::NoSession,
        }
    }
}

/// What a program in a native terminal did with the clipboard through OSC 52,
/// or tried to. It carries sizes and never the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativeClipboardNoticeDto {
    /// Text was put on the clipboard. `chars` counts characters, as the
    /// notice of the xterm.js terminal does: an emoji is one, not the two
    /// units of a string's `length`.
    Written { chars: usize, bytes: usize },
    /// A write was refused: the setting lets programs do nothing with the
    /// clipboard.
    WriteRefused { bytes: usize },
    /// A write was refused: it was larger than 1 MiB.
    WriteTooLarge { bytes: usize },
    /// A write was allowed, but the system did not carry it out.
    WriteFailed { bytes: usize },
    /// The clipboard was read, which the setting allows.
    Read { bytes: usize },
    /// A read was answered with nothing: the clipboard held more than 1 MiB.
    ReadTooLarge { bytes: usize },
    /// A read was refused. The program got no answer.
    ReadRefused,
}

impl From<ClipboardNotice> for NativeClipboardNoticeDto {
    fn from(notice: ClipboardNotice) -> Self {
        match notice {
            ClipboardNotice::Written { chars, bytes } => Self::Written { chars, bytes },
            ClipboardNotice::WriteRefused { bytes } => Self::WriteRefused { bytes },
            ClipboardNotice::WriteTooLarge { bytes } => Self::WriteTooLarge { bytes },
            ClipboardNotice::WriteFailed { bytes } => Self::WriteFailed { bytes },
            ClipboardNotice::Read { bytes } => Self::Read { bytes },
            ClipboardNotice::ReadTooLarge { bytes } => Self::ReadTooLarge { bytes },
            ClipboardNotice::ReadRefused => Self::ReadRefused,
        }
    }
}

/// What the UI is told about a native terminal. Fields are camelCase on the
/// wire, like every other payload the UI reads: it finds the pane an event is
/// for by `sessionId`.
#[derive(Clone, Debug, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
enum NativeUiEvent {
    Focused {
        session_id: String,
    },
    Blurred {
        session_id: String,
    },
    Resized {
        session_id: String,
        cols: u32,
        rows: u32,
    },
    Cwd {
        session_id: String,
        cwd: String,
    },
    GitBranch {
        session_id: String,
        branch: String,
    },
    Action {
        session_id: String,
        action: NativeTerminalAction,
    },
    /// The session's view stopped drawing; its terminal state is intact.
    RenderFault {
        session_id: String,
    },
    /// A program used the clipboard, or was refused.
    Clipboard {
        session_id: String,
        notice: NativeClipboardNoticeDto,
    },
}

pub fn build_manager(
    app: AppHandle,
    sessions: Sessions,
    local_sessions: LocalSessions,
) -> Arc<NativeTerminalManager> {
    let input_queues: InputDispatchMap = Arc::new(Mutex::new(HashMap::new()));

    NativeTerminalManager::new(move |event| match event {
        NativeTerminalEvent::Input { session_id, data } => {
            let queues = Arc::clone(&input_queues);
            let sessions = Arc::clone(&sessions);
            let local_sessions = Arc::clone(&local_sessions);
            tauri::async_runtime::spawn(async move {
                let tx = {
                    let mut map = queues.lock().await;
                    if let Some(existing) = map.get(&session_id)
                        && !existing.is_closed()
                    {
                        existing.clone()
                    } else {
                        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
                        let s_ssh = Arc::clone(&sessions);
                        let s_local = Arc::clone(&local_sessions);
                        let q_cleanup = Arc::clone(&queues);
                        tauri::async_runtime::spawn(async move {
                            while let Some(chunk) = rx.recv().await {
                                let wrote_ssh = {
                                    let mut guard = s_ssh.lock().await;
                                    if let Some(handle) = guard.get_mut(&session_id) {
                                        let _ = handle.write(&chunk).await;
                                        true
                                    } else {
                                        false
                                    }
                                };
                                if !wrote_ssh {
                                    let mut guard = s_local.lock().await;
                                    if let Some(handle) = guard.get_mut(&session_id) {
                                        let _ = handle.write(&chunk);
                                    } else {
                                        break;
                                    }
                                }
                            }
                            q_cleanup.lock().await.remove(&session_id);
                        });
                        map.insert(session_id, tx.clone());
                        tx
                    }
                };
                let _ = tx.send(data);
            });
        }
        NativeTerminalEvent::Resize {
            session_id,
            cols,
            rows,
        } => {
            let sessions = Arc::clone(&sessions);
            let local_sessions = Arc::clone(&local_sessions);
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                let resized_ssh = {
                    let mut guard = sessions.lock().await;
                    if let Some(handle) = guard.get_mut(&session_id) {
                        let _ = handle.resize(PtySize::new(cols, rows)).await;
                        true
                    } else {
                        false
                    }
                };
                if !resized_ssh {
                    let mut guard = local_sessions.lock().await;
                    if let Some(handle) = guard.get_mut(&session_id) {
                        let _ = handle.resize(platform::PtySize::new(cols, rows));
                    }
                }
                let _ = app_clone.emit(
                    "native-terminal-event",
                    NativeUiEvent::Resized {
                        session_id: session_id.to_string(),
                        cols,
                        rows,
                    },
                );
            });
        }
        NativeTerminalEvent::Focused { session_id } => {
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::Focused {
                    session_id: session_id.to_string(),
                },
            );
        }
        NativeTerminalEvent::Blurred { session_id } => {
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::Blurred {
                    session_id: session_id.to_string(),
                },
            );
        }
        NativeTerminalEvent::Cwd { session_id, cwd } => {
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::Cwd {
                    session_id: session_id.to_string(),
                    cwd,
                },
            );
        }
        NativeTerminalEvent::GitBranch { session_id, branch } => {
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::GitBranch {
                    session_id: session_id.to_string(),
                    branch,
                },
            );
        }
        NativeTerminalEvent::Clipboard { session_id, notice } => {
            // The clipboard itself is the engine's business. The UI is told,
            // so that the user can be.
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::Clipboard {
                    session_id: session_id.to_string(),
                    notice: notice.into(),
                },
            );
        }
        NativeTerminalEvent::Action { session_id, action } => {
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::Action {
                    session_id: session_id.to_string(),
                    action,
                },
            );
        }
        NativeTerminalEvent::RenderFault { session_id } => {
            tracing::error!(
                %session_id,
                "the native terminal view stopped drawing after repeated render failures"
            );
            let _ = app.emit(
                "native-terminal-event",
                NativeUiEvent::RenderFault {
                    session_id: session_id.to_string(),
                },
            );
        }
    })
}

#[tauri::command]
pub fn native_terminal_available() -> bool {
    terminal_metal::is_available()
}

#[tauri::command]
pub fn native_terminal_attach(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    rect: TerminalRect,
    visible: bool,
) -> Result<(u32, u32), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    #[cfg(target_os = "macos")]
    let ns_window_ptr = window
        .ns_window()
        .map_err(|e| format!("failed to get NSWindow handle: {e}"))?
        as usize;
    #[cfg(not(target_os = "macos"))]
    let ns_window_ptr = {
        let _ = window;
        0usize
    };
    state
        .native_terminal
        .attach_to_window(session_id, ns_window_ptr, rect, visible)
}

#[tauri::command]
pub fn native_terminal_set_frame(
    state: State<'_, AppState>,
    session_id: String,
    rect: TerminalRect,
    visible: bool,
) -> Result<(u32, u32), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.set_frame(session_id, rect, visible)
}

/// Shows or hides one session's native view without giving it a frame. A
/// pane that is leaving the page has no frame to report, so it is hidden
/// this way and its grid and scrollback are left alone.
#[tauri::command]
pub fn native_terminal_set_visible(
    state: State<'_, AppState>,
    session_id: String,
    visible: bool,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.set_visible(session_id, visible);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_set_all_hidden(
    state: State<'_, AppState>,
    hidden: bool,
) -> Result<(), String> {
    state.native_terminal.set_all_hidden(hidden);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_focus(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.focus(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_update_config(
    state: State<'_, AppState>,
    config: NativeTerminalConfig,
) -> Result<(), String> {
    state.native_terminal.update_config(config);
    Ok(())
}

/// Pastes `text`, or the clipboard when there is none, into a native
/// terminal. A paste the user has to agree to is not written: the answer
/// carries the cleaned text and the reasons, and the caller asks and then
/// calls again with that text and the reasons agreed to in `confirmed`.
#[tauri::command]
pub fn native_terminal_paste(
    state: State<'_, AppState>,
    session_id: String,
    text: Option<String>,
    confirmed: Option<Vec<NativePasteReasonDto>>,
) -> Result<NativePasteOutcomeDto, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    let confirmed: Vec<PasteReason> = confirmed
        .unwrap_or_default()
        .into_iter()
        .map(Into::into)
        .collect();
    Ok(state
        .native_terminal
        .paste_text(session_id, text.as_deref().unwrap_or(""), &confirmed)
        .into())
}

#[tauri::command]
pub fn native_terminal_get_selection(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.get_selection(session_id))
}

#[tauri::command]
pub fn native_terminal_copy_selection(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.copy_selection(session_id))
}

#[tauri::command]
pub fn native_terminal_clear(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.clear(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_reset(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.reset(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_search(
    state: State<'_, AppState>,
    session_id: String,
    query: String,
    case_sensitive: bool,
    forward: bool,
) -> Result<NativeSearchResultDto, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    let (active_index, total) =
        state
            .native_terminal
            .search(session_id, &query, case_sensitive, forward);
    Ok(NativeSearchResultDto {
        active_index,
        total,
    })
}

#[tauri::command]
pub fn native_terminal_clear_search(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.clear_search(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_recent_text(
    state: State<'_, AppState>,
    session_id: String,
    max_lines: usize,
) -> Result<String, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.recent_text(session_id, max_lines))
}

#[tauri::command]
pub fn native_terminal_dispose(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.dispose_session(session_id);
    Ok(())
}

#[cfg(test)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    NativeSearchResultDto::export_all(cfg).unwrap();
    NativePasteOutcomeDto::export_all(cfg).unwrap();
    NativeClipboardNoticeDto::export_all(cfg).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_paste_tells_the_ui_what_to_ask() {
        let held = NativePasteOutcomeDto::from(PasteOutcome::NeedsConfirm {
            text: "id\t\nwhoami".into(),
            lines: 2,
            removed: 1,
            reasons: vec![
                PasteReason::Multiline,
                PasteReason::ControlsRemoved,
                PasteReason::Tab,
            ],
        });
        assert_eq!(
            serde_json::to_value(&held).unwrap(),
            serde_json::json!({
                "kind": "needsConfirm",
                "text": "id\t\nwhoami",
                "lines": 2,
                "bytes": 10,
                "removed": 1,
                "reasons": ["multiline", "controlsRemoved", "tab"],
            })
        );
        assert_eq!(
            serde_json::to_value(NativePasteOutcomeDto::from(PasteOutcome::Sent { bytes: 7 }))
                .unwrap(),
            serde_json::json!({ "kind": "sent", "bytes": 7 })
        );
        assert_eq!(
            serde_json::to_value(NativePasteOutcomeDto::from(PasteOutcome::NoSession)).unwrap(),
            serde_json::json!({ "kind": "noSession" })
        );

        // The reasons come back in the same words when the user has agreed.
        let agreed: Vec<NativePasteReasonDto> =
            serde_json::from_str(r#"["multiline","controlsRemoved","tab","large"]"#).unwrap();
        let agreed: Vec<PasteReason> = agreed.into_iter().map(Into::into).collect();
        assert_eq!(
            agreed,
            [
                PasteReason::Multiline,
                PasteReason::ControlsRemoved,
                PasteReason::Tab,
                PasteReason::Large
            ]
        );
    }

    #[test]
    fn an_event_names_its_session_the_way_the_ui_reads_it() {
        // The UI reads `sessionId` off every event to find the pane it is for.
        let events = [
            (
                NativeUiEvent::Focused {
                    session_id: "s-1".into(),
                },
                serde_json::json!({ "kind": "focused", "sessionId": "s-1" }),
            ),
            (
                NativeUiEvent::Resized {
                    session_id: "s-1".into(),
                    cols: 80,
                    rows: 24,
                },
                serde_json::json!({ "kind": "resized", "sessionId": "s-1", "cols": 80, "rows": 24 }),
            ),
            (
                NativeUiEvent::GitBranch {
                    session_id: "s-1".into(),
                    branch: "main".into(),
                },
                serde_json::json!({ "kind": "gitBranch", "sessionId": "s-1", "branch": "main" }),
            ),
            (
                NativeUiEvent::Action {
                    session_id: "s-1".into(),
                    action: NativeTerminalAction::Paste,
                },
                serde_json::json!({
                    "kind": "action",
                    "sessionId": "s-1",
                    "action": { "kind": "paste" },
                }),
            ),
        ];
        for (event, expected) in events {
            assert_eq!(serde_json::to_value(&event).unwrap(), expected);
        }
    }

    #[test]
    fn a_clipboard_notice_tells_the_ui_sizes_and_no_text() {
        let notices = [
            (
                ClipboardNotice::Written { chars: 3, bytes: 6 },
                serde_json::json!({ "kind": "written", "chars": 3, "bytes": 6 }),
            ),
            (
                ClipboardNotice::WriteRefused { bytes: 5 },
                serde_json::json!({ "kind": "writeRefused", "bytes": 5 }),
            ),
            (
                ClipboardNotice::WriteTooLarge { bytes: 10_000_000 },
                serde_json::json!({ "kind": "writeTooLarge", "bytes": 10_000_000 }),
            ),
            (
                ClipboardNotice::WriteFailed { bytes: 4 },
                serde_json::json!({ "kind": "writeFailed", "bytes": 4 }),
            ),
            (
                ClipboardNotice::Read { bytes: 7 },
                serde_json::json!({ "kind": "read", "bytes": 7 }),
            ),
            (
                ClipboardNotice::ReadTooLarge { bytes: 2_000_000 },
                serde_json::json!({ "kind": "readTooLarge", "bytes": 2_000_000 }),
            ),
            (
                ClipboardNotice::ReadRefused,
                serde_json::json!({ "kind": "readRefused" }),
            ),
        ];
        for (notice, expected) in notices {
            let event = NativeUiEvent::Clipboard {
                session_id: "s-1".into(),
                notice: notice.into(),
            };
            assert_eq!(
                serde_json::to_value(&event).unwrap(),
                serde_json::json!({ "kind": "clipboard", "sessionId": "s-1", "notice": expected })
            );
        }
    }

    #[test]
    fn a_config_from_an_older_ui_still_asks_about_several_lines() {
        let config: NativeTerminalConfig = serde_json::from_value(serde_json::json!({
            "fontFamily": "JetBrains Mono",
            "fontSize": 13.0,
            "lineHeight": 1.0,
            "cursorStyle": "bar",
            "cursorBlink": true,
            "scrollback": 10000,
            "copyOnSelect": false,
        }))
        .unwrap();
        assert!(config.confirm_multiline_paste);
        // And lets programs write the clipboard, not read it.
        assert_eq!(config.osc52, "write");
        let off: NativeTerminalConfig = serde_json::from_value(serde_json::json!({
            "fontFamily": "JetBrains Mono",
            "fontSize": 13.0,
            "lineHeight": 1.0,
            "cursorStyle": "bar",
            "cursorBlink": true,
            "scrollback": 10000,
            "copyOnSelect": false,
            "confirmMultilinePaste": false,
        }))
        .unwrap();
        assert!(!off.confirm_multiline_paste);
    }
}
