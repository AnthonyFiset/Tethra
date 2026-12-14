//! Desktop sync configuration and IPC.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ssh_client_core::sync::{
    FileBackend, HttpBackend, SyncEngine, SyncReport, SyncStatus as CoreSyncStatus,
    SyncedVaultHeader,
};
use tauri::Emitter;
use tauri::State;
use tauri_plugin_dialog::DialogExt;
use ts_rs::TS;

use crate::AppState;
use crate::session_cmds::host_error;

/// Debounce window after vault mutations before an automatic sync.
pub const BACKGROUND_SYNC_DEBOUNCE: Duration = Duration::from_secs(2);
/// Periodic sync while the vault stays unlocked.
pub const BACKGROUND_SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Generation counter so debounced syncs collapse into one.

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SyncBackendConfig {
    #[default]
    Disabled,
    File {
        path: String,
    },
    Http {
        url: String,
        token: Option<String>,
    },
}

fn device_sync_on() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettings {
    pub backend: SyncBackendConfig,
    /// This device pulls and pushes. Stored only on this computer.
    #[serde(default = "device_sync_on")]
    pub device_sync: bool,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            backend: SyncBackendConfig::default(),
            device_sync: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct SyncStatusDto {
    pub configured: bool,
    pub backend_kind: String,
    pub detail: Option<String>,
    /// Device-auth status for HTTP backends (enrolled / authenticated / legacy).
    pub device_auth: Option<String>,
    pub last_cursor: Option<String>,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    pub last_pulled: u32,
    pub last_pushed: u32,
    pub last_applied: u32,
    /// False when this device has been told not to sync.
    pub device_sync: bool,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct SyncReportDto {
    pub pulled: u32,
    pub applied: u32,
    pub pushed: u32,
    pub cursor: String,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct SyncJoinResultDto {
    /// True when this device adopted the shared vault header just now.
    pub adopted: bool,
    pub vault_exists: bool,
    pub status: SyncStatusDto,
}

impl From<&CoreSyncStatus> for SyncStatusDto {
    fn from(status: &CoreSyncStatus) -> Self {
        Self {
            configured: status.configured,
            backend_kind: status.backend_kind.clone(),
            detail: None,
            device_auth: None,
            last_cursor: status.last_cursor.clone(),
            last_synced_at: status.last_synced_at.clone(),
            last_error: status.last_error.clone(),
            last_pulled: status.last_pulled,
            last_pushed: status.last_pushed,
            last_applied: status.last_applied,
            device_sync: true,
        }
    }
}

impl From<&SyncReport> for SyncReportDto {
    fn from(report: &SyncReport) -> Self {
        Self {
            pulled: report.pulled,
            applied: report.applied,
            pushed: report.pushed,
            cursor: report.cursor.clone(),
        }
    }
}

pub fn settings_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("sync-settings.json")
}

pub fn load_settings(data_dir: &std::path::Path) -> SyncSettings {
    let path = settings_path(data_dir);
    std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_settings(data_dir: &std::path::Path, settings: &SyncSettings) -> Result<(), String> {
    let path = settings_path(data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(path, bytes).map_err(|e| e.to_string())
}

pub fn build_engine(
    vault: Arc<ssh_client_core::vault::Vault>,
    settings: &SyncSettings,
    http_slot: &mut Option<Arc<HttpBackend>>,
) -> Option<Arc<SyncEngine>> {
    *http_slot = None;
    let built = match &settings.backend {
        SyncBackendConfig::Disabled => None,
        SyncBackendConfig::File { path } => {
            let backend = Arc::new(FileBackend::new(path));
            Some(Arc::new(SyncEngine::new(vault, backend, "file")))
        }
        SyncBackendConfig::Http { url, token } => {
            let backend = Arc::new(HttpBackend::new(url, token.clone()));
            *http_slot = Some(Arc::clone(&backend));
            Some(Arc::new(SyncEngine::new(vault, backend, "http")))
        }
    };
    if let Some(engine) = built.as_ref() {
        engine.set_participating(settings.device_sync);
    }
    built
}

/// Attach vault auth_key to the live HTTP backend after unlock / configure.
pub async fn wire_vault_auth(state: &AppState) {
    let vault = state.repo.vault();
    let Ok(then) = state.manager.unlocked() else {
        return;
    };
    let Ok(key) = vault.auth_key().await else {
        return;
    };
    let http = state.http_backend.lock().await.clone();
    let Some(http) = http else {
        return;
    };
    http.set_auth_key(key).await;
    if !state.manager.is_still(then) {
        // The vault was locked while the key was on its way here.
        http.clear_auth().await;
        return;
    }
    match http.enroll().await {
        Ok(()) => tracing::debug!("sync device auth enrolled or already present"),
        Err(err) => tracing::debug!(%err, "sync enroll skipped"),
    }
}

/// Takes away from the HTTP backend what it has from the vault. A lock calls
/// this: the key that speaks for the vault may not stay behind it.
pub async fn forget_vault_auth(state: &AppState) {
    let http = state.http_backend.lock().await.clone();
    if let Some(http) = http {
        http.clear_auth().await;
    }
}

fn detail_for(settings: &SyncSettings) -> Option<String> {
    match &settings.backend {
        SyncBackendConfig::Disabled => None,
        SyncBackendConfig::File { path } => Some(path.clone()),
        SyncBackendConfig::Http { url, .. } => Some(url.clone()),
    }
}

#[tauri::command]
pub async fn sync_status(state: State<'_, AppState>) -> Result<SyncStatusDto, String> {
    sync_status_snapshot(&state).await
}

#[tauri::command]
pub async fn sync_configure_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<SyncStatusDto, String> {
    let device_sync = state.sync_settings.lock().await.device_sync;
    let settings = SyncSettings {
        backend: SyncBackendConfig::File { path },
        device_sync,
    };
    apply_settings(&app, &state, settings).await
}

#[tauri::command]
pub async fn sync_configure_http(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    token: Option<String>,
) -> Result<SyncStatusDto, String> {
    let device_sync = state.sync_settings.lock().await.device_sync;
    let settings = SyncSettings {
        backend: SyncBackendConfig::Http {
            url,
            token: token.filter(|value| !value.is_empty()),
        },
        device_sync,
    };
    apply_settings(&app, &state, settings).await
}

/// Join an existing sync server before this device has a vault: adopt the
/// shared header so the same master password unlocks the synced rows.
///
/// Prefer `password` (vault-derived device auth). `token` is the legacy
/// shared secret path.
#[tauri::command]
pub async fn sync_join_http(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    token: Option<String>,
    password: Option<String>,
    reset_existing: Option<bool>,
) -> Result<SyncJoinResultDto, String> {
    let joined = join_http(app, &state, url, token, password, reset_existing).await;
    // What was derived from the password was for this alone. Once the vault is
    // unlocked it gives the key itself.
    if !state.repo.vault().is_unlocked().await.unwrap_or(false) {
        forget_vault_auth(&state).await;
    }
    joined
}

async fn join_http(
    app: tauri::AppHandle,
    state: &AppState,
    url: String,
    token: Option<String>,
    password: Option<String>,
    reset_existing: Option<bool>,
) -> Result<SyncJoinResultDto, String> {
    let device_sync = state.sync_settings.lock().await.device_sync;
    let settings = SyncSettings {
        backend: SyncBackendConfig::Http {
            url: url.clone(),
            token: token.filter(|value| !value.is_empty()),
        },
        device_sync,
    };
    let status = apply_settings(&app, state, settings).await?;

    if let Some(password) = password.filter(|p| !p.is_empty()) {
        let http = state
            .http_backend
            .lock()
            .await
            .clone()
            .ok_or_else(|| "HTTP sync is not configured".to_string())?;
        let public = http
            .fetch_vault_header_public()
            .await
            .map_err(|e| e.to_string())?;
        let derived =
            ssh_client_core::vault::derive_keys(password.as_bytes(), &public.salt, &public.argon2)
                .map_err(|e| e.to_string())?;
        http.set_auth_key(derived.auth_key).await;
        drop(derived);
        // Warm the session so bootstrap auth errors are clear.
        if let Err(err) = http.ensure_session().await {
            // Not enrolled yet — try enroll (needs allow-enroll or legacy token).
            let _ = http.enroll().await;
            http.ensure_session().await.map_err(|e| {
                format!(
                    "device auth failed ({e}). If this is the first device, enable \
                     --allow-enroll on the server or supply the legacy token once. \
                     Prior enroll error context: {err}"
                )
            })?;
        }
    }

    let engine = {
        let guard = state.sync_engine.lock().await;
        guard
            .clone()
            .ok_or_else(|| "sync is not configured".to_string())?
    };
    let vault = state.repo.vault();

    // Surface connection/auth failures here rather than silently continuing.
    let mut adopted = engine
        .bootstrap_from_backend_if_needed()
        .await
        .map_err(|e| e.to_string())?;

    // A vault that survived an uninstall holds a different key, so joining
    // means abandoning it. Only ever destructive when the caller confirmed.
    if !adopted
        && vault.status().await.map_err(|e| e.to_string())?.exists
        && !engine
            .header_matches_backend()
            .await
            .map_err(|e| e.to_string())?
    {
        if reset_existing != Some(true) {
            return Err(MISMATCH_NEEDS_RESET.into());
        }
        // The vault that let the app in to its hosts goes, so no connection stays.
        state.manager.set_locked(true);
        vault.reset().await.map_err(|e| e.to_string())?;
        state.manager.drain_pool(None).await;
        adopted = engine
            .bootstrap_from_backend_if_needed()
            .await
            .map_err(|e| e.to_string())?;
    }

    let vault_status = vault.status().await.map_err(|e| e.to_string())?;
    let _ = app.emit("vault-header-adopted", ());

    Ok(SyncJoinResultDto {
        adopted,
        vault_exists: vault_status.exists,
        status,
    })
}

/// Sentinel the UI matches to offer the reset-and-join confirmation.
pub const MISMATCH_NEEDS_RESET: &str = "VAULT_MISMATCH_NEEDS_RESET";

#[tauri::command]
pub async fn sync_disable(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncStatusDto, String> {
    let device_sync = state.sync_settings.lock().await.device_sync;
    apply_settings(
        &app,
        &state,
        SyncSettings {
            backend: SyncBackendConfig::Disabled,
            device_sync,
        },
    )
    .await
}

#[tauri::command]
pub async fn sync_pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let path = folder
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string());
        let _ = tx.send(path);
    });
    rx.await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_now(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncReportDto, String> {
    run_sync_now(&app, &state).await
}

/// Runs one sync and tells the page when it starts and when it settles.
/// The page refreshes hosts from `sync-completed`. `sync-settled` fires either way.
pub async fn run_and_emit(
    app: &tauri::AppHandle,
    engine: &SyncEngine,
) -> Result<SyncReportDto, String> {
    let _ = app.emit("sync-started", ());
    let result = engine.sync_now().await.map_err(|e| e.to_string());
    let _ = app.emit("sync-settled", ());
    let report = result?;
    let dto = SyncReportDto::from(&report);
    let _ = app.emit("sync-completed", &dto);
    Ok(dto)
}

/// Best-effort sync used after unlock / mutations / interval / focus.
pub async fn run_sync_now(
    app: &tauri::AppHandle,
    state: &AppState,
) -> Result<SyncReportDto, String> {
    // Without a vault there is one to fetch. Behind a locked one the server is
    // not spoken to.
    let vault = state.repo.vault().status().await.map_err(host_error)?;
    if vault.exists && !vault.unlocked {
        return Err(host_error(ssh_client_core::Error::VaultLocked));
    }
    let engine = {
        let guard = state.sync_engine.lock().await;
        guard
            .clone()
            .ok_or_else(|| "sync is not configured".to_string())?
    };
    let _ = engine
        .bootstrap_from_backend_if_needed()
        .await
        .map_err(|e| e.to_string())?;
    run_and_emit(app, &engine).await
}

/// Puts one identity secret on the clipboard. The page is told only that it worked.
#[tauri::command]
pub async fn copy_identity_secret(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    field: String,
) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;

    let id = uuid::Uuid::parse_str(&id).map_err(|_| "invalid identity id".to_string())?;
    let which = match field.as_str() {
        "password" => ssh_client_core::vault::ClipboardField::Password,
        "privateKey" => ssh_client_core::vault::ClipboardField::PrivateKey,
        "publicKey" => ssh_client_core::vault::ClipboardField::PublicKey,
        _ => return Err("unknown copy field".into()),
    };
    let text = state
        .repo
        .clipboard_secret(id, which)
        .await
        .map_err(host_error)?;
    app.clipboard()
        .write_text(text)
        .map_err(|err| err.to_string())
}

/// Debounced background sync. Collapses bursts of mutations into one push.
pub fn schedule_background_sync(app: tauri::AppHandle, state: &AppState) {
    let generation = state.background_sync_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let gen_slot = Arc::clone(&state.background_sync_gen);
    let engine_slot = Arc::clone(&state.sync_engine);
    let vault = Arc::clone(state.repo.vault());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BACKGROUND_SYNC_DEBOUNCE).await;
        if gen_slot.load(Ordering::SeqCst) != generation {
            return;
        }
        if !vault.is_unlocked().await.unwrap_or(false) {
            return;
        }
        let engine = {
            let guard = engine_slot.lock().await;
            guard.clone()
        };
        let Some(engine) = engine else {
            return;
        };
        match run_and_emit(&app, &engine).await {
            Ok(report) => {
                tracing::debug!(
                    pulled = report.pulled,
                    pushed = report.pushed,
                    "background sync ok"
                );
            }
            Err(err) => tracing::debug!(%err, "background sync skipped"),
        }
    });
}

