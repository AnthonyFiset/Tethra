//! HTTP sync server (axum) with request metrics.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use ssh_client_core::sync::{FileBackend, SyncBackend, SyncCursor, SyncItem, SyncedVaultHeader};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use uuid::Uuid;

use crate::alerts::Alerts;
use crate::config::Config;
use crate::device_auth;
use crate::notify::VaultHub;
use crate::stores::RuntimeStores;
use crate::updates;

#[derive(Debug, Default)]
pub struct Metrics {
    pub pull: AtomicU64,
    pub push: AtomicU64,
    pub header_get: AtomicU64,
    pub header_put: AtomicU64,
    /// Unix millis of last authenticated request; 0 if never.
    pub last_activity_ms: AtomicU64,
    pub last_kind: AtomicU64,
}

pub const KIND_PULL: u64 = 1;
pub const KIND_PUSH: u64 = 2;
pub const KIND_HEADER_GET: u64 = 3;
pub const KIND_HEADER_PUT: u64 = 4;

impl Metrics {
    fn touch(&self, kind: u64) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.last_activity_ms.store(now, Ordering::Relaxed);
        self.last_kind.store(kind, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> MetricsSnapshot {
        MetricsSnapshot {
            pull: self.pull.load(Ordering::Relaxed),
            push: self.push.load(Ordering::Relaxed),
            header_get: self.header_get.load(Ordering::Relaxed),
            header_put: self.header_put.load(Ordering::Relaxed),
            last_activity_ms: self.last_activity_ms.load(Ordering::Relaxed),
            last_kind: self.last_kind.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct MetricsSnapshot {
    pub pull: u64,
    pub push: u64,
    pub header_get: u64,
    pub header_put: u64,
    pub last_activity_ms: u64,
    pub last_kind: u64,
}

impl MetricsSnapshot {
    pub fn last_kind_label(self) -> &'static str {
        match self.last_kind {
            KIND_PULL => "pull",
            KIND_PUSH => "push",
            KIND_HEADER_GET => "header get",
            KIND_HEADER_PUT => "header put",
            _ => "none",
        }
    }
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) backend: Arc<FileBackend>,
    pub(crate) token: Option<String>,
    pub(crate) metrics: Arc<Metrics>,
    pub(crate) data_dir: PathBuf,
    /// Base URL clients use to reach this server, for rewriting asset links.
    client_url: Option<String>,
    allow_enroll: bool,
    sessions: Arc<dyn crate::sessions::SessionStore>,
    rate_limit: Arc<dyn crate::rate_limit::AuthRateLimiter>,
    pub(crate) devices: Arc<dyn crate::device_store::DeviceAuthStore>,
    changes: Arc<VaultHub>,
    assist: Option<Arc<crate::assist::AssistRuntime>>,
    pub(crate) alerts: Arc<Alerts>,
}

#[derive(Deserialize)]
struct PullQuery {
    since: Option<String>,
}

#[derive(Serialize)]
struct PullResponse {
    items: Vec<SyncItem>,
    cursor: SyncCursor,
}

#[derive(Deserialize)]
struct PushRequest {
    items: Vec<SyncItem>,
    /// Revision the client last pulled. Absent for an old client.
    #[serde(default)]
    base_cursor: Option<SyncCursor>,
}

#[derive(Serialize)]
struct PushResponse {
    cursor: SyncCursor,
}

#[derive(Serialize)]
struct HealthzResponse {
    ok: bool,
    version: &'static str,
}

#[derive(Serialize)]
struct VaultHeaderPublic {
    salt: Vec<u8>,
    argon2: ssh_client_core::vault::Argon2Params,
}

#[derive(Deserialize)]
struct AuthKeyBody {
    /// Base64 of the 32-byte HKDF auth_key.
    auth_key: String,
}

#[derive(Serialize)]
struct AuthResponse {
    token: String,
    expires_in: u64,
}

pub async fn build_router(
    config: &Config,
    metrics: Arc<Metrics>,
    redis_url: Option<&str>,
    database_url: Option<&str>,
) -> Result<Router, String> {
    let stores = RuntimeStores::open(redis_url).await?;
    let devices = crate::device_store::open(database_url, &config.data_dir).await?;
    let changes = Arc::new(VaultHub::open(redis_url).await?);
    let assist = match crate::assist::AssistSettings::from_env() {
        Some(settings) => {
            tracing::info!(model = %settings.model, "assist upstream configured");
            Some(Arc::new(
                crate::assist::AssistRuntime::open(settings, redis_url).await?,
            ))
        }
        None => {
            tracing::info!("assist upstream not configured");
            None
        }
    };
    let alerts = Arc::new(Alerts::from_env(&config.data_dir));
    Ok(router_from(
        config, metrics, stores, devices, changes, assist, alerts,
    ))
}

fn router_from(
    config: &Config,
    metrics: Arc<Metrics>,
    stores: RuntimeStores,
    devices: Arc<dyn crate::device_store::DeviceAuthStore>,
    changes: Arc<VaultHub>,
    assist: Option<Arc<crate::assist::AssistRuntime>>,
    alerts: Arc<Alerts>,
) -> Router {
    let backend = Arc::new(FileBackend::new(&config.data_dir));
    let token = if config.token.is_empty() {
        None
    } else {
        Some(config.token.clone())
    };
    let state = AppState {
        backend,
        token,
        metrics,
        data_dir: config.data_dir.clone(),
        client_url: config.client_url.clone(),
        allow_enroll: config.allow_enroll,
        sessions: stores.sessions,
        rate_limit: stores.rate_limit,
        devices,
        changes,
        assist,
        alerts,
    };
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/vault-header", get(vault_header_public))
        .route("/v1/enroll", axum::routing::post(enroll))
        .route("/v1/auth", axum::routing::post(device_auth_login))
        .route("/v1/items", get(pull_items).post(push_items))
        .route("/v1/events", get(vault_events))
        .route("/v1/header", get(get_header).put(put_header))
        .merge(
            Router::new()
                .route("/v1/assist", get(assist_status).post(assist_complete))
                .layer(axum::extract::DefaultBodyLimit::max(
                    crate::assist::MAX_BODY_BYTES,
                )),
        )
        .route(
            "/v1/devices",
            get(crate::alerts::list_devices).post(crate::alerts::register_device),
        )
        .route(
            "/v1/devices/{device_id}",
            axum::routing::delete(crate::alerts::revoke_device),
        )
        .route(
            "/v1/alerts",
            axum::routing::post(crate::alerts::publish_alert),
        )
        .route(
            "/v1/alerts/token",
            axum::routing::post(crate::alerts::mint_token),
        )
        .route("/v1/alerts/stream", get(crate::alerts::alert_stream))
        // Unauthenticated: payloads are minisign-verified by the client, and
        // requiring the sync token here would block updates whenever a device
        // is misconfigured — exactly when it most needs to update.
        .route(
            "/updates/{target}/{arch}/{current_version}",
            get(check_update),
        )
        .route("/updates/download/{file}", get(download_update))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[cfg(test)]
pub(crate) fn build_router_with(
    config: &Config,
    metrics: Arc<Metrics>,
    alerts: Arc<Alerts>,
) -> Result<Router, String> {
    Ok(router_from(
        config,
        metrics,
        RuntimeStores::memory(),
        Arc::new(crate::device_store::FileDeviceAuthStore::new(
            config.data_dir.clone(),
        )),
        Arc::new(VaultHub::memory()),
        None,
        alerts,
    ))
}

pub async fn prepare_data_dir(data_dir: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("create data dir {}: {e}", data_dir.display()))?;
    let backend = FileBackend::new(data_dir);
    let _ = backend
        .pull(&SyncCursor::default())
        .await
        .map_err(|e| format!("init backend: {e}"))?;
    Ok(())
}

/// Run the HTTP server until `shutdown` becomes true or the listener fails.
pub async fn serve(
    config: Config,
    metrics: Arc<Metrics>,
    redis_url: Option<String>,
    database_url: Option<String>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    prepare_data_dir(&config.data_dir).await?;
    let addr = config.listen_addr()?;
    let app = build_router(
        &config,
        metrics,
        redis_url.as_deref(),
        database_url.as_deref(),
    )
    .await?;

    tracing::info!(
        listen = %addr,
        data = %config.data_dir.display(),
        "tethra sync server listening"
    );

    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))?;

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            loop {
                if *shutdown.borrow() {
                    break;
                }
                if shutdown.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .map_err(|e| format!("serve: {e}"))?;
    Ok(())
}

pub async fn serve_until_ctrl_c(
    config: Config,
    metrics: Arc<Metrics>,
    redis_url: Option<String>,
    database_url: Option<String>,
) -> Result<(), String> {
    let (tx, rx) = watch::channel(false);
    let server = serve(config, metrics, redis_url, database_url, rx);
    tokio::pin!(server);

    tokio::select! {
        result = &mut server => result,
        _ = tokio::signal::ctrl_c() => {
            let _ = tx.send(true);
            server.await
        }
    }
}

async fn authorize(state: &AppState, headers: &HeaderMap) -> Result<(), StatusCode> {
    let Some(presented) = bearer_raw(headers) else {
        // Open server only when neither legacy token nor device auth is configured.
        let has_device = state.devices.load().await.ok().flatten().is_some();
        if state.token.is_none() && !has_device {
            return Ok(());
        }
        return Err(StatusCode::UNAUTHORIZED);
    };

    // Session tokens from /v1/auth (opaque random string).
    match state.sessions.valid(&presented).await {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, "session check failed");
            // A shared secret still works when Redis is down. A device session
            // cannot be checked, so that caller is told to retry.
            if legacy_presented(state, &presented) {
                return Ok(());
            }
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    if legacy_presented(state, &presented) {
        return Ok(());
    }

    Err(StatusCode::UNAUTHORIZED)
}

fn legacy_presented(state: &AppState, presented: &str) -> bool {
    let Some(expected) = state.token.as_ref() else {
        return false;
    };
    // Legacy shared secret: Authorization value is base64(utf8(token)).
    if let Ok(decoded) = B64.decode(presented.as_bytes())
        && device_auth::ct_eq(&decoded, expected.as_bytes())
    {
        return true;
    }
    // Also accept the raw token string.
    device_auth::ct_eq(presented.as_bytes(), expected.as_bytes())
}

/// Assist never uses the open-server path. A caller needs a live session or
/// the legacy shared secret.
async fn authorize_device(state: &AppState, headers: &HeaderMap) -> Result<String, StatusCode> {
    let Some(presented) = bearer_raw(headers) else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    match state.sessions.valid(&presented).await {
        Ok(true) => return Ok(presented),
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, "session check failed");
            if legacy_presented(state, &presented) {
                return Ok(presented);
            }
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    if legacy_presented(state, &presented) {
        return Ok(presented);
    }
    Err(StatusCode::UNAUTHORIZED)
}

pub(crate) async fn require_alert_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), StatusCode> {
    // The open-server bypass in `authorize` is for a fresh sync box. Alerts
    // need a real bearer: a device-auth session or the legacy shared token.
    let Some(presented) = bearer_raw(headers) else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    match state.sessions.valid(&presented).await {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, "session check failed");
            if legacy_presented(state, &presented) {
                return Ok(());
            }
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    if legacy_presented(state, &presented) {
        return Ok(());
    }
    Err(StatusCode::UNAUTHORIZED)
}

