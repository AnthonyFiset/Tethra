//! Port-forward tunnel IPC.
//!
//! A tunnel belongs to its host, not to the terminal it was started from: its
//! port can be bound once, however many terminals are open there. The host's
//! automatic tunnels start with its first terminal, and everything that runs
//! stops with its last one. A window names a host by one of its terminals.
//!
//! A tunnel has a connection of its own, which can end while the terminals go on
//! with theirs, or come back with new ones: see [`watch_over`].

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ssh_client_core::model::{TunnelDefinition, TunnelDirection};
use ssh_client_core::ssh::{TunnelHandle, TunnelOpener};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{Mutex, Notify};
use ts_rs::TS;
use uuid::Uuid;

use crate::{AppState, parse_uuid, redacted_error};

/// The tunnels that run, by host and tunnel. Whoever needs both maps takes
/// [`SessionHosts`] first.
pub type TunnelRuntimes = Arc<Mutex<HashMap<(Uuid, Uuid), LiveTunnel>>>;
/// The host of every terminal that is open on one.
pub type SessionHosts = Arc<Mutex<HashMap<Uuid, Uuid>>>;

pub struct LiveTunnel {
    pub handle: TunnelHandle,
    pub bound_port: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct TunnelDefinitionDto {
    pub id: String,
    pub label: String,
    /// `local` | `remote`
    pub direction: String,
    pub bind_port: u16,
    pub target_host: String,
    pub target_port: u16,
    pub auto_start: bool,
    pub allow_lan: bool,
}

impl From<&TunnelDefinition> for TunnelDefinitionDto {
    fn from(def: &TunnelDefinition) -> Self {
        Self {
            id: def.id.to_string(),
            label: def.label.clone(),
            direction: match def.direction {
                TunnelDirection::Local => "local".into(),
                TunnelDirection::Remote => "remote".into(),
            },
            bind_port: def.bind_port,
            target_host: def.target_host.clone(),
            target_port: def.target_port,
            auto_start: def.auto_start,
            allow_lan: def.allow_lan,
        }
    }
}

impl TunnelDefinitionDto {
    pub fn into_core(self) -> Result<TunnelDefinition, String> {
        let id = parse_uuid(&self.id, "tunnel")?;
        let direction = match self.direction.as_str() {
            "local" => TunnelDirection::Local,
            "remote" => TunnelDirection::Remote,
            other => return Err(format!("unknown tunnel direction: {other}")),
        };
        if self.bind_port == 0 || self.target_port == 0 {
            return Err("ports must be between 1 and 65535".into());
        }
        let target_host = self.target_host.trim();
        if target_host.is_empty() {
            return Err("target host is required".into());
        }
        Ok(TunnelDefinition {
            id,
            label: if self.label.trim().is_empty() {
                format!(
                    "{}:{} → {}:{}",
                    if direction == TunnelDirection::Local {
                        "local"
                    } else {
                        "remote"
                    },
                    self.bind_port,
                    target_host,
                    self.target_port
                )
            } else {
                self.label.trim().to_string()
            },
            direction,
            bind_port: self.bind_port,
            target_host: target_host.to_string(),
            target_port: self.target_port,
            auto_start: self.auto_start,
            allow_lan: self.allow_lan,
        })
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct TunnelStatusDto {
    pub session_id: String,
    pub tunnel_id: String,
    pub label: String,
    pub direction: String,
    pub bind_port: u16,
    pub target_host: String,
    pub target_port: u16,
    pub auto_start: bool,
    pub allow_lan: bool,
    /// `stopped` | `starting` | `active` | `error`
    pub state: String,
    pub bound_port: Option<u16>,
    pub error: Option<String>,
    /// Address useful for local forwards (`http://localhost:<port>`).
    pub local_url: Option<String>,
}

fn opener(state: &AppState) -> TunnelOpener {
    TunnelOpener::new(
        Arc::clone(&state.repo) as Arc<dyn ssh_client_core::ssh::HostStore>,
        Arc::clone(&state.repo) as Arc<dyn ssh_client_core::ssh::AuthProvider>,
        Arc::clone(&state.prompts) as Arc<dyn ssh_client_core::ssh::HostKeyPolicy>,
        Arc::clone(&state.approval_gate),
    )
}

/// Notes that a terminal is open on a host. `true` for the host's first.
fn count_terminal(hosts: &mut HashMap<Uuid, Uuid>, session_id: Uuid, host_id: Uuid) -> bool {
    let first = !hosts.values().any(|host| *host == host_id);
    hosts.insert(session_id, host_id);
    first
}

/// Notes that a terminal is gone. The host, if that was its last one.
fn terminal_closed(hosts: &mut HashMap<Uuid, Uuid>, session_id: Uuid) -> Option<Uuid> {
    let host_id = hosts.remove(&session_id)?;
    let last = !hosts.values().any(|host| *host == host_id);
    last.then_some(host_id)
}

/// A terminal has ended or is being closed. With the last one of a host its
/// tunnels stop and give their ports back. Does nothing the second time.
pub async fn stop_session_tunnels(state: &AppState, session_id: Uuid) {
    let mut hosts = state.session_hosts.lock().await;
    let Some(host_id) = terminal_closed(&mut hosts, session_id) else {
        return;
    };
    let stopped: Vec<LiveTunnel> = {
        let mut live = state.tunnels.lock().await;
        live.extract_if(|(host, _), _| *host == host_id)
            .map(|(_, tunnel)| tunnel)
            .collect()
    };
    // The next terminal there waits for the map, and finds the ports free.
    stop_all(stopped).await;
}

/// Stops them side by side: every new terminal waits until that is done.
async fn stop_all(tunnels: Vec<LiveTunnel>) {
    let stops = tunnels.into_iter().map(|live| live.handle.stop());
    let stops: Vec<_> = stops.map(tauri::async_runtime::spawn).collect();
    for stop in stops {
        let _ = stop.await;
    }
}

/// Tells every terminal of a host about one of its tunnels.
async fn tell_terminals(
    app: &AppHandle,
    state: &AppState,
    host_id: Uuid,
    status: &TunnelStatusDto,
) {
    let hosts = state.session_hosts.lock().await;
    for session_id in hosts
        .iter()
        .filter(|(_, host)| **host == host_id)
        .map(|(id, _)| id)
    {
        let status = TunnelStatusDto {
            session_id: session_id.to_string(),
            ..status.clone()
        };
        let _ = app.emit("tunnel-changed", status);
    }
}

pub async fn close_all_tunnels(state: &AppState) {
    // Without a terminal on its host, one that is still starting stops itself.
    let mut hosts = state.session_hosts.lock().await;
    hosts.clear();
    let drained: Vec<LiveTunnel> = {
        let mut guard = state.tunnels.lock().await;
        guard.drain().map(|(_, live)| live).collect()
    };
    stop_all(drained).await;
}

/// Notes that a terminal has opened on a host. `true`: it is the first one, and
/// the host's automatic tunnels start with it.
pub async fn terminal_opened(state: &AppState, session_id: Uuid, host_id: Uuid) -> bool {
    count_terminal(&mut *state.session_hosts.lock().await, session_id, host_id)
}

/// Start a host's automatic tunnels beside its first terminal. Failures are
/// reported to the terminals that are open there.
pub async fn auto_start_for_host(app: AppHandle, session_id: Uuid, host_id: Uuid) {
    let state = &*app.state::<AppState>();
    let app = &app;
    let host = match state.repo.get_host(host_id).await {
        Ok(host) => host,
        Err(err) => {
            tracing::warn!(%err, "auto-start tunnels: could not load host");
            return;
        }
    };
    for def in host.tunnels.into_iter().filter(|t| t.auto_start) {
        let tunnel_id = def.id;
        let label = def.label.clone();
        let direction = match def.direction {
            TunnelDirection::Local => "local",
            TunnelDirection::Remote => "remote",
        };
        let bind_port = def.bind_port;
        let target_host = def.target_host.clone();
        let target_port = def.target_port;
        let allow_lan = def.allow_lan;
        match start_tunnel(app, session_id, host_id, def).await {
            Ok(status) => {
                tell_terminals(app, state, host_id, &status).await;
            }
            Err(err) => {
                tracing::warn!(%err, "auto-start tunnel failed");
                tell_terminals(
                    app,
                    state,
                    host_id,
                    &TunnelStatusDto {
                        session_id: session_id.to_string(),
                        tunnel_id: tunnel_id.to_string(),
                        label,
                        direction: direction.into(),
                        bind_port,
                        target_host,
                        target_port,
                        auto_start: true,
                        allow_lan,
                        state: "error".into(),
                        bound_port: None,
                        error: Some(err),
                        local_url: None,
                    },
                )
                .await;
            }
        }
    }
}

/// Starts a tunnel and watches over it.
async fn start_tunnel(
    app: &AppHandle,
    session_id: Uuid,
    host_id: Uuid,
    def: TunnelDefinition,
) -> Result<TunnelStatusDto, String> {
    let state = app.state::<AppState>();
    let tunnel_id = def.id;
    if RESTARTS.has((host_id, tunnel_id)) {
        return Err("tunnel is already being started".into());
    }
    let (status, over) = start_tunnel_inner(&state, session_id, host_id, def).await?;
    tauri::async_runtime::spawn(watch_over(
        app.clone(),
        session_id,
        host_id,
        tunnel_id,
        over,
    ));
    Ok(status)
}

/// The tunnels that the app is starting again by itself. They are in no other
/// table, and their user can stop them all the same.
#[derive(Default)]
struct Restarts(std::sync::Mutex<HashMap<(Uuid, Uuid), Arc<Notify>>>);

static RESTARTS: LazyLock<Restarts> = LazyLock::new(Restarts::default);

impl Restarts {
    fn all(&self) -> MutexGuard<'_, HashMap<(Uuid, Uuid), Arc<Notify>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What this returns is notified when somebody stops it.
    fn begin(&self, key: (Uuid, Uuid)) -> Arc<Notify> {
        let stopped = Arc::new(Notify::new());
        self.all().insert(key, Arc::clone(&stopped));
        stopped
    }

    fn has(&self, key: (Uuid, Uuid)) -> bool {
        self.all().contains_key(&key)
    }

    fn stop(&self, key: (Uuid, Uuid)) {
        if let Some(stopped) = self.all().remove(&key) {
            stopped.notify_one();
        }
    }

    /// It has started, or not. `false`: somebody has stopped it.
    fn end(&self, key: (Uuid, Uuid)) -> bool {
        self.all().remove(&key).is_some()
    }
}

/// A tunnel whose connection ends sooner than this is not started again. It
/// would most likely go on like that.
const STARTED_FOR_GOOD: Duration = Duration::from_secs(60);

/// Waits until a tunnel is over. If its connection has ended by itself it is
/// started again, as long as a terminal is open on its host. When that does not
/// work, the terminals are told that it has stopped.
async fn watch_over(
    app: AppHandle,
    session_id: Uuid,
    host_id: Uuid,
    tunnel_id: Uuid,
    mut over: Over,
) {
    let state = &*app.state::<AppState>();
    let key = (host_id, tunnel_id);
    loop {
        let started = Instant::now();
        over.await;
        let mut live = state.tunnels.lock().await;
        // Whoever stops one takes it from the table first. Another one may be in
        // its place.
        if !live.get(&key).is_some_and(|live| live.handle.is_over()) {
            return;
        }
        live.remove(&key);
        drop(live);
        tracing::info!(%host_id, "the connection of a tunnel has ended");

        // As it is set up now.
        let host = state.repo.get_host(host_id).await;
        let def = host.ok().and_then(|host| {
            let mut tunnels = host.tunnels.into_iter();
            tunnels.find(|tunnel| tunnel.id == tunnel_id)
        });
        let Some(def) = def else { return };
        let again = if started.elapsed() < STARTED_FOR_GOOD {
            Err("the connection of this tunnel has ended".to_owned())
        } else {
            let stopped = RESTARTS.begin(key);
            tell_terminals(&app, state, host_id, &status_starting(session_id, &def)).await;
            let again = tokio::select! {
                () = stopped.notified() => return,
                again = start_tunnel_inner(state, session_id, host_id, def.clone()) => again,
            };
            if !RESTARTS.end(key) {
                // In the last moment.
                let live = state.tunnels.lock().await.remove(&key);
                if let Some(live) = live {
                    live.handle.stop().await;
                }
                return;
            }
            again
        };
        match again {
            Ok((status, next)) => {
                tell_terminals(&app, state, host_id, &status).await;
                over = next;
            }
            Err(error) => {
                // Somebody was faster.
                if !state.tunnels.lock().await.contains_key(&key) {
                    let status = TunnelStatusDto {
                        state: "error".into(),
                        error: Some(error),
                        ..status_stopped(session_id, &def)
                    };
                    tell_terminals(&app, state, host_id, &status).await;
                }
                return;
            }
        }
    }
}

/// Returns when a tunnel is over.
type Over = Pin<Box<dyn Future<Output = ()> + Send>>;

async fn start_tunnel_inner(
    state: &AppState,
    session_id: Uuid,
    host_id: Uuid,
    def: TunnelDefinition,
) -> Result<(TunnelStatusDto, Over), String> {
    let key = (host_id, def.id);
    if state.tunnels.lock().await.contains_key(&key) {
        return Err("tunnel is already active".into());
    }

    let then = state.manager.unlocked().map_err(redacted_error)?;
    let opener = opener(state);
    let handle = opener.start(host_id, &def).await.map_err(redacted_error)?;
    let bound_port = handle.bound_port;
    let over = Box::pin(handle.over());
    let status = status_active(session_id, &def, bound_port);
    // The connection took its time. By now the last terminal may be gone, or
    // another one may have started the same tunnel. And a lock may have come
    // and gone, with a new terminal on the host since.
    let hosts = state.session_hosts.lock().await;
    let mut live = state.tunnels.lock().await;
    let wanted = state.manager.is_still(then) && hosts.values().any(|host| *host == host_id);
    let refused = match live.entry(key) {
        _ if !wanted => "no terminal is open on this host any more",
        Entry::Occupied(_) => "tunnel is already active",
        Entry::Vacant(free) => {
            free.insert(LiveTunnel { handle, bound_port });
            return Ok((status, over));
        }
    };
    drop((hosts, live));
    handle.stop().await;
    Err(refused.into())
}

fn status_active(session_id: Uuid, def: &TunnelDefinition, bound_port: u16) -> TunnelStatusDto {
    let local_url = match def.direction {
        TunnelDirection::Local => Some(format!("http://localhost:{bound_port}")),
        TunnelDirection::Remote => None,
    };
    TunnelStatusDto {
        session_id: session_id.to_string(),
        tunnel_id: def.id.to_string(),
        label: def.label.clone(),
        direction: match def.direction {
            TunnelDirection::Local => "local".into(),
            TunnelDirection::Remote => "remote".into(),
        },
        bind_port: def.bind_port,
        target_host: def.target_host.clone(),
        target_port: def.target_port,
        auto_start: def.auto_start,
        allow_lan: def.allow_lan,
        state: "active".into(),
        bound_port: Some(bound_port),
        error: None,
        local_url,
    }
}

fn status_stopped(session_id: Uuid, def: &TunnelDefinition) -> TunnelStatusDto {
    TunnelStatusDto {
        session_id: session_id.to_string(),
        tunnel_id: def.id.to_string(),
        label: def.label.clone(),
        direction: match def.direction {
            TunnelDirection::Local => "local".into(),
            TunnelDirection::Remote => "remote".into(),
        },
        bind_port: def.bind_port,
        target_host: def.target_host.clone(),
        target_port: def.target_port,
        auto_start: def.auto_start,
        allow_lan: def.allow_lan,
        state: "stopped".into(),
        bound_port: None,
        error: None,
        local_url: None,
    }
}

fn status_starting(session_id: Uuid, def: &TunnelDefinition) -> TunnelStatusDto {
    TunnelStatusDto {
        state: "starting".into(),
        ..status_stopped(session_id, def)
    }
}

#[tauri::command]
pub async fn tunnel_list(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<TunnelStatusDto>, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    let host_id = state
        .session_hosts
        .lock()
        .await
        .get(&session_id)
        .copied()
        .ok_or_else(|| "no host associated with this terminal session".to_string())?;
    let host = state.repo.get_host(host_id).await.map_err(redacted_error)?;
    let live = state.tunnels.lock().await;
    Ok(host
        .tunnels
        .iter()
        .map(|def| {
            if let Some(runtime) = live.get(&(host_id, def.id)) {
                status_active(session_id, def, runtime.bound_port)
            } else if RESTARTS.has((host_id, def.id)) {
                status_starting(session_id, def)
            } else {
                status_stopped(session_id, def)
            }
        })
        .collect())
}

#[tauri::command]
pub async fn tunnel_start(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    tunnel_id: String,
) -> Result<TunnelStatusDto, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    let tunnel_id = parse_uuid(&tunnel_id, "tunnel")?;
    let host_id = state
        .session_hosts
        .lock()
        .await
        .get(&session_id)
        .copied()
        .ok_or_else(|| "no host associated with this terminal session".to_string())?;
    let host = state.repo.get_host(host_id).await.map_err(redacted_error)?;
    let def = host
        .tunnels
        .into_iter()
        .find(|t| t.id == tunnel_id)
        .ok_or_else(|| "tunnel definition not found on host".to_string())?;

    match start_tunnel(&app, session_id, host_id, def.clone()).await {
        Ok(status) => {
            tell_terminals(&app, &state, host_id, &status).await;
            Ok(status)
        }
        Err(err) => {
            let mut failed = status_stopped(session_id, &def);
            failed.state = "error".into();
            failed.error = Some(err.clone());
            tell_terminals(&app, &state, host_id, &failed).await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn tunnel_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    tunnel_id: String,
) -> Result<TunnelStatusDto, String> {
    let session_id = parse_uuid(&session_id, "session")?;
    let tunnel_id = parse_uuid(&tunnel_id, "tunnel")?;
    let host_id = state
        .session_hosts
        .lock()
        .await
        .get(&session_id)
        .copied()
        .ok_or_else(|| "no host associated with this terminal session".to_string())?;
    let host = state.repo.get_host(host_id).await.map_err(redacted_error)?;
    let def = host
        .tunnels
        .iter()
        .find(|t| t.id == tunnel_id)
        .cloned()
        .ok_or_else(|| "tunnel definition not found on host".to_string())?;

    let key = (host_id, tunnel_id);
    RESTARTS.stop(key);
    if let Some(live) = state.tunnels.lock().await.remove(&key) {
        live.handle.stop().await;
    }
    let status = status_stopped(session_id, &def);
    tell_terminals(&app, &state, host_id, &status).await;
    Ok(status)
}

#[allow(dead_code)] // called from `tests::export_bindings`
pub fn export_bindings(cfg: &ts_rs::Config) {
    TunnelDefinitionDto::export_all(cfg).unwrap();
    TunnelStatusDto::export_all(cfg).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_tunnel_that_is_being_started_again_can_be_stopped() {
        let all = Restarts::default();
        let key = (Uuid::new_v4(), Uuid::new_v4());
        let stopped = all.begin(key);
        assert!(all.has(key));
        all.stop(key);
        // Also where nobody waits for the word yet.
        stopped.notified().await;
        assert!(!all.has(key) && !all.end(key));

        all.begin(key);
        all.stop((key.1, key.0));
        assert!(all.end(key), "nobody has stopped this one");
        assert!(!all.has(key));
    }

    #[test]
    fn a_hosts_tunnels_start_with_its_first_terminal_and_stop_with_its_last() {
        let mut hosts = HashMap::new();
        let [web, db, one, two, three] = std::array::from_fn(|_| Uuid::new_v4());
        assert!(count_terminal(&mut hosts, one, web));
        assert!(!count_terminal(&mut hosts, two, web));
        assert!(count_terminal(&mut hosts, three, db));

        assert_eq!(terminal_closed(&mut hosts, one), None);
        // Its end was noticed first, and then its tab was closed.
        assert_eq!(terminal_closed(&mut hosts, one), None);
        assert_eq!(terminal_closed(&mut hosts, two), Some(web));
        assert_eq!(terminal_closed(&mut hosts, two), None);
        assert_eq!(terminal_closed(&mut hosts, three), Some(db));

        assert!(count_terminal(&mut hosts, one, web));
    }
}