/// Publish a coordinated re-key after the master password changes.
pub async fn publish_rekey_if_configured(
    state: &AppState,
    previous: &SyncedVaultHeader,
) -> Result<(), String> {
    let engine = {
        let guard = state.sync_engine.lock().await;
        guard.clone()
    };
    let Some(engine) = engine else {
        return Ok(());
    };
    engine
        .publish_password_rekey(previous)
        .await
        .map_err(|e| e.to_string())
}

async fn apply_settings(
    app: &tauri::AppHandle,
    state: &AppState,
    settings: SyncSettings,
) -> Result<SyncStatusDto, String> {
    let data_dir = state.paths.data_dir();
    save_settings(&data_dir, &settings)?;
    *state.sync_settings.lock().await = settings.clone();
    let engine = {
        let mut http_slot = state.http_backend.lock().await;
        build_engine(Arc::clone(state.repo.vault()), &settings, &mut http_slot)
    };
    *state.sync_engine.lock().await = engine;
    wire_vault_auth(state).await;
    if let Some(engine) = state.sync_engine.lock().await.as_ref() {
        let _ = engine.bootstrap_from_backend_if_needed().await;
    }
    let _ = app.emit("sync-status", sync_status_snapshot(state).await?);
    sync_status_snapshot(state).await
}

