//! Publish and receive cross-device agent alerts.
//!
//! Encryption stays in `core`. This module opens the socket or the event
//! stream and shows the native notification. The Web PubSub URL is a bearer
//! and is not logged.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::Utc;
use futures_util::StreamExt;
use serde::Deserialize;
use ssh_client_core::alerts::{
    AlertPrefs, AlertState, AlertWire, Notice, NoticeInput, SeenNonces, notice,
    open_with_alert_key, should_publish, vault_id_from_group,
};
use ssh_client_core::sync::AlertToken;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use uuid::Uuid;

use crate::AppState;

const HELD_MAX: usize = 16;

pub(crate) struct AlertRuntime {
    prefs: tokio::sync::Mutex<AlertPrefs>,
    seen: tokio::sync::Mutex<SeenNonces>,
    held: tokio::sync::Mutex<Vec<AlertWire>>,
    started: AtomicBool,
}

impl AlertRuntime {
    pub fn new() -> Self {
        Self {
            prefs: tokio::sync::Mutex::new(AlertPrefs {
                others: true,
                waiting: true,
                done: false,
                failed: true,
            }),
            seen: tokio::sync::Mutex::new(SeenNonces::default()),
            held: tokio::sync::Mutex::new(Vec::new()),
            started: AtomicBool::new(false),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertPrefDto {
    pub others: bool,
    pub waiting: bool,
    pub done: bool,
    pub failed: bool,
}

pub async fn set_prefs(state: &AppState, prefs: AlertPrefDto) {
    *state.alerts.prefs.lock().await = AlertPrefs {
        others: prefs.others,
        waiting: prefs.waiting,
        done: prefs.done,
        failed: prefs.failed,
    };
}

pub fn ensure_started(app: AppHandle) {
    let state = app.state::<AppState>();
    if state.alerts.started.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(err) = listen_once(&app).await {
                tracing::debug!(%err, "agent alert listen paused");
            }
            flush_held(&app).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
}

pub async fn publish(state: &AppState, running_session_id: Uuid, state_name: &str) {
    let Some(alert_state) = parse_state(state_name) else {
        return;
    };
    let prefs = *state.alerts.prefs.lock().await;
    let unlocked = state.repo.vault().is_unlocked().await.unwrap_or(false);
    let http = state.http_backend.lock().await.clone();
    if !should_publish(alert_state, prefs, unlocked, http.is_some()) {
        return;
    }
    let Some(http) = http else {
        return;
    };
    let Ok(sessions) = state.repo.list_running_sessions().await else {
        return;
    };
    let Some(session) = sessions.into_iter().find(|s| s.id == running_session_id) else {
        return;
    };
    let Ok(device_id) = state.repo.vault().alert_device_id().await else {
        return;
    };
    let Ok(alert_key) = state.repo.vault().alert_key().await else {
        return;
    };
    if http.register_alert_device(device_id).await.is_err() {
        return;
    }
    let Ok(token) = http.alert_token(device_id).await else {
        return;
    };
    let Ok(vault_id) = vault_id_from_group(token.group()) else {
        return;
    };
    let Ok(wire) = sealed_wire(
        &alert_key,
        vault_id,
        device_id,
        &session.host_label,
        alert_state,
        running_session_id,
    ) else {
        return;
    };
    if http.post_alert(&wire).await.is_err() {
        let _ = http.post_alert(&wire).await;
    }
}

fn sealed_wire(
    alert_key: &[u8; 32],
    vault_id: Uuid,
    device_id: Uuid,
    host_label: &str,
    state: AlertState,
    running_session_id: Uuid,
) -> ssh_client_core::Result<AlertWire> {
    use ssh_client_core::alerts::{AlertPlaintext, validate_host_label};
    let host_label = validate_host_label(host_label)?;
    let plain = AlertPlaintext {
        v: 1,
        host_label,
        state,
        at: Utc::now(),
        running_session_id,
        device_id,
    };
    let bytes = serde_json::to_vec(&plain)?;
    ssh_client_core::alerts::seal_with_alert_key(alert_key, vault_id, device_id, &bytes)
}

async fn listen_once(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    if !state.repo.vault().is_unlocked().await.unwrap_or(false) {
        return Ok(());
    }
    let http = state
        .http_backend
        .lock()
        .await
        .clone()
        .ok_or_else(|| "no http sync".to_string())?;
    let device_id = state
        .repo
        .vault()
        .alert_device_id()
        .await
        .map_err(|e| e.to_string())?;
    http.register_alert_device(device_id)
        .await
        .map_err(|e| e.to_string())?;
    let token = http
        .alert_token(device_id)
        .await
        .map_err(|e| e.to_string())?;
    let vault_id = vault_id_from_group(token.group()).map_err(|e| e.to_string())?;
    match &token {
        AlertToken::Sse { .. } => {
            let auth = http
                .alert_stream_auth(device_id)
                .await
                .map_err(|e| e.to_string())?;
            read_sse(app, &auth.url, &auth.authorization, device_id, vault_id).await
        }
        AlertToken::WebPubSub { url, .. } => read_web_pubsub(app, url, vault_id).await,
    }
}

async fn read_sse(
    app: &AppHandle,
    url: &str,
    authorization: &str,
    device_id: Uuid,
    vault_id: Uuid,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6 * 60 * 60))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(url)
        .header("authorization", authorization)
        .header("x-tethra-device", device_id.to_string())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("alert stream {}", response.status()));
    }
    let mut body = response.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(split) = buf.find("\n\n") {
            let event = buf[..split].to_string();
            buf.drain(..=split + 1);
            if let Some(wire) = wire_from_sse(&event) {
                deliver(app, wire, vault_id).await;
            }
        }
        if !app
            .state::<AppState>()
            .repo
            .vault()
            .is_unlocked()
            .await
            .unwrap_or(false)
        {
            break;
        }
    }
    Ok(())
}