fn assist_denied(status: StatusCode) -> axum::response::Response {
    let body = match status {
        StatusCode::UNAUTHORIZED => r#"{"error":"unauthorized"}"#,
        StatusCode::SERVICE_UNAVAILABLE => r#"{"error":"unavailable"}"#,
        _ => r#"{"error":"denied"}"#,
    };
    axum::response::Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body))
        .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()))
}

async fn assist_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> axum::response::Response {
    if let Err(status) = authorize_device(&state, &headers).await {
        return assist_denied(status);
    }
    match state.assist {
        Some(_) => axum::response::Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(crate::assist::available_body()))
            .unwrap_or_else(|_| crate::assist::unavailable_response()),
        None => crate::assist::unavailable_response(),
    }
}

async fn assist_complete(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<crate::assist::AssistRequest>, axum::extract::rejection::JsonRejection>,
) -> axum::response::Response {
    let presented = match authorize_device(&state, &headers).await {
        Ok(presented) => presented,
        Err(status) => return assist_denied(status),
    };
    // The rejection text can quote the payload. Do not log it or send it back.
    let Json(request) = match body {
        Ok(request) => request,
        Err(_) => {
            return axum::response::Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(r#"{"error":"bad_request"}"#))
                .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()));
        }
    };
    let Some(runtime) = state.assist.clone() else {
        return crate::assist::unavailable_response();
    };
    let request_bytes = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    crate::assist::proxy(
        runtime,
        crate::assist::device_key(&presented),
        request,
        request_bytes,
    )
    .await
}

