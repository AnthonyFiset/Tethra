#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::time::Duration;

use platform::AppPaths;
use serde::{Deserialize, Serialize};
use ssh_client_core::model::{ProjectLocation, PtySize, SecretString};
use ssh_client_core::ssh::{
    Action, AlwaysApprove, ApprovalGate, HostKeyPolicy, PtyHandle, SessionManager,
};
use ssh_client_core::ssh_config::{
    SshConfigHost as CoreSshConfigHost, SshConfigPreview as CoreSshConfigPreview, parse_ssh_config,
};
use ssh_client_core::terminal::{SessionSecret, plain_shell_name};
use ssh_client_core::vault::{
    CreateHostRequest, CreateProjectRequest, HostSummary as CoreHostSummary,
    IdentityDeleteResult as CoreIdentityDeleteResult, IdentitySummary as CoreIdentitySummary,
    ProjectSummary as CoreProjectSummary, RunningSessionSummary as CoreRunningSessionSummary,
    Vault, VaultRepository, VaultStatus,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{Mutex, oneshot};
use ts_rs::TS;
use uuid::Uuid;

mod accent;
mod alerts;
mod app_menu;
mod assist;
#[cfg(all(debug_assertions, feature = "dev-profile"))]
mod dev_profile;
mod dropped_files;
mod fonts;
mod host_key_prompts;
mod launch_files;
mod local_fs;
mod materials;
mod mux;
mod native_terminal;
mod open_file;
mod open_sessions;
mod open_url;
mod output_pump;
mod pty_input;
mod session_cmds;
mod sftp;
mod shell_integration;
mod shell_line;
mod sync;
mod terminal_event;
mod tmux_cc;
mod tunnel;
mod updater;
mod webview_chrome;

/// How often the app looks whether the vault's time has run out, and so how
/// much later than that it can lock. Once it has locked, the app knows at once.
const IDLE_CHECK: Duration = Duration::from_secs(5);

type Sessions = Arc<Mutex<HashMap<Uuid, PtyHandle>>>;
type LocalSessions = Arc<Mutex<HashMap<Uuid, Box<dyn platform::LocalPtySession>>>>;

pub(crate) struct AppState {
    paths: Arc<dyn platform::AppPaths>,
    repo: Arc<VaultRepository>,
    manager: Arc<SessionManager>,
    sessions: Sessions,
    local_pty: Arc<dyn platform::LocalPty>,
    local_sessions: LocalSessions,
    native_terminal: Arc<terminal_metal::NativeTerminalManager>,
    pub(crate) approval_gate: Arc<dyn ApprovalGate>,
    sftp_sessions: sftp::SftpSessions,
    active_transfers: sftp::ActiveTransfers,
    tunnels: tunnel::TunnelRuntimes,
    session_hosts: tunnel::SessionHosts,
    prompts: Arc<host_key_prompts::PromptBroker>,
    sync_settings: Arc<Mutex<sync::SyncSettings>>,
    sync_engine: Arc<Mutex<Option<Arc<ssh_client_core::sync::SyncEngine>>>>,
    http_backend: Arc<Mutex<Option<Arc<ssh_client_core::sync::HttpBackend>>>>,
    background_sync_gen: Arc<AtomicU64>,
    pub(crate) alerts: Arc<alerts::AlertRuntime>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct HostSummaryDto {
    id: String,
    label: String,
    hostname: String,
    port: u16,
    username: String,
    has_password: bool,
    identity_id: Option<String>,
    /// `password` | `sshKey` | `none`
    auth_kind: String,
    sync_secret: bool,
    color: Option<String>,
    tags: Vec<String>,
    /// When true, inject OSC 133 / OSC 7 via connect wrapper.
    shell_integration: bool,
    tunnels: Vec<tunnel::TunnelDefinitionDto>,
    /// Opt-in SSH agent forwarding (`ssh -A`).
    forward_agent: bool,
    /// Authenticate with the machine's default SSH keys (~/.ssh/id_*).
    use_default_keys: bool,
    /// ISO-8601 UTC of last successful terminal open, when known.
    last_connected_at: Option<String>,
}

impl From<&CoreHostSummary> for HostSummaryDto {
    fn from(host: &CoreHostSummary) -> Self {
        Self {
            id: host.id.to_string(),
            label: host.label.clone(),
            hostname: host.hostname.clone(),
            port: host.port,
            username: host.username.clone(),
            has_password: host.has_password,
            identity_id: host.identity_id.map(|id| id.to_string()),
            auth_kind: host.auth_kind.clone(),
            sync_secret: host.sync_secret,
            color: host.color.clone(),
            tags: host.tags.clone(),
            shell_integration: host.shell_integration
                != ssh_client_core::model::ShellIntegration::Disabled,
            tunnels: host
                .tunnels
                .iter()
                .map(tunnel::TunnelDefinitionDto::from)
                .collect(),
            forward_agent: host.forward_agent,
            use_default_keys: host.use_default_keys,
            last_connected_at: host.last_connected_at.map(|ts| ts.to_rfc3339()),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct IdentitySummaryDto {
    id: String,
    label: String,
    kind: String,
    fingerprint: Option<String>,
    usage_count: u32,
    created_at: Option<String>,
    sync_secret: bool,
}

impl From<&CoreIdentitySummary> for IdentitySummaryDto {
    fn from(identity: &CoreIdentitySummary) -> Self {
        Self {
            id: identity.id.to_string(),
            label: identity.label.clone(),
            kind: identity.kind.clone(),
            fingerprint: identity.fingerprint.clone(),
            usage_count: identity.usage_count,
            created_at: identity.created_at.map(|ts| ts.to_rfc3339()),
            sync_secret: identity.sync_secret,
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct DependentHostDto {
    id: String,
    label: String,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct IdentityDeleteResultDto {
    deleted: bool,
    dependent_hosts: Vec<DependentHostDto>,
}

impl From<&CoreIdentityDeleteResult> for IdentityDeleteResultDto {
    fn from(result: &CoreIdentityDeleteResult) -> Self {
        Self {
            deleted: result.deleted,
            dependent_hosts: result
                .dependent_hosts
                .iter()
                .map(|(id, label)| DependentHostDto {
                    id: id.to_string(),
                    label: label.clone(),
                })
                .collect(),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct IdentityProbeDto {
    encrypted: bool,
    fingerprint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
enum ProjectLocationDto {
    Local {
        path: String,
    },
    #[allow(non_snake_case)]
    Remote {
        hostId: String,
        path: String,
    },
}

impl From<&ProjectLocation> for ProjectLocationDto {
    fn from(location: &ProjectLocation) -> Self {
        match location {
            ProjectLocation::Local { path } => Self::Local { path: path.clone() },
            ProjectLocation::Remote { host_id, path } => Self::Remote {
                hostId: host_id.to_string(),
                path: path.clone(),
            },
        }
    }
}

impl TryFrom<ProjectLocationDto> for ProjectLocation {
    type Error = String;

    fn try_from(value: ProjectLocationDto) -> Result<Self, Self::Error> {
        match value {
            ProjectLocationDto::Local { path } => Ok(Self::Local { path }),
            ProjectLocationDto::Remote { hostId, path } => Ok(Self::Remote {
                host_id: parse_uuid(&hostId, "host")?,
                path,
            }),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct ProjectSummaryDto {
    id: String,
    name: String,
    location: ProjectLocationDto,
    default_agent: Option<String>,
    assist_key_id: Option<String>,
    last_opened: Option<String>,
}

impl From<&CoreProjectSummary> for ProjectSummaryDto {
    fn from(project: &CoreProjectSummary) -> Self {
        Self {
            id: project.id.to_string(),
            name: project.name.clone(),
            location: ProjectLocationDto::from(&project.location),
            default_agent: project.default_agent.clone(),
            assist_key_id: project.assist_key_id.map(|id| id.to_string()),
            last_opened: project.last_opened.map(|ts| ts.to_rfc3339()),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct AgentSpecDto {
    id: String,
    name: String,
    command: String,
    args: Vec<String>,
    persistent: bool,
    docs_url: Option<String>,
    /// `active` | `deprecated`
    status: String,
    successor: Option<String>,
    byok_env: Vec<String>,
    supports_openai_compat: bool,
    install_macos: Option<String>,
    install_linux: Option<String>,
    install_windows: Option<String>,
    install_default: Option<String>,
}

fn agent_spec_dto_from_preset(preset: &ssh_client_core::agents::AgentPreset) -> AgentSpecDto {
    use ssh_client_core::agents::AgentPresetStatus;
    let (status, successor) = match &preset.status {
        AgentPresetStatus::Active => ("active".into(), None),
        AgentPresetStatus::Deprecated { successor } => {
            ("deprecated".into(), Some(successor.clone()))
        }
    };
    AgentSpecDto {
        id: preset.id.clone(),
        name: preset.display_name.clone(),
        command: preset.command.clone(),
        args: preset.args.clone(),
        persistent: preset.persistent_default,
        docs_url: preset.docs_url.clone(),
        status,
        successor,
        byok_env: preset.byok_env.clone(),
        supports_openai_compat: preset.supports_openai_compat,
        install_macos: preset.install.macos.clone(),
        install_linux: preset.install.linux.clone(),
        install_windows: preset.install.windows.clone(),
        install_default: preset.install.default.clone(),
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct RunningSessionSummaryDto {
    id: String,
    project_id: String,
    project_name: String,
    host_id: String,
    host_label: String,
    agent_id: Option<String>,
    mux_session: String,
    started_at: String,
    last_attached_at: String,
    started_on_device: String,
}

impl From<&CoreRunningSessionSummary> for RunningSessionSummaryDto {
    fn from(session: &CoreRunningSessionSummary) -> Self {
        Self {
            id: session.id.to_string(),
            project_id: session.project_id.to_string(),
            project_name: session.project_name.clone(),
            host_id: session.host_id.to_string(),
            host_label: session.host_label.clone(),
            agent_id: session.agent_id.clone(),
            mux_session: session.mux_session.clone(),
            started_at: session.started_at.to_rfc3339(),
            last_attached_at: session.last_attached_at.to_rfc3339(),
            started_on_device: session.started_on_device.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct VaultStatusDto {
    exists: bool,
    unlocked: bool,
    recovery_available: bool,
}

impl From<&VaultStatus> for VaultStatusDto {
    fn from(status: &VaultStatus) -> Self {
        Self {
            exists: status.exists,
            unlocked: status.unlocked,
            recovery_available: status.recovery_available,
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct SshConfigHostDto {
    alias: String,
    hostname: String,
    port: u16,
    username: String,
    proxy_jump: Option<String>,
    has_identity_file: bool,
    identity_file_hint: Option<String>,
}

impl From<&CoreSshConfigHost> for SshConfigHostDto {
    fn from(host: &CoreSshConfigHost) -> Self {
        Self {
            alias: host.alias.clone(),
            hostname: host.hostname.clone(),
            port: host.port,
            username: host.username.clone(),
            proxy_jump: host.proxy_jump.clone(),
            has_identity_file: host.has_identity_file,
            identity_file_hint: host.identity_file_hint.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct SshConfigPreviewDto {
    hosts: Vec<SshConfigHostDto>,
    warnings: Vec<String>,
}

impl From<&CoreSshConfigPreview> for SshConfigPreviewDto {
    fn from(preview: &CoreSshConfigPreview) -> Self {
        Self {
            hosts: preview.hosts.iter().map(SshConfigHostDto::from).collect(),
            warnings: preview.warnings.clone(),
        }
    }
}

#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct HostKeyPrompt {
    prompt_id: String,
    host_id: String,
    algorithm: String,
    fingerprint: String,
}

#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
#[allow(dead_code)] // Variants are constructed from the UI / serde wire format.
pub(crate) enum AgentAttentionState {
    Running,
    Waiting,
    Done,
    Failed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostMutation {
    label: String,
    hostname: String,
    port: u16,
    username: String,
    password: Option<String>,
    #[serde(default)]
    identity_id: Option<String>,
    #[serde(default)]
    sync_secret: Option<bool>,
    color: Option<String>,
    /// When false, skip OSC 133 wrapper. Default true (Auto).
    #[serde(default)]
    shell_integration: Option<bool>,
    #[serde(default)]
    tunnels: Option<Vec<tunnel::TunnelDefinitionDto>>,
    #[serde(default)]
    forward_agent: Option<bool>,
    /// Authenticate with the machine's default SSH keys (no stored secret).
    #[serde(default)]
    use_default_keys: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectMutation {
    name: String,
    location: ProjectLocationDto,
    default_agent: Option<String>,
    #[serde(default)]
    assist_key_id: Option<String>,
}

#[tauri::command]
async fn vault_status(state: State<'_, AppState>) -> Result<VaultStatusDto, String> {
    let status = state.repo.vault().status().await.map_err(redacted_error)?;
    Ok(VaultStatusDto::from(&status))
}

#[tauri::command]
async fn vault_create(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
    enable_recovery: bool,
) -> Result<VaultStatusDto, String> {
    let secret = SecretString::new(password);
    let status = state
        .repo
        .vault()
        .create(&secret, enable_recovery)
        .await
        .map_err(redacted_error)?;
    state.manager.set_locked(false);
    let dto = VaultStatusDto::from(&status);
    let _ = app.emit("vault-status", dto.clone());
    sync::wire_vault_auth(&state).await;
    Ok(dto)
}

#[tauri::command]
async fn vault_unlock(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
) -> Result<VaultStatusDto, String> {
    let secret = SecretString::new(password);
    let status = state
        .repo
        .vault()
        .unlock(&secret)
        .await
        .map_err(redacted_error)?;
    state.manager.set_locked(false);
    let dto = VaultStatusDto::from(&status);
    let _ = app.emit("vault-status", dto.clone());
    sync::wire_vault_auth(&state).await;
    sync::schedule_background_sync(app.clone(), &state);
    alerts::ensure_started(app);
    Ok(dto)
}

#[tauri::command]
async fn vault_recover(
    app: AppHandle,
    state: State<'_, AppState>,
    new_password: String,
) -> Result<VaultStatusDto, String> {
    let secret = SecretString::new(new_password);
    let status = state
        .repo
        .vault()
        .recover_with_new_password(&secret)
        .await
        .map_err(redacted_error)?;
    state.manager.set_locked(false);
    let dto = VaultStatusDto::from(&status);
    let _ = app.emit("vault-status", dto.clone());
    sync::wire_vault_auth(&state).await;
    Ok(dto)
}

#[tauri::command]
async fn vault_change_password(
    app: AppHandle,
    state: State<'_, AppState>,
    current_password: String,
    new_password: String,
) -> Result<(), String> {
    let previous = state.repo.vault().export_sync_header().await.ok();
    state
        .repo
        .vault()
        .change_password(
            &SecretString::new(current_password),
            &SecretString::new(new_password),
        )
        .await
        .map_err(redacted_error)?;
    // It takes the old password, and leaves the vault unlocked whatever it was.
    state.manager.set_locked(false);
    if let Some(previous) = previous.as_ref() {
        sync::publish_rekey_if_configured(&state, previous).await?;
    }
    sync::wire_vault_auth(&state).await;
    sync::schedule_background_sync(app, &state);
    Ok(())
}

#[tauri::command]
async fn publish_agent_alert(
    state: State<'_, AppState>,
    running_session_id: String,
    state_name: String,
) -> Result<(), String> {
    let id = parse_uuid(&running_session_id, "running session")?;
    alerts::publish(&state, id, &state_name).await;
    Ok(())
}

#[tauri::command]
async fn set_alert_prefs(
    state: State<'_, AppState>,
    prefs: alerts::AlertPrefDto,
) -> Result<(), String> {
    alerts::set_prefs(&state, prefs).await;
    Ok(())
}

#[tauri::command]
async fn vault_lock(app: AppHandle, state: State<'_, AppState>) -> Result<VaultStatusDto, String> {
    lock_vault(&app, &state).await
}

#[tauri::command]
fn vault_get_idle_lock_secs(state: State<'_, AppState>) -> u64 {
    state.repo.vault().idle_timeout_secs()
}

#[tauri::command]
fn vault_set_idle_lock_secs(state: State<'_, AppState>, secs: u64) -> Result<u64, String> {
    session_cmds::refuse_locked(&state.manager)?;
    state.repo.vault().set_idle_timeout_secs(secs);
    Ok(state.repo.vault().idle_timeout_secs())
}

#[tauri::command]
fn activate_custom_titlebar(window: tauri::WebviewWindow) -> Result<(), String> {
    use tauri_plugin_decoration::WebviewWindowExt;

    // macOS already uses Overlay + our React TitleBar. create_overlay_titlebar
    // still injects a full-width drag strip that steals button clicks — only
    // inset the native traffic lights. Windows/Linux need the overlay for
    // caption buttons + Snap Layout.
    #[cfg(target_os = "macos")]
    {
        window
            .set_traffic_lights_inset(18.0, 20.0)
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        window
            .create_overlay_titlebar()
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

#[tauri::command]
fn restore_native_titlebar(window: tauri::WebviewWindow) -> Result<(), String> {
    use tauri_plugin_decoration::WebviewWindowExt;
    window
        .restore_native_titlebar()
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn platform_system_accent() -> Option<String> {
    accent::system_accent_hex()
}

#[tauri::command]
fn window_material_capabilities() -> materials::MaterialCapabilities {
    materials::capabilities()
}

#[tauri::command]
fn window_apply_material(
    window: tauri::WebviewWindow,
    kind: String,
) -> Result<materials::MaterialApplyResult, String> {
    materials::apply(&window, &kind)
}

#[tauri::command]
async fn list_hosts(state: State<'_, AppState>) -> Result<Vec<HostSummaryDto>, String> {
    let hosts = state.repo.list_hosts().await.map_err(redacted_error)?;
    Ok(hosts.iter().map(HostSummaryDto::from).collect())
}

#[tauri::command]
async fn list_projects(state: State<'_, AppState>) -> Result<Vec<ProjectSummaryDto>, String> {
    let projects = state.repo.list_projects().await.map_err(redacted_error)?;
    Ok(projects.iter().map(ProjectSummaryDto::from).collect())
}

#[tauri::command]
async fn list_agents() -> Result<Vec<AgentSpecDto>, String> {
    let presets = ssh_client_core::agents::bundled_agent_presets().map_err(redacted_error)?;
    Ok(presets.iter().map(agent_spec_dto_from_preset).collect())
}

#[tauri::command]
async fn create_project(
    app: AppHandle,
    state: State<'_, AppState>,
    project: ProjectMutation,
) -> Result<ProjectSummaryDto, String> {
    let assist_key_id = match project.assist_key_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(parse_uuid(raw, "assist key")?),
        _ => None,
    };
    let created = state
        .repo
        .create_project(CreateProjectRequest {
            name: project.name,
            location: ProjectLocation::try_from(project.location)?,
            default_agent: project.default_agent,
            assist_key_id,
        })
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(ProjectSummaryDto::from(&created))
}

#[tauri::command]
async fn update_project(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    project: ProjectMutation,
) -> Result<ProjectSummaryDto, String> {
    let project_id = parse_uuid(&id, "project")?;
    let assist_key_id = match project.assist_key_id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(parse_uuid(raw, "assist key")?),
        _ => None,
    };
    let updated = state
        .repo
        .update_project(
            project_id,
            CreateProjectRequest {
                name: project.name,
                location: ProjectLocation::try_from(project.location)?,
                default_agent: project.default_agent,
                assist_key_id,
            },
        )
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(ProjectSummaryDto::from(&updated))
}

#[tauri::command]
async fn delete_project(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let project_id = parse_uuid(&id, "project")?;
    state
        .repo
        .delete_project(project_id)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(())
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct ByokEnvHandleDto {
    env_path: String,
    var_names: Vec<String>,
    key_label: String,
}

#[tauri::command]
async fn prepare_project_byok(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Option<ByokEnvHandleDto>, String> {
    let id = parse_uuid(&project_id, "project")?;
    let handle = ssh_client_core::agents::prepare_project_byok(&state.repo, &state.manager, id)
        .await
        .map_err(redacted_error)?;
    Ok(handle.map(|h| ByokEnvHandleDto {
        env_path: h.env_path,
        var_names: h.var_names,
        key_label: h.key_label,
    }))
}

#[tauri::command]
async fn touch_project_opened(
    state: State<'_, AppState>,
    id: String,
) -> Result<ProjectSummaryDto, String> {
    let project_id = parse_uuid(&id, "project")?;
    let updated = state
        .repo
        .touch_project_opened(project_id)
        .await
        .map_err(redacted_error)?;
    Ok(ProjectSummaryDto::from(&updated))
}

#[tauri::command]
async fn list_running_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<RunningSessionSummaryDto>, String> {
    let sessions = state
        .repo
        .list_running_sessions()
        .await
        .map_err(redacted_error)?;
    Ok(sessions
        .iter()
        .map(RunningSessionSummaryDto::from)
        .collect())
}

#[tauri::command]
async fn mark_project_running(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    host_id: String,
    agent_id: Option<String>,
) -> Result<RunningSessionSummaryDto, String> {
    let project = parse_uuid(&project_id, "project")?;
    let host = parse_uuid(&host_id, "host")?;
    let marked = state
        .repo
        .mark_project_running(project, host, agent_id, local_device_label())
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(RunningSessionSummaryDto::from(&marked))
}

#[tauri::command]
async fn end_running_session(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&id, "running session")?;
    state
        .repo
        .end_running_session(session_id)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(())
}

fn local_device_label() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "device".into())
}

#[tauri::command]
async fn preview_ssh_config(state: State<'_, AppState>) -> Result<SshConfigPreviewDto, String> {
    ensure_vault_unlocked(&state).await?;
    let contents = load_default_ssh_config()?;
    let preview = parse_ssh_config(&contents).map_err(redacted_error)?;
    Ok(SshConfigPreviewDto::from(&preview))
}

#[tauri::command]
async fn import_ssh_config(
    app: AppHandle,
    state: State<'_, AppState>,
    aliases: Vec<String>,
) -> Result<Vec<HostSummaryDto>, String> {
    ensure_vault_unlocked(&state).await?;
    let contents = load_default_ssh_config()?;
    let imported = state
        .repo
        .import_ssh_config(&contents, &aliases)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(imported.iter().map(HostSummaryDto::from).collect())
}

fn parse_host_tunnels(
    tunnels: Option<Vec<tunnel::TunnelDefinitionDto>>,
) -> Result<Option<Vec<ssh_client_core::model::TunnelDefinition>>, String> {
    match tunnels {
        None => Ok(None),
        Some(list) => {
            let mut out = Vec::with_capacity(list.len());
            for dto in list {
                out.push(dto.into_core()?);
            }
            Ok(Some(out))
        }
    }
}

fn shell_integration_from_mutation(
    value: Option<bool>,
) -> ssh_client_core::model::ShellIntegration {
    if value.unwrap_or(true) {
        ssh_client_core::model::ShellIntegration::Auto
    } else {
        ssh_client_core::model::ShellIntegration::Disabled
    }
}

#[tauri::command]
async fn create_host(
    app: AppHandle,
    state: State<'_, AppState>,
    host: HostMutation,
) -> Result<HostSummaryDto, String> {
    let identity_id = parse_optional_uuid(host.identity_id.as_deref(), "identity")?;
    let tunnels = parse_host_tunnels(host.tunnels)?.unwrap_or_default();
    let created = state
        .repo
        .create_host(CreateHostRequest {
            use_default_keys: host.use_default_keys.unwrap_or(false),
            label: host.label,
            hostname: host.hostname,
            port: host.port,
            username: host.username,
            password: host.password.map(SecretString::new),
            identity_id,
            sync_secret: host.sync_secret.unwrap_or(true),
            color: host.color,
            shell_integration: shell_integration_from_mutation(host.shell_integration),
            tunnels,
            forward_agent: host.forward_agent.unwrap_or(false),
        })
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(HostSummaryDto::from(&created))
}

#[tauri::command]
async fn update_host(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    host: HostMutation,
) -> Result<HostSummaryDto, String> {
    let host_id = parse_uuid(&id, "host")?;
    let identity_id = parse_optional_uuid(host.identity_id.as_deref(), "identity")?;
    let tunnels = match parse_host_tunnels(host.tunnels)? {
        Some(tunnels) => tunnels,
        None => state
            .repo
            .get_host(host_id)
            .await
            .map(|h| h.tunnels)
            .unwrap_or_default(),
    };
    let forward_agent = match host.forward_agent {
        Some(value) => value,
        None => state
            .repo
            .get_host(host_id)
            .await
            .map(|h| h.forward_agent)
            .unwrap_or(false),
    };
    let updated = state
        .repo
        .update_host(
            host_id,
            CreateHostRequest {
                use_default_keys: host.use_default_keys.unwrap_or(false),
                label: host.label,
                hostname: host.hostname,
                port: host.port,
                username: host.username,
                password: host.password.map(SecretString::new),
                identity_id,
                sync_secret: host.sync_secret.unwrap_or(true),
                color: host.color,
                shell_integration: shell_integration_from_mutation(host.shell_integration),
                tunnels,
                forward_agent,
            },
        )
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(HostSummaryDto::from(&updated))
}

#[tauri::command]
async fn identity_list(state: State<'_, AppState>) -> Result<Vec<IdentitySummaryDto>, String> {
    ensure_vault_unlocked(&state).await?;
    let identities = state.repo.list_identities().await.map_err(redacted_error)?;
    Ok(identities.iter().map(IdentitySummaryDto::from).collect())
}

#[tauri::command]
async fn identity_pick_key_file(app: AppHandle) -> Result<Option<String>, String> {
    let ssh_dir = platform_desktop::home_dir()
        .ok()
        .map(|home| home.join(".ssh"))
        .filter(|path| path.is_dir());
    let (tx, rx) = oneshot::channel();
    let mut dialog = app.dialog().file();
    if let Some(dir) = ssh_dir {
        dialog = dialog.set_directory(dir);
    }
    dialog.pick_file(move |file| {
        let path = file
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string());
        let _ = tx.send(path);
    });
    rx.await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn identity_probe(path: String) -> Result<IdentityProbeDto, String> {
    let key_bytes = std::fs::read(expand_tilde(&path)).map_err(|e| e.to_string())?;
    let (encrypted, fingerprint) =
        VaultRepository::probe_ssh_key_file(&key_bytes).map_err(redacted_error)?;
    Ok(IdentityProbeDto {
        encrypted,
        fingerprint,
    })
}

#[tauri::command]
async fn identity_import(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    label: Option<String>,
    passphrase: Option<String>,
    remember_passphrase: bool,
    sync_secret: Option<bool>,
) -> Result<IdentitySummaryDto, String> {
    ensure_vault_unlocked(&state).await?;
    let expanded = expand_tilde(&path);
    let key_bytes = std::fs::read(&expanded).map_err(|e| e.to_string())?;
    let label = label
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            expanded
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("SSH key")
                .to_string()
        });
    let imported = state
        .repo
        .import_ssh_key_identity(
            label,
            &key_bytes,
            passphrase.as_deref(),
            remember_passphrase,
            sync_secret.unwrap_or(true),
        )
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(IdentitySummaryDto::from(&imported))
}

#[tauri::command]
async fn identity_rename(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    label: String,
) -> Result<IdentitySummaryDto, String> {
    ensure_vault_unlocked(&state).await?;
    let identity_id = parse_uuid(&id, "identity")?;
    let renamed = state
        .repo
        .rename_identity(identity_id, label)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(IdentitySummaryDto::from(&renamed))
}

#[tauri::command]
async fn identity_set_sync_secret(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    sync_secret: bool,
) -> Result<IdentitySummaryDto, String> {
    ensure_vault_unlocked(&state).await?;
    let identity_id = parse_uuid(&id, "identity")?;
    let updated = state
        .repo
        .set_identity_sync_secret(identity_id, sync_secret)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(IdentitySummaryDto::from(&updated))
}

#[tauri::command]
async fn identity_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    force: bool,
) -> Result<IdentityDeleteResultDto, String> {
    ensure_vault_unlocked(&state).await?;
    let identity_id = parse_uuid(&id, "identity")?;
    let result = state
        .repo
        .delete_identity(identity_id, force)
        .await
        .map_err(redacted_error)?;
    if result.deleted {
        sync::schedule_background_sync(app, &state);
    }
    Ok(IdentityDeleteResultDto::from(&result))
}

#[tauri::command]
async fn set_host_tags(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    tags: Vec<String>,
) -> Result<HostSummaryDto, String> {
    let host_id = parse_uuid(&id, "host")?;
    let summary = state
        .repo
        .set_host_tags(host_id, tags)
        .await
        .map_err(redacted_error)?;
    sync::schedule_background_sync(app, &state);
    Ok(HostSummaryDto::from(&summary))
}

#[tauri::command]
async fn delete_host(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let host_id = parse_uuid(&id, "host")?;
    state
        .repo
        .delete_host(host_id)
        .await
        .map_err(redacted_error)?;
    state.manager.drain_pool(Some(host_id)).await;
    sync::schedule_background_sync(app, &state);
    Ok(())
}

pub(crate) async fn ensure_vault_unlocked(state: &AppState) -> Result<(), String> {
    if state
        .repo
        .vault()
        .is_unlocked()
        .await
        .map_err(redacted_error)?
    {
        Ok(())
    } else {
        Err("vault is locked".into())
    }
}

fn load_default_ssh_config() -> Result<String, String> {
    platform_desktop::read_default_ssh_config()
        .map_err(|_| "could not read ~/.ssh/config".to_string())?
        .ok_or_else(|| "no SSH config found at ~/.ssh/config".to_string())
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
struct OpenTerminalResultDto {
    session_id: String,
    /// `off` | `active` | `unavailable`
    agent_forward: String,
    agent_forward_hint: Option<String>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn open_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    cols: u32,
    rows: u32,
    mux_session: Option<String>,
    native_engine: Option<bool>,
    native_config: Option<terminal_metal::NativeTerminalConfig>,
    prompt_row: Option<bool>,
    session_id: Option<String>,
    cwd: Option<String>,
    tmux_control: Option<bool>,
) -> Result<OpenTerminalResultDto, String> {
    let mux_session = match mux_session.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => {
            if name.len() > 64
                || !name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
            {
                return Err("invalid session name".into());
            }
            Some(name.to_string())
        }
        _ => None,
    };
    if !state
        .repo
        .vault()
        .is_unlocked()
        .await
        .map_err(redacted_error)?
    {
        return Err("vault is locked".into());
    }
    let then = state.manager.unlocked().map_err(redacted_error)?;
    let host_id = parse_uuid(&host_id, "host")?;
    // A terminal that gets its tmux session back asks for the id it had.
    let claimed = session_cmds::session_to_open(session_id.as_deref(), |id| {
        let sessions = Arc::clone(&state.sessions);
        async move { sessions.lock().await.contains_key(&id) }
    })
    .await?;
    let control = tmux_control.unwrap_or(false) && mux_session.is_some();
    let opened = if control {
        state
            .manager
            .open_pty_control(
                host_id,
                PtySize::new(cols, rows),
                mux_session.as_deref(),
                prompt_row.unwrap_or(false),
                cwd.as_deref(),
            )
            .await
    } else {
        state
            .manager
            .open_pty_spaced(
                host_id,
                PtySize::new(cols, rows),
                mux_session.as_deref(),
                prompt_row.unwrap_or(false),
                cwd.as_deref(),
            )
            .await
    }
    .map_err(redacted_error)?;

    let terminal = session_cmds::NewTerminal {
        id: claimed,
        then,
        host_id,
        cols,
        rows,
        mux_session,
        native: native_engine
            .unwrap_or(false)
            .then(|| native_config.unwrap_or_default()),
        control,
    };
    session_cmds::serve_terminal(&app, &state, terminal, opened).await
}

/// A local shell that was started with no hook. The UI shows one hint and
/// leaves the tab a plain terminal.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlainShellNotice {
    session_id: String,
    shell: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn open_local_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    shell: Option<String>,
    login_shell: Option<bool>,
    prompt_row: Option<bool>,
    native_engine: Option<bool>,
    native_config: Option<terminal_metal::NativeTerminalConfig>,
    tmux_control: Option<bool>,
) -> Result<String, String> {
    session_cmds::ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let mut spec = state
        .local_pty
        .default_shell()
        .ok_or_else(|| "no local shell is available".to_string())?;
    if let Some(program) = shell.filter(|s| !s.trim().is_empty()) {
        spec.program = std::path::PathBuf::from(program);
    }
    if login_shell.unwrap_or(true) {
        if !spec.args.iter().any(|a| a == "-l" || a == "--login") {
            spec.args.insert(0, "-l".into());
        }
    } else {
        spec.args.retain(|a| a != "-l" && a != "--login");
    }
    if let Some(dir) = cwd.as_deref().and_then(shell_integration::start_directory) {
        spec.cwd = Some(dir);
    }
    let spec = shell_integration::wrap_local_shell(spec, prompt_row.unwrap_or(false));
    let secret = SessionSecret::in_environment(&spec.env);
    let program = spec.program.to_string_lossy().into_owned();
    // No key: the hook was not installed. The tab is a plain terminal.
    let plain = secret
        .is_none()
        .then(|| plain_shell_name(&program).unwrap_or("other").to_owned());
    state
        .approval_gate
        .approve(&Action::OpenLocalPty { program })
        .await
        .map_err(redacted_error)?;

    let (mut handle, receiver) = state
        .local_pty
        .spawn(spec, platform::PtySize::new(cols, rows))
        .map_err(|error| error.to_string())?;
    let end = handle.take_end();
    let session_id = Uuid::now_v7();
    if let Some(name) = plain {
        let _ = app.emit(
            "terminal-plain-shell",
            PlainShellNotice {
                session_id: session_id.to_string(),
                shell: name,
            },
        );
    }
    state.local_sessions.lock().await.insert(session_id, handle);
    if native_engine.unwrap_or(false) && terminal_metal::is_available() {
        state.native_terminal.create_session(
            session_id,
            cols as usize,
            rows as usize,
            native_config.unwrap_or_default(),
        );
    }
    let control = tmux_control.unwrap_or(false).then(|| {
        tmux_cc::register(
            session_id,
            cols,
            rows,
            Arc::clone(&state.sessions),
            Arc::clone(&state.local_sessions),
        )
    });
    let pump = output_pump::forward_output(
        session_id,
        receiver,
        end,
        secret,
        app,
        Arc::clone(&state.native_terminal),
        control,
    );
    let sessions = Arc::clone(&state.local_sessions);
    tauri::async_runtime::spawn(async move {
        pump.await;
        tmux_cc::remove(session_id);
        // Its tab may stay, but there is no terminal behind it any more.
        sessions.lock().await.remove(&session_id);
    });
    Ok(session_id.to_string())
}

#[tauri::command]
async fn terminal_input(
    state: State<'_, AppState>,
    input: State<'_, native_terminal::InputRouter>,
    session_id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    session_cmds::may_be_written(&state.manager, &data)?;
    let session_id = parse_uuid(&session_id, "session")?;
    // A native terminal's PTY has one queue. What the window types takes
    // its place in it. That queue translates control mode; this path does
    // it for the web view, which writes the pty itself.
    if state.native_terminal.has_session(session_id) {
        input.send(session_id, native_terminal::PtyMsg::Data(data));
        return input.written(session_id).await;
    }
    let data = tmux_cc::encode_input(session_id, data);
    if data.is_empty() {
        return Ok(());
    }
    pty_input::write(&state.sessions, &state.local_sessions, session_id, data).await
}

#[tauri::command]
async fn resize_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    session_cmds::refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    pty_input::resize(
        &state.sessions,
        &state.local_sessions,
        session_id,
        cols,
        rows,
    )
    .await?;
    if let Some(line) = tmux_cc::resize_command(session_id, cols, rows) {
        pty_input::write(&state.sessions, &state.local_sessions, session_id, line).await?;
    }
    Ok(())
}

#[tauri::command]
async fn close_terminal(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    tmux_cc::remove(session_id);
    state.native_terminal.dispose_session(session_id);
    tunnel::stop_session_tunnels(&state, session_id).await;
    // Every key of every terminal waits for this map, and a close can take a
    // second.
    let handle = state.sessions.lock().await.remove(&session_id);
    if let Some(handle) = handle {
        return handle.close().await.map_err(redacted_error);
    }
    let Some(handle) = state.local_sessions.lock().await.remove(&session_id) else {
        // It has ended by itself.
        return Ok(());
    };
    tokio::task::spawn_blocking(move || handle.close())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn respond_host_key(
    state: State<'_, AppState>,
    prompt_id: String,
    accepted: bool,
) -> Result<(), String> {
    let prompt_id = parse_uuid(&prompt_id, "prompt")?;
    state.prompts.respond(prompt_id, accepted)
}

/// Open a web page in the system browser (links, Help menu, release notes).
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    open_url::open(&url)
}

/// Locks the vault and closes what a locked vault may not leave open. The lock
/// button, a Mac that goes to sleep and one that locks its screen all end here;
/// the idle lock takes the same steps when the vault has locked itself.
///
/// The order matters. To close a session is to wait for its host, and a host
/// that takes nothing in may keep neither the vault open nor the app on screen.
async fn lock_vault(app: &AppHandle, state: &AppState) -> Result<VaultStatusDto, String> {
    // First of all: from here on nothing reaches a host, not even on a
    // connection that is open, and a terminal that closes leaves none behind.
    state.manager.set_locked(true);
    let locked = state.repo.vault().lock().await;
    let told = tell_vault_status(app, state).await;
    close_behind_lock(state).await;
    locked.map_err(redacted_error)?;
    told
}

/// Tells every window how the vault stands, and that it is locked if it is.
async fn tell_vault_status(app: &AppHandle, state: &AppState) -> Result<VaultStatusDto, String> {
    let status = state.repo.vault().status().await.map_err(redacted_error)?;
    let dto = VaultStatusDto::from(&status);
    let _ = app.emit("vault-status", dto.clone());
    if !dto.unlocked {
        let _ = app.emit("vault-locked", ());
    }
    Ok(dto)
}

/// Closes the terminals on hosts, the file browsers, the tunnels and the
/// connections they used, and takes the vault's key away from the sync client.
/// The native terminals are hidden and keep what they show: those of this
/// computer live on, and a tab on a host gets its session back in the same one.
///
/// All of it begins at once. A host can take a second to say goodbye, and what
/// is opened after an unlock in that second is not to be closed with the rest.
async fn close_behind_lock(state: &AppState) {
    state.native_terminal.set_all_hidden(true);
    state.prompts.clear();
    let terminals = async {
        let sessions = std::mem::take(&mut *state.sessions.lock().await);
        let mut closing = tokio::task::JoinSet::new();
        for handle in sessions.into_values() {
            closing.spawn(async move {
                let _ = handle.close().await;
            });
        }
        while closing.join_next().await.is_some() {}
    };
    tokio::join!(
        sync::forget_vault_auth(state),
        terminals,
        sftp::close_all_sftp(state),
        tunnel::close_all_tunnels(state),
        state.manager.drain_pool(None),
    );
}

pub(crate) fn parse_uuid(value: &str, kind: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value).map_err(|_| format!("invalid {kind} id"))
}

fn parse_optional_uuid(value: Option<&str>, kind: &str) -> Result<Option<Uuid>, String> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Ok(Some(parse_uuid(value, kind)?)),
        None => Ok(None),
    }
}

fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        return platform_desktop::home_dir().unwrap_or_else(|_| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/")
        && let Ok(home) = platform_desktop::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(path)
}

pub(crate) fn redacted_error(error: ssh_client_core::Error) -> String {
    match error {
        ssh_client_core::Error::AuthenticationFailed => "authentication failed".to_string(),
        ssh_client_core::Error::IncorrectPassword => "incorrect master password".to_string(),
        ssh_client_core::Error::VaultLocked => "vault is locked".to_string(),
        ssh_client_core::Error::VaultAlreadyExists => "vault already exists".to_string(),
        ssh_client_core::Error::VaultNotFound => "vault does not exist".to_string(),
        ssh_client_core::Error::RecoveryUnavailable => "vault recovery is unavailable".to_string(),
        ssh_client_core::Error::TransferCancelled => "transfer cancelled".to_string(),
        ssh_client_core::Error::HostKeyMismatch { .. } => {
            "host key changed; connection refused".to_string()
        }
        ssh_client_core::Error::HostKeyRejected => "host key was not accepted".to_string(),
        ssh_client_core::Error::InvalidKey(msg) => format!("invalid private key: {msg}"),
        _ => error.to_string(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything uses AppKit or looks for the data of a person.
    #[cfg(all(debug_assertions, feature = "dev-profile"))]
    dev_profile::prepare();

    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_target(false)
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_decoration::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let app_handle = app.handle().clone();
            app.set_menu(app_menu::build(app)?)?;
            app_menu::wire_menu_events(app.handle());
            webview_chrome::harden_all_webviews(app.handle());
            #[cfg(target_os = "macos")]
            terminal_metal::key_repeat::register();
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            let paths = dev_profile::paths();
            #[cfg(not(all(debug_assertions, feature = "dev-profile")))]
            let paths = Arc::new(
                platform_desktop::DesktopAppPaths::new()
                    .map_err(|e| std::io::Error::other(e.to_string()))?,
            );
            let sync_settings = sync::load_settings(&paths.data_dir());
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            let secrets = dev_profile::secrets();
            #[cfg(not(all(debug_assertions, feature = "dev-profile")))]
            let secrets: Arc<dyn platform::SecretStore> =
                Arc::new(platform_desktop::KeyringSecretStore::new());
            let vault = Arc::new(
                Vault::open(
                    Arc::clone(&paths) as Arc<dyn platform::AppPaths>,
                    Arc::clone(&secrets),
                )
                .map_err(|e| std::io::Error::other(e.to_string()))?,
            );
            let http_backend = Arc::new(Mutex::new(None));
            let sync_engine = {
                let mut slot = http_backend
                    .try_lock()
                    .expect("http_backend unused during setup");
                sync::build_engine(Arc::clone(&vault), &sync_settings, &mut slot)
            };
            let repo = Arc::new(VaultRepository::new(Arc::clone(&vault)));

            // A device that has sync configured but no vault yet (fresh install
            // or a reset) adopts the shared header so the same master password
            // unlocks the synced rows.
            if let Some(engine) = sync_engine.clone() {
                let boot_app = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    match engine.bootstrap_from_backend_if_needed().await {
                        Ok(true) => {
                            tracing::info!("adopted synced vault header");
                            let _ = boot_app.emit("vault-header-adopted", ());
                        }
                        Ok(false) => {}
                        Err(err) => tracing::warn!(%err, "sync bootstrap failed"),
                    }
                });
            }
            let prompts = Arc::new(host_key_prompts::PromptBroker::new(app_handle.clone()));
            let approval_gate: Arc<dyn ApprovalGate> = Arc::new(AlwaysApprove);
            let manager = Arc::new(SessionManager::new(
                Arc::clone(&repo) as Arc<dyn ssh_client_core::ssh::HostStore>,
                Arc::clone(&repo) as Arc<dyn ssh_client_core::ssh::AuthProvider>,
                Arc::clone(&prompts) as Arc<dyn HostKeyPolicy>,
                Arc::clone(&approval_gate),
            ));

            let sessions: Sessions = Arc::new(Mutex::new(HashMap::new()));
            let local_pty: Arc<dyn platform::LocalPty> =
                Arc::new(platform_desktop::DesktopLocalPty);
            let local_sessions: LocalSessions = Arc::new(Mutex::new(HashMap::new()));
            let native_terminal = native_terminal::build_manager(
                app_handle.clone(),
                Arc::clone(&sessions),
                Arc::clone(&local_sessions),
            );
            let sftp_sessions = Arc::new(Mutex::new(HashMap::new()));
            let active_transfers = Arc::new(Mutex::new(HashMap::new()));
            let tunnels = Arc::new(Mutex::new(HashMap::new()));
            let session_hosts = Arc::new(Mutex::new(HashMap::new()));
            app.manage(AppState {
                paths: Arc::clone(&paths) as Arc<dyn platform::AppPaths>,
                repo: Arc::clone(&repo),
                manager: Arc::clone(&manager),
                sessions: Arc::clone(&sessions),
                local_pty,
                local_sessions,
                native_terminal: Arc::clone(&native_terminal),
                approval_gate,
                sftp_sessions: Arc::clone(&sftp_sessions),
                active_transfers: Arc::clone(&active_transfers),
                tunnels: Arc::clone(&tunnels),
                session_hosts: Arc::clone(&session_hosts),
                prompts: Arc::clone(&prompts),
                sync_settings: Arc::new(Mutex::new(sync_settings)),
                sync_engine: Arc::new(Mutex::new(sync_engine)),
                http_backend,
                background_sync_gen: Arc::new(AtomicU64::new(0)),
                alerts: Arc::new(alerts::AlertRuntime::new()),
            });
            alerts::ensure_started(app_handle.clone());

            // Periodic background sync while unlocked. A live event stream, when
            // the server has one, pulls as soon as another device pushes. The
            // timer stays: it is the fallback when that stream is missing.
            let sync_app = app_handle.clone();
            let sync_vault = Arc::clone(&vault);
            let sync_engine_slot = app.state::<AppState>().sync_engine.clone();
            let nudge_engine = sync_engine_slot.clone();
            let nudge_app = sync_app.clone();
            let nudge_vault = Arc::clone(&sync_vault);
            let http_slot = app.state::<AppState>().http_backend.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    if !nudge_vault.is_unlocked().await.unwrap_or(false) {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        continue;
                    }
                    let http = http_slot.lock().await.clone();
                    let Some(http) = http else {
                        tokio::time::sleep(sync::BACKGROUND_SYNC_INTERVAL).await;
                        continue;
                    };
                    let watch = http
                        .wait_for_vault_change(sync::BACKGROUND_SYNC_INTERVAL)
                        .await;
                    if !matches!(watch, ssh_client_core::sync::VaultWatch::Changed(_)) {
                        let pause =
                            if matches!(watch, ssh_client_core::sync::VaultWatch::Unavailable) {
                                sync::BACKGROUND_SYNC_INTERVAL
                            } else {
                                // Timed out or the stream closed. Reconnect, but
                                // not in a tight loop if it dies immediately.
                                Duration::from_secs(1)
                            };
                        tokio::time::sleep(pause).await;
                        continue;
                    }
                    if !nudge_vault.is_unlocked().await.unwrap_or(false) {
                        continue;
                    }
                    let engine = nudge_engine.lock().await.clone();
                    let Some(engine) = engine else {
                        continue;
                    };
                    if let Err(err) = sync::run_and_emit(&nudge_app, &engine).await {
                        tracing::debug!(%err, "sync nudge skipped");
                    }
                }
            });
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(sync::BACKGROUND_SYNC_INTERVAL);
                ticker.tick().await; // skip immediate first tick
                loop {
                    ticker.tick().await;
                    if !sync_vault.is_unlocked().await.unwrap_or(false) {
                        continue;
                    }
                    let engine = {
                        let guard = sync_engine_slot.lock().await;
                        guard.clone()
                    };
                    let Some(engine) = engine else {
                        continue;
                    };
                    if let Err(err) = sync::run_and_emit(&sync_app, &engine).await {
                        tracing::debug!(%err, "interval sync skipped");
                    }
                }
            });

            // Periodic idle-lock watcher.
            let idle_app = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let state = idle_app.state::<AppState>();
                let vault = state.repo.vault();
                let mut ticker = tokio::time::interval(IDLE_CHECK);
                let mut was_unlocked = false;
                loop {
                    tokio::select! {
                        _ = ticker.tick() => {}
                        () = vault.locked_itself() => {}
                    }
                    // Asking is what locks a vault that has been idle.
                    if vault.is_unlocked().await.unwrap_or(false) {
                        was_unlocked = true;
                        continue;
                    }
                    state.manager.set_locked(true);
                    if vault.is_unlocked().await.unwrap_or(false) {
                        // Unlocked in between, and the word of that came first.
                        state.manager.set_locked(false);
                        continue;
                    }
                    // A lock is news even when there is nothing to close: with
                    // only local terminals open the app went on as before.
                    if std::mem::take(&mut was_unlocked) {
                        let _ = tell_vault_status(&idle_app, &state).await;
                    }
                    close_behind_lock(&state).await;
                }
            });

            // Best-effort power monitor → lock.
            let power = platform_desktop::DesktopPowerMonitor;
            if platform::PowerMonitor::is_available(&power)
                && let Ok(rx) = platform::PowerMonitor::subscribe(&power)
            {
                let power_app = app_handle.clone();
                std::thread::spawn(move || {
                    while let Ok(event) = rx.recv() {
                        if matches!(
                            event,
                            platform::PowerEvent::Suspend | platform::PowerEvent::ScreenLocked
                        ) {
                            let state = power_app.state::<AppState>();
                            let _ = tauri::async_runtime::block_on(lock_vault(&power_app, &state));
                        }
                    }
                });
            }

            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            dev_profile::start(app, &vault, &manager)?;

            Ok(())
        })
        .manage(dropped_files::DroppedFiles::default())
        .on_window_event(|window, event| {
            window
                .state::<dropped_files::DroppedFiles>()
                .note(window.label(), event);
            if let tauri::WindowEvent::Focused(true) = event {
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    webview_chrome::harden_webview(&webview);
                }
                let app = window.app_handle().clone();
                let state = window.state::<AppState>();
                sync::schedule_background_sync(app, &state);
            }
            // macOS convention: the red close button hides the window; the app
            // (and its SSH sessions) keeps running until Quit (⌘Q / menu).
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            vault_status,
            vault_create,
            vault_unlock,
            vault_recover,
            vault_change_password,
            vault_lock,
            publish_agent_alert,
            set_alert_prefs,
            vault_get_idle_lock_secs,
            vault_set_idle_lock_secs,
            activate_custom_titlebar,
            restore_native_titlebar,
            platform_system_accent,
            window_material_capabilities,
            window_apply_material,
            list_hosts,
            list_projects,
            list_agents,
            create_project,
            update_project,
            delete_project,
            prepare_project_byok,
            touch_project_opened,
            list_running_sessions,
            mark_project_running,
            end_running_session,
            assist::list_assist_presets,
            assist::assist_test_provider,
            assist::list_api_keys,
            assist::create_api_key,
            assist::update_api_key,
            assist::delete_api_key,
            assist::assist_propose,
            assist::assist_ask,
            assist::assist_builtin_status,
            assist::assist_builtin_ask,
            assist::assist_explain,
            preview_ssh_config,
            import_ssh_config,
            create_host,
            update_host,
            set_host_tags,
            delete_host,
            identity_list,
            identity_pick_key_file,
            identity_probe,
            identity_import,
            identity_rename,
            identity_set_sync_secret,
            identity_delete,
            open_terminal,
            open_local_terminal,
            terminal_input,
            shell_line::complete_line,
            shell_line::edit_line,
            shell_line::ask_history,
            resize_terminal,
            close_terminal,
            native_terminal::native_terminal_available,
            native_terminal::native_terminal_attach,
            native_terminal::native_terminal_set_frame,
            native_terminal::native_terminal_set_all_hidden,
            native_terminal::native_terminal_focus,
            native_terminal::native_terminal_update_config,
            native_terminal::native_terminal_paste,
            native_terminal::native_terminal_get_selection,
            native_terminal::native_terminal_copy_selection,
            native_terminal::native_terminal_clear,
            native_terminal::native_terminal_reset,
            native_terminal::native_terminal_search,
            native_terminal::native_terminal_clear_search,
            native_terminal::native_terminal_recent_text,
            native_terminal::native_terminal_dispose,
            mux::ensure_local_mux,
            mux::detect_local_mux,
            mux::install_local_mux,
            mux::probe_host_tools,
            mux::terminal_session_alive,
            mux::kill_mux_session,
            mux::prune_stale_running_sessions,
            mux::poll_session_watches,
            mux::set_dock_badge,
            respond_host_key,
            open_external,
            sftp::local_home,
            sftp::local_list,
            sftp::local_mkdir,
            sftp::local_rename,
            sftp::local_remove,
            sftp::sftp_open,
            sftp::sftp_close,
            sftp::sftp_remote_list,
            sftp::sftp_remote_canonicalize,
            sftp::sftp_remote_mkdir,
            sftp::sftp_remote_rename,
            sftp::sftp_remote_remove,
            sftp::sftp_remote_create_dir_entry,
            sftp::sftp_transfer,
            sftp::sftp_cancel_transfer,
            tunnel::tunnel_list,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            sync::sync_status,
            sync::sync_configure_file,
            sync::sync_configure_http,
            sync::sync_disable,
            sync::sync_pick_folder,
            sync::sync_join_http,
            sync::sync_now,
            sync::sync_set_device_sync,
            sync::copy_identity_secret,
            updater::update_check,
            updater::update_install,
            output_pump::terminal_ack,
            session_cmds::vault_note_activity,
            session_cmds::mux_pane_state,
            session_cmds::mux_kept_output,
            session_cmds::probe_session,
            session_cmds::attach_terminal,
            session_cmds::open_kept_terminal,
            session_cmds::end_other_clients,
            session_cmds::terminal_client,
            open_sessions::note_shown_sessions,
            open_sessions::open_sessions,
            open_sessions::redraw_terminal,
            launch_files::write_launch_script,
            launch_files::discard_launch_files,
            mux::list_mux_sessions,
            mux::end_idle_mux_session,
            session_cmds::mux_kept_rows,
            session_cmds::mux_clear,
            fonts::list_fixed_width_fonts,
            dropped_files::read_dropped_file,
            open_file::file_editors,
            open_file::find_files,
            open_file::open_file,
            native_terminal::native_terminal_set_visible,
            native_terminal::native_terminal_input_written,
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            dev_profile::dev_bridge,
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            dev_profile::dev_unlock,
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            dev_profile::dev_picture,
            #[cfg(all(debug_assertions, feature = "dev-profile"))]
            dev_profile::dev_presence,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Tauri application")
        .run(|app, event| {
            // Dock icon click (macOS) re-shows the hidden main window.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event
                && let Some(window) = app.get_webview_window("main")
            {
                let _ = window.show();
                let _ = window.set_focus();
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use ssh_client_core::model::SecretString;

    /// The lock button, sleep and the idle lock once had a copy each of what
    /// is closed. Only one of them hid the native terminals, and the idle lock
    /// told the app nothing when there was nothing to close.
    #[test]
    fn every_lock_takes_the_same_steps() {
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let source = &source[..source.find("#[cfg(test)]\nmod tests {").unwrap()];
        for once in [
            ".vault().lock().await",
            "emit(\"vault-locked\"",
            "set_all_hidden(true)",
            "drain_pool(None)",
            "close_all_sftp(",
            "close_all_tunnels(",
            "forget_vault_auth(",
        ] {
            assert_eq!(source.matches(once).count(), 1, "{once}");
        }
        let body = |head: &str| {
            let start = source.find(head).expect(head);
            let end = source[start..].find("\n}\n").expect(head);
            &source[start..start + end]
        };
        // Nothing is waited for before the keys are gone and the app knows.
        let lock = body("async fn lock_vault(");
        let steps = [
            "set_locked(true)",
            ".lock().await",
            "tell_vault_status(",
            "close_behind_lock(",
        ];
        let found: Vec<usize> = steps
            .iter()
            .map(|step| lock.find(step).expect(step))
            .collect();
        assert!(found.is_sorted(), "{found:?}");
        assert!(body("async fn vault_lock(").contains("lock_vault(&app, &state).await"));
        let watchers = &source[source.find("// Periodic idle-lock watcher.").unwrap()..];
        assert!(watchers.contains("vault.locked_itself()"));
        assert!(watchers.contains("tell_vault_status(&idle_app, &state).await"));
        assert!(watchers.contains("close_behind_lock(&state).await"));
        assert!(watchers.contains("block_on(lock_vault(&power_app, &state))"));
    }

    /// The page behind the lock screen is still there, and so is whatever runs
    /// in it. What it could do with a shell, or with the lock itself, is
    /// refused here, whatever the page thinks of the lock.
    #[test]
    fn what_works_with_a_terminal_asks_for_the_lock_first() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = include_str!("native_terminal.rs").replace("\r\n", "\n");
        let files = include_str!("open_file.rs").replace("\r\n", "\n");
        let dropped = include_str!("dropped_files.rs").replace("\r\n", "\n");
        for (source, command, asks) in [
            (lib.as_str(), "async fn terminal_input(", "may_be_written("),
            (lib.as_str(), "async fn resize_terminal(", "refuse_locked("),
            (
                lib.as_str(),
                "async fn open_local_terminal(",
                "ensure_unlocked(",
            ),
            (
                lib.as_str(),
                "fn vault_set_idle_lock_secs(",
                "refuse_locked(",
            ),
            (files.as_str(), "async fn find_files(", "refuse_locked("),
            (files.as_str(), "async fn open_file(", "refuse_locked("),
            (
                dropped.as_str(),
                "async fn read_dropped_file(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_focus(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_paste(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_get_selection(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_copy_selection(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_clear(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_reset(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_search(",
                "refuse_locked(",
            ),
            (
                native.as_str(),
                "fn native_terminal_recent_text(",
                "refuse_locked(",
            ),
        ] {
            let body = source.split_once(command).expect(command).1;
            let body = body.split_once("> {\n").expect(command).1;
            let first = body.lines().next().expect(command);
            assert!(first.contains(asks), "{command} {first}");
        }
        let shown = native.split_once("fn native_terminal_set_all_hidden(");
        let shown = shown.expect("the command").1;
        assert!(shown[..shown.find("\n}\n").unwrap()].contains("refuse_locked("));
    }

    #[test]
    fn export_bindings() {
        let cfg = ts_rs::Config::default();
        HostSummaryDto::export_all(&cfg).unwrap();
        OpenTerminalResultDto::export_all(&cfg).unwrap();
        IdentitySummaryDto::export_all(&cfg).unwrap();
        DependentHostDto::export_all(&cfg).unwrap();
        IdentityDeleteResultDto::export_all(&cfg).unwrap();
        IdentityProbeDto::export_all(&cfg).unwrap();
        ProjectSummaryDto::export_all(&cfg).unwrap();
        ProjectLocationDto::export_all(&cfg).unwrap();
        AgentSpecDto::export_all(&cfg).unwrap();
        ByokEnvHandleDto::export_all(&cfg).unwrap();
        RunningSessionSummaryDto::export_all(&cfg).unwrap();
        AgentAttentionState::export_all(&cfg).unwrap();
        assist::export_bindings(&cfg);
        mux::export_bindings(&cfg);
        open_sessions::export_bindings(&cfg);
        native_terminal::export_bindings(&cfg);
        tunnel::export_bindings(&cfg);
        VaultStatusDto::export_all(&cfg).unwrap();
        SshConfigHostDto::export_all(&cfg).unwrap();
        SshConfigPreviewDto::export_all(&cfg).unwrap();
        HostKeyPrompt::export_all(&cfg).unwrap();
        terminal_event::export_bindings(&cfg);
        sync::SyncStatusDto::export_all(&cfg).unwrap();
        sync::SyncReportDto::export_all(&cfg).unwrap();
        sync::SyncJoinResultDto::export_all(&cfg).unwrap();
        updater::UpdateInfoDto::export_all(&cfg).unwrap();
        sftp::export_bindings(&cfg);
    }

    #[test]
    fn redacted_errors_hide_internal_variants() {
        assert_eq!(
            redacted_error(ssh_client_core::Error::IncorrectPassword),
            "incorrect master password"
        );
        assert_eq!(
            redacted_error(ssh_client_core::Error::VaultLocked),
            "vault is locked"
        );
        assert_eq!(
            redacted_error(ssh_client_core::Error::RecoveryUnavailable),
            "vault recovery is unavailable"
        );
    }

    #[test]
    fn dto_status_exposes_no_secrets() {
        let status = VaultStatusDto {
            exists: true,
            unlocked: false,
            recovery_available: true,
        };
        assert!(status.exists);
        assert!(!status.unlocked);
        assert!(status.recovery_available);
        let debug = format!("{status:?}");
        assert!(!debug.to_lowercase().contains("password"));
    }

    #[test]
    fn host_dto_never_embeds_password() {
        let dto = HostSummaryDto {
            use_default_keys: false,
            id: "id".into(),
            label: "lab".into(),
            hostname: "127.0.0.1".into(),
            port: 22,
            username: "user".into(),
            has_password: true,
            identity_id: None,
            auth_kind: "password".into(),
            sync_secret: false,
            color: Some("#70A5F5".into()),
            tags: vec!["lab".into()],
            shell_integration: true,
            tunnels: vec![],
            forward_agent: false,
            last_connected_at: None,
        };
        assert!(dto.has_password);
        let debug = format!("{dto:?}");
        assert!(!debug.contains("testpass"));
        assert!(!debug.contains("must-not-leak"));
        let _ = SecretString::new("must-not-leak");
    }
}