async fn read_web_pubsub(app: &AppHandle, url: &str, vault_id: Uuid) -> Result<(), String> {
    let (mut socket, _) = tokio_tungstenite::connect_async(url)
        .await
        .map_err(|_| "web pubsub connect failed".to_string())?;
    while let Some(message) = socket.next().await {
        let message = message.map_err(|_| "web pubsub read failed".to_string())?;
        let text = match message {
            tokio_tungstenite::tungstenite::Message::Text(text) => text.to_string(),
            tokio_tungstenite::tungstenite::Message::Close(_) => break,
            _ => continue,
        };
        if let Ok(wire) = serde_json::from_str::<AlertWire>(&text) {
            deliver(app, wire, vault_id).await;
        }
        if !app
            .state::<AppState>()
            .repo
            .vault()
            .is_unlocked()
            .await
            .unwrap_or(false)
        {
            break;
        }
    }
    Ok(())
}

fn wire_from_sse(event: &str) -> Option<AlertWire> {
    let data: String = event
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim)
        .collect();
    serde_json::from_str(&data).ok()
}

async fn deliver(app: &AppHandle, wire: AlertWire, vault_id: Uuid) {
    let state = app.state::<AppState>();
    let prefs = *state.alerts.prefs.lock().await;
    if !prefs.others {
        return;
    }
    let unlocked = state.repo.vault().is_unlocked().await.unwrap_or(false);
    if !unlocked {
        show(app, "Tethra · Locked", "Activity in a terminal", None);
        let mut held = state.alerts.held.lock().await;
        if held.len() < HELD_MAX {
            held.push(wire);
        }
        return;
    }
    let Ok(alert_key) = state.repo.vault().alert_key().await else {
        return;
    };
    let Ok(device_id) = state.repo.vault().alert_device_id().await else {
        return;
    };
    let Ok(plain) = open_with_alert_key(&alert_key, vault_id, &wire) else {
        return;
    };
    let (agent, project) = session_names(&state, plain.running_session_id).await;
    let mut seen = state.alerts.seen.lock().await;
    let decision = notice(NoticeInput {
        plain: &plain,
        nonce: &wire.nonce,
        prefs,
        locked: false,
        self_device: device_id,
        agent_name: agent.as_deref(),
        project_name: project.as_deref(),
        now: Utc::now(),
        seen: &mut seen,
    });
    drop(seen);
    match decision {
        Notice::Ignore => {}
        Notice::Generic => show(app, "Tethra · Locked", "Activity in a terminal", None),
        Notice::Show {
            title,
            body,
            running_session_id,
        } => show(app, &title, &body, Some(running_session_id)),
    }
}

async fn flush_held(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !state.repo.vault().is_unlocked().await.unwrap_or(false) {
        return;
    }
    let held: Vec<AlertWire> = std::mem::take(&mut *state.alerts.held.lock().await);
    if held.is_empty() {
        return;
    }
    let http = state.http_backend.lock().await.clone();
    let Some(http) = http else {
        return;
    };
    let Ok(device_id) = state.repo.vault().alert_device_id().await else {
        return;
    };
    let Ok(token) = http.alert_token(device_id).await else {
        let mut slot = state.alerts.held.lock().await;
        slot.extend(held);
        return;
    };
    let Ok(vault_id) = vault_id_from_group(token.group()) else {
        return;
    };
    for wire in held {
        deliver(app, wire, vault_id).await;
    }
}

async fn session_names(state: &AppState, id: Uuid) -> (Option<String>, Option<String>) {
    let Ok(sessions) = state.repo.list_running_sessions().await else {
        return (None, None);
    };
    let Some(session) = sessions.into_iter().find(|s| s.id == id) else {
        return (None, None);
    };
    let agent = session.agent_id.as_deref().and_then(|agent_id| {
        ssh_client_core::agents::agent_preset_by_id(agent_id)
            .ok()
            .flatten()
            .map(|preset| preset.display_name)
    });
    let project = if session.project_name.is_empty() {
        None
    } else {
        Some(session.project_name)
    };
    (agent, project)
}

fn show(app: &AppHandle, title: &str, body: &str, running_session_id: Option<Uuid>) {
    let mut builder = app.notification().builder().title(title).body(body);
    if let Some(id) = running_session_id {
        builder = builder.extra("runningSessionId", id.to_string());
    }
    if let Err(err) = builder.show() {
        tracing::debug!(%err, "agent alert notification was not shown");
    }
}

fn parse_state(name: &str) -> Option<AlertState> {
    match name {
        "waiting" => Some(AlertState::Waiting),
        "done" => Some(AlertState::Done),
        "failed" => Some(AlertState::Failed),
        _ => None,
    }
}