fn bearer_raw(headers: &HeaderMap) -> Option<String> {
    let header = headers.get(axum::http::header::AUTHORIZATION)?;
    let value = header.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?;
    Some(token.to_string())
}

fn legacy_token_ok(state: &AppState, headers: &HeaderMap) -> bool {
    bearer_raw(headers).is_some_and(|presented| legacy_presented(state, &presented))
}

async fn healthz() -> Json<HealthzResponse> {
    Json(HealthzResponse {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn vault_header_public(
    State(state): State<AppState>,
) -> Result<Json<VaultHeaderPublic>, StatusCode> {
    let header = state
        .backend
        .get_header()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let Some(header) = header else {
        return Err(StatusCode::NOT_FOUND);
    };
    Ok(Json(VaultHeaderPublic {
        salt: header.salt,
        argon2: header.argon2,
    }))
}

async fn enroll(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AuthKeyBody>,
) -> Result<StatusCode, StatusCode> {
    let existing = state
        .devices
        .load()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if existing.is_some() {
        return Err(StatusCode::CONFLICT);
    }
    let empty_server = state.token.is_none();
    let allowed = legacy_token_ok(&state, &headers) || (empty_server && state.allow_enroll);
    if !allowed {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let auth_key =
        device_auth::decode_auth_key_b64(&body.auth_key).map_err(|_| StatusCode::BAD_REQUEST)?;
    let verifier =
        device_auth::hash_auth_key(&auth_key).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let record = device_auth::DeviceAuthRecord {
        verifier,
        created_at_unix: device_auth::unix_now(),
        vault_id: Some(Uuid::new_v4()),
    };
    state
        .devices
        .save(&record)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn device_auth_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AuthKeyBody>,
) -> Result<Json<AuthResponse>, StatusCode> {
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_string())
        .unwrap_or_else(|| "unknown".into());
    match state.rate_limit.check_and_record(&ip).await {
        Ok(true) => {}
        Ok(false) => return Err(StatusCode::TOO_MANY_REQUESTS),
        Err(err) => {
            tracing::warn!(error = %err, "rate limit check failed");
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    let record = state
        .devices
        .load()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let auth_key =
        device_auth::decode_auth_key_b64(&body.auth_key).map_err(|_| StatusCode::BAD_REQUEST)?;
    if !device_auth::verify_auth_key(&auth_key, &record.verifier) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let (token, expires_in) = state
        .sessions
        .issue()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(AuthResponse { token, expires_in }))
}

async fn pull_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PullQuery>,
) -> Result<Json<PullResponse>, StatusCode> {
    authorize(&state, &headers).await?;
    state.metrics.pull.fetch_add(1, Ordering::Relaxed);
    state.metrics.touch(KIND_PULL);
    let since = SyncCursor(query.since.unwrap_or_default());
    let (items, cursor) = state
        .backend
        .pull(&since)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(PullResponse { items, cursor }))
}

async fn push_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PushRequest>,
) -> Result<Json<PushResponse>, StatusCode> {
    authorize(&state, &headers).await?;
    state.metrics.push.fetch_add(1, Ordering::Relaxed);
    state.metrics.touch(KIND_PUSH);
    let cursor = state
        .backend
        .push(body.base_cursor.as_ref(), &body.items)
        .await
        .map_err(|err| match err {
            ssh_client_core::Error::SyncConflict => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        })?;
    let item_count = u64::try_from(body.items.len()).unwrap_or(u64::MAX);
    if let Err(err) = state
        .changes
        .publish(crate::notify::VaultChanged {
            cursor: cursor.0.clone(),
            item_count,
        })
        .await
    {
        // The push is already stored. Devices still pull on their timer.
        tracing::warn!(error = %err, "vault change notify failed");
    }
    Ok(Json(PushResponse { cursor }))
}

async fn vault_events(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<
    axum::response::sse::Sse<
        impl futures_util::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>,
    >,
    StatusCode,
> {
    use axum::response::sse::{Event, KeepAlive, Sse};
    use futures_util::StreamExt;
    use std::time::Duration;
    use tokio_stream::wrappers::BroadcastStream;

    authorize(&state, &headers).await?;
    let incoming = BroadcastStream::new(state.changes.subscribe());
    let stream = incoming.filter_map(|message| async move {
        let event = message.ok()?;
        let data = serde_json::to_string(&event).ok()?;
        Some(Ok(Event::default().event("vault").data(data)))
    });
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    ))
}