async fn sync_status_snapshot(state: &AppState) -> Result<SyncStatusDto, String> {
    let settings = state.sync_settings.lock().await.clone();
    let device_auth = if let Some(http) = state.http_backend.lock().await.as_ref() {
        Some(http.auth_status().await)
    } else {
        None
    };
    if let Some(engine) = state.sync_engine.lock().await.as_ref() {
        let mut dto = SyncStatusDto::from(&engine.status().await);
        dto.detail = detail_for(&settings);
        dto.device_auth = device_auth;
        dto.device_sync = settings.device_sync;
        return Ok(dto);
    }
    Ok(SyncStatusDto {
        configured: false,
        backend_kind: "disabled".into(),
        detail: None,
        device_auth: None,
        last_cursor: None,
        last_synced_at: None,
        last_error: None,
        last_pulled: 0,
        last_pushed: 0,
        last_applied: 0,
        device_sync: settings.device_sync,
    })
}

#[tauri::command]
pub async fn sync_set_device_sync(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SyncStatusDto, String> {
    let mut settings = state.sync_settings.lock().await.clone();
    settings.device_sync = enabled;
    save_settings(&state.paths.data_dir(), &settings)?;
    *state.sync_settings.lock().await = settings;
    if let Some(engine) = state.sync_engine.lock().await.as_ref() {
        engine.set_participating(enabled);
    }
    if enabled {
        schedule_background_sync(app.clone(), &state);
    }
    let snapshot = sync_status_snapshot(&state).await?;
    let _ = app.emit("sync-status", &snapshot);
    Ok(snapshot)
}