async fn get_header(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Option<SyncedVaultHeader>>, StatusCode> {
    authorize(&state, &headers).await?;
    state.metrics.header_get.fetch_add(1, Ordering::Relaxed);
    state.metrics.touch(KIND_HEADER_GET);
    let header = state
        .backend
        .get_header()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(header))
}

async fn put_header(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(header): Json<SyncedVaultHeader>,
) -> Result<StatusCode, StatusCode> {
    authorize(&state, &headers).await?;
    state.metrics.header_put.fetch_add(1, Ordering::Relaxed);
    state.metrics.touch(KIND_HEADER_PUT);
    state
        .backend
        .put_header(&header)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Tauri updater endpoint: 204 means "no update", 200 returns the manifest.
async fn check_update(
    State(state): State<AppState>,
    Path((target, arch, current_version)): Path<(String, String, String)>,
) -> Result<axum::response::Response, StatusCode> {
    use axum::response::IntoResponse;

    let Some(mut manifest) = updates::load_manifest(&state.data_dir) else {
        return Ok(StatusCode::NO_CONTENT.into_response());
    };
    if !updates::is_newer(&manifest.version, &current_version) {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }

    let key = updates::platform_key(&target, &arch);
    if !manifest.platforms.contains_key(&key) {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    manifest.platforms.retain(|k, _| k == &key);

    if let Some(base) = state.client_url.as_deref() {
        updates::localize_urls(&mut manifest, base);
    }
    Ok(Json(manifest).into_response())
}

async fn download_update(
    State(state): State<AppState>,
    Path(file): Path<String>,
) -> Result<axum::response::Response, StatusCode> {
    use axum::response::IntoResponse;

    // Path traversal guard: only a bare file name from the updates dir.
    if file.contains('/') || file.contains('\\') || file.contains("..") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let path = updates::updates_dir(&state.data_dir).join(&file);
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    Ok((
        [(axum::http::header::CONTENT_TYPE, "application/octet-stream")],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use tracing_subscriber::prelude::__tracing_subscriber_SubscriberExt as SubscriberExt;

    #[test]
    fn metrics_snapshot_labels() {
        let m = Metrics::default();
        m.touch(KIND_PUSH);
        let snap = m.snapshot();
        assert_eq!(snap.last_kind_label(), "push");
        assert!(snap.last_activity_ms > 0);
    }

    #[test]
    fn listen_parse_via_config() {
        let cfg = Config {
            data_dir: PathBuf::from("/tmp"),
            listen: "127.0.0.1:8787".into(),
            token: "x".into(),
            client_url: None,
            allow_enroll: false,
        };
        let addr = cfg.listen_addr().unwrap();
        assert_eq!(addr.port(), 8787);
    }

    fn test_config(dir: &std::path::Path, token: &str, allow_enroll: bool) -> Config {
        Config {
            data_dir: dir.to_path_buf(),
            listen: "127.0.0.1:9".into(),
            token: token.into(),
            client_url: None,
            allow_enroll,
        }
    }

    fn memory_router(config: &Config) -> Router {
        router_from(
            config,
            Arc::new(Metrics::default()),
            RuntimeStores::memory(),
            Arc::new(crate::device_store::FileDeviceAuthStore::new(
                config.data_dir.clone(),
            )),
            Arc::new(VaultHub::memory()),
            None,
            Arc::new(Alerts::from_connection(&config.data_dir, None, "alerts")),
        )
    }

    async fn call(
        app: &Router,
        request: axum::http::Request<axum::body::Body>,
    ) -> (StatusCode, Vec<u8>) {
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, bytes.to_vec())
    }

    fn post_json(
        uri: &str,
        body: &serde_json::Value,
        forwarded_for: Option<&str>,
    ) -> axum::http::Request<axum::body::Body> {
        let mut builder = axum::http::Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json");
        if let Some(ip) = forwarded_for {
            builder = builder.header("x-forwarded-for", ip);
        }
        builder
            .body(axum::body::Body::from(serde_json::to_vec(body).unwrap()))
            .unwrap()
    }

    fn auth_key_body() -> serde_json::Value {
        serde_json::json!({ "auth_key": B64.encode([9u8; 32]) })
    }

    #[tokio::test]
    async fn enroll_gives_a_session_and_a_second_enroll_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", true));

        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, _) = call(&app, post_json("/v1/enroll", &auth_key_body(), None)).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, post_json("/v1/enroll", &auth_key_body(), None)).await;
        assert_eq!(status, StatusCode::CONFLICT);

        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, body) = call(
            &app,
            post_json("/v1/auth", &auth_key_body(), Some("203.0.113.10")),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let token = parsed["token"].as_str().unwrap();
        assert_eq!(parsed["expires_in"], 24 * 60 * 60);

        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .header("authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn auth_rate_limit_is_per_address() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", true));
        call(&app, post_json("/v1/enroll", &auth_key_body(), None)).await;
        for _ in 0..5 {
            let (status, _) = call(
                &app,
                post_json("/v1/auth", &auth_key_body(), Some("203.0.113.20")),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, _) = call(
            &app,
            post_json("/v1/auth", &auth_key_body(), Some("203.0.113.20")),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        let (status, _) = call(
            &app,
            post_json("/v1/auth", &auth_key_body(), Some("203.0.113.21")),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn legacy_token_still_authorizes() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "legacy-secret", false));
        let encoded = B64.encode("legacy-secret");
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .header("authorization", format!("Bearer {encoded}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .header("authorization", "Bearer nope")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_session_store_error_is_unavailable_unless_the_legacy_token_matches() {
        let dir = tempfile::tempdir().unwrap();
        let config = test_config(dir.path(), "legacy-secret", false);
        let app = router_from(
            &config,
            Arc::new(Metrics::default()),
            RuntimeStores::from_parts(
                Arc::new(BrokenSessions),
                Arc::new(crate::rate_limit::MemoryAuthRateLimiter::new()),
            ),
            Arc::new(crate::device_store::FileDeviceAuthStore::new(
                config.data_dir.clone(),
            )),
            Arc::new(VaultHub::memory()),
            None,
            Arc::new(Alerts::from_connection(&config.data_dir, None, "alerts")),
        );
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .header("authorization", "Bearer nope")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

        let encoded = B64.encode("legacy-secret");
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .header("authorization", format!("Bearer {encoded}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_push_wakes_the_event_stream_without_the_ciphertext() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", true));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut events = tokio::net::TcpStream::connect(addr).await.unwrap();
        events
            .write_all(b"GET /v1/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut buf = vec![0u8; 2048];
        let n = tokio::time::timeout(std::time::Duration::from_secs(2), events.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        assert!(head.contains("200"), "{head}");

        let body = serde_json::json!({
            "items": [{
                "id": "11111111-1111-1111-1111-111111111111",
                "kind": "host",
                "version": 1,
                "updated_at": "2026-12-14T00:00:00Z",
                "deleted": false,
                "nonce": "bm9uY2U=",
                "ciphertext": "CIPHERTEXT-NOT-FOR-THE-BUS"
            }]
        });
        let payload = serde_json::to_vec(&body).unwrap();
        let mut push = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST /v1/items HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        );
        push.write_all(req.as_bytes()).await.unwrap();
        push.write_all(&payload).await.unwrap();
        let mut resp = Vec::new();
        push.read_to_end(&mut resp).await.unwrap();
        let resp = String::from_utf8_lossy(&resp);
        assert!(resp.contains("200"), "{resp}");

        let n = tokio::time::timeout(std::time::Duration::from_secs(2), events.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        let got = format!("{head}{}", String::from_utf8_lossy(&buf[..n]));
        assert!(got.contains("event: vault"), "{got}");
        assert!(got.contains("\"item_count\":1"), "{got}");
        assert!(!got.contains("CIPHERTEXT-NOT-FOR-THE-BUS"), "{got}");
    }

    fn router_with_assist(
        config: &Config,
        assist: Option<Arc<crate::assist::AssistRuntime>>,
    ) -> Router {
        router_from(
            config,
            Arc::new(Metrics::default()),
            RuntimeStores::memory(),
            Arc::new(crate::device_store::FileDeviceAuthStore::new(
                config.data_dir.clone(),
            )),
            Arc::new(VaultHub::memory()),
            assist,
            Arc::new(Alerts::from_connection(&config.data_dir, None, "alerts")),
        )
    }

    async fn session_token(app: &Router) -> String {
        let (status, _) = call(app, post_json("/v1/enroll", &auth_key_body(), None)).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, body) = call(
            app,
            post_json("/v1/auth", &auth_key_body(), Some("203.0.113.40")),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        parsed["token"].as_str().unwrap().to_string()
    }

    fn authed(
        uri: &str,
        method: &str,
        token: &str,
        body: Option<&[u8]>,
    ) -> axum::http::Request<axum::body::Body> {
        let mut builder = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"));
        if let Some(body) = body {
            builder = builder.header("content-type", "application/json");
            builder.body(axum::body::Body::from(body.to_vec())).unwrap()
        } else {
            builder.body(axum::body::Body::empty()).unwrap()
        }
    }

    #[tokio::test]
    async fn assist_requires_a_device_even_when_the_server_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", false));
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/assist")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn assist_is_unavailable_until_the_upstream_is_configured() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", true));
        let token = session_token(&app).await;
        let (status, body) = call(&app, authed("/v1/assist", "GET", &token, None)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("assist_unconfigured"), "{text}");
        let (status, _) = call(
            &app,
            authed(
                "/v1/assist",
                "POST",
                &token,
                Some(br#"{"mode":"command","prompt":"list files"}"#),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[derive(Clone)]
    struct SeenBody(Arc<std::sync::Mutex<Vec<u8>>>);

    async fn mock_upstream(seen: SeenBody) -> String {
        let app = Router::new()
            .route(
                "/openai/v1/chat/completions",
                axum::routing::post(
                    |State(seen): State<SeenBody>, headers: HeaderMap, body: axum::body::Bytes| async move {
                        let key = headers
                            .get("api-key")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("");
                        let mut buf = seen.0.lock().unwrap();
                        buf.extend_from_slice(key.as_bytes());
                        buf.push(b'\n');
                        buf.extend_from_slice(&body);
                        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ls -la\"}}]}\n\ndata: [DONE]\n\n";
                        (
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            sse,
                        )
                    },
                ),
            )
            .with_state(seen);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}/openai/v1")
    }

    async fn runtime_for(
        url: String,
        limits: crate::assist::AssistLimits,
    ) -> Arc<crate::assist::AssistRuntime> {
        let settings = crate::assist::AssistSettings::from_parts(
            url,
            "DeepSeek-V4.1-Flash-1017".into(),
            "UNIQUEKEY9f3a7c".into(),
            limits,
        )
        .unwrap();
        Arc::new(
            crate::assist::AssistRuntime::open(settings, None)
                .await
                .unwrap(),
        )
    }

    #[tokio::test(flavor = "current_thread")]
    async fn assist_streams_a_mock_upstream_and_logs_no_body() {
        let seen = SeenBody(Arc::new(std::sync::Mutex::new(Vec::new())));
        let url = mock_upstream(seen.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let app = router_with_assist(
            &test_config(dir.path(), "", true),
            Some(
                runtime_for(
                    url,
                    crate::assist::AssistLimits {
                        requests: 5,
                        window: std::time::Duration::from_secs(60),
                        daily_tokens: 100_000,
                    },
                )
                .await,
            ),
        );
        let token = session_token(&app).await;
        let prompt = "UNIQUEPROMPT9f3a7c";
        let payload = serde_json::json!({
            "mode": "command",
            "prompt": prompt,
            "system": "CLIENTSYSTEM",
            "messages": [{"role": "system", "content": "CLIENTSYSTEM"}],
            "context": {"shell": "bash", "os": "linux", "cwd": "/tmp"}
        });
        let bytes = serde_json::to_vec(&payload).unwrap();
        let log = Arc::new(std::sync::Mutex::new(String::new()));
        let subscriber = tracing_subscriber::registry().with(LogGrab(log.clone()));
        let _guard = tracing::subscriber::set_default(subscriber);
        let (status, response) =
            call(&app, authed("/v1/assist", "POST", &token, Some(&bytes))).await;
        drop(_guard);
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        let response = String::from_utf8_lossy(&response);
        assert!(response.contains("ls -la"), "{response}");
        assert!(response.contains("[DONE]"), "{response}");
        let captured = seen.0.lock().unwrap().clone();
        let upstream = String::from_utf8_lossy(&captured);
        assert!(upstream.starts_with("UNIQUEKEY9f3a7c\n"), "{upstream}");
        assert!(upstream.contains("DeepSeek-V4.1-Flash-1017"), "{upstream}");
        assert!(upstream.contains("exactly one shell command"), "{upstream}");
        assert!(upstream.contains(prompt), "{upstream}");
        assert!(!upstream.contains("CLIENTSYSTEM"), "{upstream}");
        let logged = log.lock().unwrap().clone();
        assert!(logged.contains("status=200"), "{logged}");
        assert!(!logged.contains(prompt), "{logged}");
        assert!(!logged.contains("UNIQUEKEY9f3a7c"), "{logged}");
        assert!(!logged.contains("ls -la"), "{logged}");
    }

    #[tokio::test]
    async fn assist_rate_limit_and_daily_budget_return_retry_after() {
        let seen = SeenBody(Arc::new(std::sync::Mutex::new(Vec::new())));
        let url = mock_upstream(seen).await;
        let dir = tempfile::tempdir().unwrap();
        let app = router_with_assist(
            &test_config(dir.path(), "", true),
            Some(
                runtime_for(
                    url.clone(),
                    crate::assist::AssistLimits {
                        requests: 1,
                        window: std::time::Duration::from_secs(60),
                        daily_tokens: 100_000,
                    },
                )
                .await,
            ),
        );
        let token = session_token(&app).await;
        let payload = br#"{"mode":"command","prompt":"list"}"#;
        let (status, _) = call(&app, authed("/v1/assist", "POST", &token, Some(payload))).await;
        assert_eq!(status, StatusCode::OK);
        let (status, headers, body) =
            call_headers(&app, authed("/v1/assist", "POST", &token, Some(payload))).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "{}",
            String::from_utf8_lossy(&body)
        );
        assert!(headers.get("retry-after").is_some(), "{headers:?}");
        assert!(String::from_utf8_lossy(&body).contains("rate_limited"));

        let dir = tempfile::tempdir().unwrap();
        let app = router_with_assist(
            &test_config(dir.path(), "", true),
            Some(
                runtime_for(
                    url,
                    crate::assist::AssistLimits {
                        requests: 10,
                        window: std::time::Duration::from_secs(60),
                        daily_tokens: 1,
                    },
                )
                .await,
            ),
        );
        let token = session_token(&app).await;
        let (status, headers, body) =
            call_headers(&app, authed("/v1/assist", "POST", &token, Some(payload))).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "{}",
            String::from_utf8_lossy(&body)
        );
        assert!(String::from_utf8_lossy(&body).contains("budget_limited"));
        let retry = headers
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        assert!(retry >= 1, "{headers:?}");
    }

    async fn call_headers(
        app: &Router,
        request: axum::http::Request<axum::body::Body>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, headers, bytes.to_vec())
    }

    struct LogGrab(Arc<std::sync::Mutex<String>>);

    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LogGrab {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _ctx: tracing_subscriber::layer::Context<'_, S>,
        ) {
            let mut visitor = FieldGrab(String::new());
            event.record(&mut visitor);
            let mut buf = self.0.lock().unwrap();
            buf.push_str(&visitor.0);
            buf.push('\n');
        }
    }

    struct FieldGrab(String);

    impl tracing::field::Visit for FieldGrab {
        fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
            use std::fmt::Write;
            let _ = write!(self.0, "{}={:?} ", field.name(), value);
        }
        fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
            use std::fmt::Write;
            let _ = write!(self.0, "{}={} ", field.name(), value);
        }
        fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
            use std::fmt::Write;
            let _ = write!(self.0, "{}={} ", field.name(), value);
        }
        fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
            use std::fmt::Write;
            let _ = write!(self.0, "{}={} ", field.name(), value);
        }
    }

    fn host_item(version: u64, updated_at: &str, ciphertext: &str) -> serde_json::Value {
        serde_json::json!({
            "id": "11111111-1111-1111-1111-111111111111",
            "kind": "host",
            "version": version,
            "updated_at": updated_at,
            "deleted": false,
            "nonce": "bm9uY2U=",
            "ciphertext": ciphertext
        })
    }

    #[tokio::test]
    async fn a_stale_push_is_rejected_and_the_newer_row_stays() {
        let dir = tempfile::tempdir().unwrap();
        let app = memory_router(&test_config(dir.path(), "", true));
        let newer = serde_json::json!({
            "base_cursor": "0",
            "items": [host_item(2, "2026-12-14T12:00:00Z", "newer")]
        });
        let (status, body) = call(&app, post_json("/v1/items", &newer, None)).await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let cursor = parsed["cursor"].as_str().unwrap().to_string();

        let stale = serde_json::json!({
            "base_cursor": cursor,
            "items": [host_item(9, "2026-11-01T12:00:00Z", "stale")]
        });
        let (status, _) = call(&app, post_json("/v1/items", &stale, None)).await;
        assert_eq!(status, StatusCode::CONFLICT);

        // The revision this client read is already gone.
        let behind = serde_json::json!({
            "base_cursor": "0",
            "items": [host_item(3, "2026-12-14T13:00:00Z", "raced")]
        });
        let (status, _) = call(&app, post_json("/v1/items", &behind, None)).await;
        assert_eq!(status, StatusCode::CONFLICT);

        // An old client names no revision. The push succeeds. The newer row stays.
        let legacy = serde_json::json!({
            "items": [host_item(9, "2026-11-01T12:00:00Z", "stale")]
        });
        let (status, _) = call(&app, post_json("/v1/items", &legacy, None)).await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) = call(
            &app,
            axum::http::Request::builder()
                .uri("/v1/items?since=0")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let pulled: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(pulled["items"][0]["ciphertext"], "newer");
    }

    struct BrokenSessions;

    #[async_trait::async_trait]
    impl crate::sessions::SessionStore for BrokenSessions {
        async fn issue(&self) -> Result<(String, u64), String> {
            Err("down".into())
        }

        async fn valid(&self, _token: &str) -> Result<bool, String> {
            Err("down".into())
        }
    }
}
