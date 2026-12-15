//! Cross-device agent alerts.
//!
//! The server stores device ids and a vault id. It never stores, logs, or
//! inspects alert plaintext. Publish carries ciphertext. Delivery is Azure
//! Web PubSub when `TETHRA_SYNC_WEBPUBSUB_CONNECTION` is set, and a
//! server-sent event on this process when it is not.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::response::sse::{Event, KeepAlive, Sse};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::device_auth;
use crate::server::{AppState, require_alert_auth};
use crate::webpubsub::{PubSubFail, WebPubSub};

const MAX_ACTIVE_DEVICES: usize = 32;
const POST_DEVICE_LIMIT: usize = 30;
const POST_VAULT_LIMIT: usize = 120;
const TOKEN_DEVICE_LIMIT: usize = 12;
const STREAM_LIMIT: usize = 8;
const POST_WINDOW: Duration = Duration::from_secs(60);
const TOKEN_WINDOW: Duration = Duration::from_secs(60 * 60);
const MAX_PUBLISH_BODY: usize = 8 * 1024;
const MAX_BLOB_BYTES: usize = 1024;
/// 24 raw bytes in standard base64, no extra characters.
const MAX_NONCE_B64: usize = 32;
/// 1000 raw bytes in standard base64 (the rest of the 1024-byte blob budget).
const MAX_CIPHERTEXT_B64: usize = 1336;
const DEVICE_HEADER: &str = "x-tethra-device";

/// What the handler asks a minter to grant. Production passes an empty role
/// list and one group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientAccess {
    pub device_id: String,
    pub group: String,
    pub roles: Vec<String>,
    pub groups: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedClient {
    pub url: String,
    pub expires_in: u64,
    pub group: String,
}

pub trait TokenMinter: Send + Sync {
    fn mint(&self, access: &ClientAccess) -> Result<MintedClient, PubSubFail>;
}

impl TokenMinter for WebPubSub {
    fn mint(&self, access: &ClientAccess) -> Result<MintedClient, PubSubFail> {
        WebPubSub::mint(self, access)
    }
}

#[async_trait::async_trait]
pub trait AlertPublisher: Send + Sync {
    async fn publish(&self, group: &str, body: &[u8]) -> Result<(), PubSubFail>;
}

#[async_trait::async_trait]
impl AlertPublisher for WebPubSub {
    async fn publish(&self, group: &str, body: &[u8]) -> Result<(), PubSubFail> {
        WebPubSub::publish(self, group, body).await
    }
}

enum Transport {
    /// No connection string. Publish stays in this process.
    Sse,
    /// A string was set and could not be used. Token and publish answer 503.
    Broken,
    Service {
        minter: Arc<dyn TokenMinter>,
        publisher: Arc<dyn AlertPublisher>,
    },
}

pub struct Alerts {
    book: Mutex<DeviceBook>,
    limits: AlertRateLimiter,
    sse: broadcast::Sender<String>,
    streams: Arc<Mutex<StreamSlots>>,
    transport: Transport,
}

struct StreamSlots {
    open: usize,
    max: usize,
}

struct StreamGuard {
    slots: Arc<Mutex<StreamSlots>>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        slots.open = slots.open.saturating_sub(1);
    }
}

#[derive(Clone)]
struct LimitConfig {
    post_device: usize,
    post_vault: usize,
    token_device: usize,
    streams: usize,
}

impl LimitConfig {
    fn standard() -> Self {
        Self {
            post_device: POST_DEVICE_LIMIT,
            post_vault: POST_VAULT_LIMIT,
            token_device: TOKEN_DEVICE_LIMIT,
            streams: STREAM_LIMIT,
        }
    }
}

struct AlertRateLimiter {
    config: LimitConfig,
    posts_device: Mutex<HashMap<Uuid, Vec<Instant>>>,
    posts_vault: Mutex<Vec<Instant>>,
    tokens: Mutex<HashMap<Uuid, Vec<Instant>>>,
}

impl AlertRateLimiter {
    fn new(config: LimitConfig) -> Self {
        Self {
            config,
            posts_device: Mutex::new(HashMap::new()),
            posts_vault: Mutex::new(Vec::new()),
            tokens: Mutex::new(HashMap::new()),
        }
    }

    fn allow_post(&self, device: Uuid) -> Result<(), u64> {
        let mut devices = self.posts_device.lock().unwrap_or_else(|p| p.into_inner());
        let mut vault = self.posts_vault.lock().unwrap_or_else(|p| p.into_inner());
        let device_hits = devices.entry(device).or_default();
        if let Some(retry) = retry_after(device_hits, self.config.post_device, POST_WINDOW) {
            return Err(retry);
        }
        if let Some(retry) = retry_after(&mut vault, self.config.post_vault, POST_WINDOW) {
            return Err(retry);
        }
        let now = Instant::now();
        device_hits.push(now);
        vault.push(now);
        Ok(())
    }

    fn allow_token(&self, device: Uuid) -> Result<(), u64> {
        let mut tokens = self.tokens.lock().unwrap_or_else(|p| p.into_inner());
        let hits = tokens.entry(device).or_default();
        if let Some(retry) = retry_after(hits, self.config.token_device, TOKEN_WINDOW) {
            return Err(retry);
        }
        hits.push(Instant::now());
        Ok(())
    }
}

/// `None` when another hit fits. Otherwise the seconds to advertise.
fn retry_after(hits: &mut Vec<Instant>, limit: usize, window: Duration) -> Option<u64> {
    let now = Instant::now();
    hits.retain(|t| now.saturating_duration_since(*t) < window);
    if hits.len() < limit {
        return None;
    }
    let oldest = hits.first().copied().unwrap_or(now);
    let wait = window.saturating_sub(now.saturating_duration_since(oldest));
    Some(wait.as_secs().max(1))
}

#[derive(Debug)]
enum BookError {
    Revoked,
    Full,
    NotFound,
    Io,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DevicesFile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault_id: Option<Uuid>,
    #[serde(default)]
    devices: Vec<DeviceRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DeviceRow {
    device_id: Uuid,
    created_at_unix: u64,
    revoked: bool,
}

struct DeviceBook {
    path: PathBuf,
    file: DevicesFile,
}

impl DeviceBook {
    fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("devices.json");
        let file = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or(DevicesFile {
                vault_id: None,
                devices: Vec::new(),
            });
        Self { path, file }
    }

    /// `minted` is true when this call created the id, so the caller can
    /// write it back onto the device-auth record.
    fn ensure_vault_id(&mut self, known: Option<Uuid>) -> Result<(Uuid, bool), BookError> {
        if let Some(id) = self.file.vault_id {
            return Ok((id, false));
        }
        let minted = known.is_none();
        let id = known.unwrap_or_else(Uuid::new_v4);
        self.file.vault_id = Some(id);
        self.save()?;
        Ok((id, minted))
    }

    fn register(&mut self, id: Uuid) -> Result<(), BookError> {
        if self.file.vault_id.is_none() {
            return Err(BookError::Io);
        }
        if let Some(existing) = self.file.devices.iter().find(|row| row.device_id == id) {
            if existing.revoked {
                return Err(BookError::Revoked);
            }
            return Ok(());
        }
        let active = self.file.devices.iter().filter(|row| !row.revoked).count();
        if active >= MAX_ACTIVE_DEVICES {
            return Err(BookError::Full);
        }
        self.file.devices.push(DeviceRow {
            device_id: id,
            created_at_unix: device_auth::unix_now(),
            revoked: false,
        });
        self.save()
    }

    fn revoke(&mut self, id: Uuid) -> Result<(), BookError> {
        let Some(row) = self.file.devices.iter_mut().find(|row| row.device_id == id) else {
            return Err(BookError::NotFound);
        };
        row.revoked = true;
        self.save()
    }

    fn is_active(&self, id: Uuid) -> bool {
        self.file
            .devices
            .iter()
            .any(|row| row.device_id == id && !row.revoked)
    }

    fn save(&self) -> Result<(), BookError> {
        let bytes = serde_json::to_vec_pretty(&self.file).map_err(|_| BookError::Io)?;
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| BookError::Io)?;
        }
        device_auth::write_private(&self.path, &bytes).map_err(|_| BookError::Io)
    }
}

impl Alerts {
    pub fn from_env(data_dir: &Path) -> Self {
        let connection = std::env::var("TETHRA_SYNC_WEBPUBSUB_CONNECTION")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let hub = std::env::var("TETHRA_PUBSUB_HUB")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "alerts".into());
        Self::from_connection(data_dir, connection.as_deref(), &hub)
    }

    pub fn from_connection(data_dir: &Path, connection: Option<&str>, hub: &str) -> Self {
        let transport = match connection.map(str::trim).filter(|s| !s.is_empty()) {
            None => Transport::Sse,
            Some(raw) => match WebPubSub::connect(raw, hub) {
                Ok(service) => {
                    let service = Arc::new(service);
                    Transport::Service {
                        minter: service.clone(),
                        publisher: service,
                    }
                }
                Err(_) => Transport::Broken,
            },
        };
        Self::new(data_dir, transport, LimitConfig::standard())
    }

    fn new(data_dir: &Path, transport: Transport, limits: LimitConfig) -> Self {
        let (sse, _) = broadcast::channel(32);
        let streams = limits.streams;
        Self {
            book: Mutex::new(DeviceBook::load(data_dir)),
            limits: AlertRateLimiter::new(limits),
            sse,
            streams: Arc::new(Mutex::new(StreamSlots {
                open: 0,
                max: streams,
            })),
            transport,
        }
    }

    async fn bind_vault(
        &self,
        devices: &dyn crate::device_store::DeviceAuthStore,
    ) -> Result<Uuid, BookError> {
        let known = devices
            .load()
            .await
            .map_err(|_| BookError::Io)?
            .and_then(|record| record.vault_id);
        let (id, minted) = {
            let mut book = self.book.lock().unwrap_or_else(|p| p.into_inner());
            book.ensure_vault_id(known)?
        };
        if minted
            && let Some(mut record) = devices.load().await.map_err(|_| BookError::Io)?
            && record.vault_id.is_none()
        {
            record.vault_id = Some(id);
            devices.save(&record).await.map_err(|_| BookError::Io)?;
        }
        Ok(id)
    }

    async fn group(
        &self,
        devices: &dyn crate::device_store::DeviceAuthStore,
    ) -> Result<String, BookError> {
        let id = self.bind_vault(devices).await?;
        Ok(format!("v-{id}"))
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeviceBody {
    device_id: Uuid,
}

#[derive(Debug, Serialize)]
pub(crate) struct DeviceList {
    devices: Vec<DevicePublic>,
}

#[derive(Debug, Serialize)]
pub(crate) struct DevicePublic {
    device_id: Uuid,
    created_at_unix: u64,
    revoked: bool,
}

struct PublishRequest {
    device_id: Uuid,
    nonce: String,
    ciphertext: String,
}

/// Read the publish body without a general JSON deserializer.
///
/// The only accepted shape is an object of three strings: `device_id`,
/// `nonce`, and `ciphertext`. Any other key, a nested value, or a string
/// longer than its cap is rejected while scanning, so the bytes are never
/// turned into an unbounded `String` by serde.
fn parse_publish(body: &[u8]) -> Result<PublishRequest, StatusCode> {
    let mut scan = JsonScan { input: body, i: 0 };
    scan.skip_ws();
    if !scan.eat(b'{') {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut device_id = None;
    let mut nonce = None;
    let mut ciphertext = None;
    scan.skip_ws();
    if !scan.eat(b'}') {
        loop {
            scan.skip_ws();
            let key = scan.string(16).map_err(|_| StatusCode::BAD_REQUEST)?;
            scan.skip_ws();
            if !scan.eat(b':') {
                return Err(StatusCode::BAD_REQUEST);
            }
            scan.skip_ws();
            let max = match key.as_str() {
                "device_id" => 36,
                "nonce" => MAX_NONCE_B64,
                "ciphertext" => MAX_CIPHERTEXT_B64,
                _ => return Err(StatusCode::BAD_REQUEST),
            };
            let value = scan.string(max).map_err(|_| StatusCode::BAD_REQUEST)?;
            match key.as_str() {
                "device_id" => {
                    if device_id.is_some() {
                        return Err(StatusCode::BAD_REQUEST);
                    }
                    device_id = Some(Uuid::parse_str(&value).map_err(|_| StatusCode::BAD_REQUEST)?);
                }
                "nonce" => {
                    if nonce.is_some() {
                        return Err(StatusCode::BAD_REQUEST);
                    }
                    let raw = B64
                        .decode(value.as_bytes())
                        .map_err(|_| StatusCode::BAD_REQUEST)?;
                    if raw.len() != 24 {
                        return Err(StatusCode::BAD_REQUEST);
                    }
                    nonce = Some(value);
                }
                "ciphertext" => {
                    if ciphertext.is_some() {
                        return Err(StatusCode::BAD_REQUEST);
                    }
                    let raw = B64
                        .decode(value.as_bytes())
                        .map_err(|_| StatusCode::BAD_REQUEST)?;
                    if raw.is_empty() {
                        return Err(StatusCode::BAD_REQUEST);
                    }
                    if raw.len() + 24 > MAX_BLOB_BYTES {
                        return Err(StatusCode::PAYLOAD_TOO_LARGE);
                    }
                    ciphertext = Some(value);
                }
                _ => return Err(StatusCode::BAD_REQUEST),
            }
            scan.skip_ws();
            if scan.eat(b',') {
                continue;
            }
            if scan.eat(b'}') {
                break;
            }
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    scan.skip_ws();
    if scan.i != scan.input.len() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(PublishRequest {
        device_id: device_id.ok_or(StatusCode::BAD_REQUEST)?,
        nonce: nonce.ok_or(StatusCode::BAD_REQUEST)?,
        ciphertext: ciphertext.ok_or(StatusCode::BAD_REQUEST)?,
    })
}

struct JsonScan<'a> {
    input: &'a [u8],
    i: usize,
}

impl JsonScan<'_> {
    fn skip_ws(&mut self) {
        while matches!(self.input.get(self.i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> bool {
        if self.input.get(self.i).copied() == Some(byte) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    /// Copy one JSON string, stopping at `max` bytes of decoded text.
    fn string(&mut self, max: usize) -> Result<String, ()> {
        if !self.eat(b'"') {
            return Err(());
        }
        let mut out = String::new();
        loop {
            let Some(byte) = self.input.get(self.i).copied() else {
                return Err(());
            };
            self.i += 1;
            let ch = match byte {
                b'"' => return Ok(out),
                b'\\' => self.escape()?,
                0x20..=0x7e => byte as char,
                _ => return Err(()),
            };
            if out.len() + ch.len_utf8() > max {
                return Err(());
            }
            out.push(ch);
        }
    }

    fn escape(&mut self) -> Result<char, ()> {
        let Some(esc) = self.input.get(self.i).copied() else {
            return Err(());
        };
        self.i += 1;
        Ok(match esc {
            b'"' | b'\\' | b'/' => esc as char,
            b'b' => '\u{0008}',
            b'f' => '\u{000c}',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            b'u' => {
                let end = self.i.checked_add(4).ok_or(())?;
                let hex = self.input.get(self.i..end).ok_or(())?;
                self.i = end;
                let text = std::str::from_utf8(hex).map_err(|_| ())?;
                let code = u32::from_str_radix(text, 16).map_err(|_| ())?;
                char::from_u32(code).ok_or(())?
            }
            _ => return Err(()),
        })
    }
}

#[derive(Debug, Serialize)]
struct FanoutBody<'a> {
    /// The publisher's registered id. It is already known to the server, and
    /// the receiver needs it as associated data. It is not a host name.
    device_id: Uuid,
    nonce: &'a str,
    ciphertext: &'a str,
}

#[derive(Debug, Serialize)]
#[serde(tag = "transport", rename_all = "lowercase")]
pub(crate) enum TokenResponse {
    #[serde(rename = "webpubsub")]
    WebPubSub {
        url: String,
        expires_in: u64,
        group: String,
    },
    #[serde(rename = "sse")]
    Sse {
        stream: &'static str,
        expires_in: u64,
        group: String,
    },
}

fn book_status(err: BookError) -> StatusCode {
    match err {
        BookError::Revoked => StatusCode::UNAUTHORIZED,
        BookError::Full => StatusCode::CONFLICT,
        BookError::NotFound => StatusCode::NOT_FOUND,
        BookError::Io => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn too_many(retry: u64) -> axum::response::Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(header::RETRY_AFTER, retry.to_string())],
    )
        .into_response()
}

pub(crate) async fn list_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DeviceList>, StatusCode> {
    require_alert_auth(&state, &headers).await?;
    let book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
    let devices = book
        .file
        .devices
        .iter()
        .map(|row| DevicePublic {
            device_id: row.device_id,
            created_at_unix: row.created_at_unix,
            revoked: row.revoked,
        })
        .collect();
    Ok(Json(DeviceList { devices }))
}

pub(crate) async fn register_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DeviceBody>,
) -> Result<StatusCode, StatusCode> {
    require_alert_auth(&state, &headers).await?;
    state
        .alerts
        .bind_vault(state.devices.as_ref())
        .await
        .map_err(book_status)?;
    let mut book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
    book.register(body.device_id).map_err(book_status)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn revoke_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    UrlPath(device_id): UrlPath<Uuid>,
) -> Result<StatusCode, StatusCode> {
    require_alert_auth(&state, &headers).await?;
    let mut book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
    book.revoke(device_id).map_err(book_status)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn mint_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DeviceBody>,
) -> axum::response::Response {
    if let Err(code) = require_alert_auth(&state, &headers).await {
        return code.into_response();
    }
    {
        let book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
        if !book.is_active(body.device_id) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    if let Err(retry) = state.alerts.limits.allow_token(body.device_id) {
        return too_many(retry);
    }
    let group = match state.alerts.group(state.devices.as_ref()).await {
        Ok(group) => group,
        Err(err) => return book_status(err).into_response(),
    };
    let response = match &state.alerts.transport {
        Transport::Sse => TokenResponse::Sse {
            stream: "/v1/alerts/stream",
            expires_in: 900,
            group,
        },
        Transport::Broken => {
            tracing::warn!("web pubsub token mint failed");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Transport::Service { minter, .. } => {
            let access = ClientAccess {
                device_id: body.device_id.to_string(),
                group: group.clone(),
                roles: Vec::new(),
                groups: vec![group.clone()],
            };
            match minter.mint(&access) {
                Ok(minted) => TokenResponse::WebPubSub {
                    url: minted.url,
                    expires_in: minted.expires_in,
                    group,
                },
                Err(_) => {
                    tracing::warn!("web pubsub token mint failed");
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
            }
        }
    };
    Json(response).into_response()
}

pub(crate) async fn publish_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> axum::response::Response {
    if let Err(code) = require_alert_auth(&state, &headers).await {
        return code.into_response();
    }
    if body.len() > MAX_PUBLISH_BODY {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let request = match parse_publish(&body) {
        Ok(request) => request,
        Err(code) => return code.into_response(),
    };
    {
        let book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
        if !book.is_active(request.device_id) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    if let Err(retry) = state.alerts.limits.allow_post(request.device_id) {
        return too_many(retry);
    }
    let group = match state.alerts.group(state.devices.as_ref()).await {
        Ok(group) => group,
        Err(err) => return book_status(err).into_response(),
    };
    let fanout = match serde_json::to_string(&FanoutBody {
        device_id: request.device_id,
        nonce: &request.nonce,
        ciphertext: &request.ciphertext,
    }) {
        Ok(fanout) => fanout,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let sent = match &state.alerts.transport {
        Transport::Sse => {
            let _ = state.alerts.sse.send(fanout);
            Ok(())
        }
        Transport::Broken => Err(PubSubFail),
        Transport::Service { publisher, .. } => publisher.publish(&group, fanout.as_bytes()).await,
    };
    match sent {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(_) => {
            tracing::warn!("web pubsub send failed");
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

pub(crate) async fn alert_stream(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> axum::response::Response {
    if matches!(
        state.alerts.transport,
        Transport::Service { .. } | Transport::Broken
    ) {
        // A socket on this process would miss a publish that went to Web PubSub
        // on another replica. The token endpoint is how those clients connect.
        return StatusCode::CONFLICT.into_response();
    }
    if let Err(code) = require_alert_auth(&state, &headers).await {
        return code.into_response();
    }
    let device_id = match device_from_header(&headers) {
        Ok(id) => id,
        Err(code) => return code.into_response(),
    };
    {
        let book = state.alerts.book.lock().unwrap_or_else(|p| p.into_inner());
        if !book.is_active(device_id) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    let guard = match acquire_stream(&state.alerts.streams) {
        Ok(guard) => guard,
        Err(retry) => return too_many(retry),
    };
    let rx = state.alerts.sse.subscribe();
    let stream = alert_events(rx, guard);
    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("ping"),
        )
        .into_response()
}

fn device_from_header(headers: &HeaderMap) -> Result<Uuid, StatusCode> {
    let value = headers
        .get(DEVICE_HEADER)
        .ok_or(StatusCode::BAD_REQUEST)?
        .to_str()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    Uuid::parse_str(value.trim()).map_err(|_| StatusCode::BAD_REQUEST)
}

fn acquire_stream(slots: &Arc<Mutex<StreamSlots>>) -> Result<StreamGuard, u64> {
    let mut slots_guard = slots.lock().unwrap_or_else(|p| p.into_inner());
    if slots_guard.open >= slots_guard.max {
        return Err(15);
    }
    slots_guard.open += 1;
    drop(slots_guard);
    Ok(StreamGuard {
        slots: Arc::clone(slots),
    })
}

fn alert_events(
    mut rx: broadcast::Receiver<String>,
    guard: StreamGuard,
) -> impl futures_core::Stream<Item = Result<Event, Infallible>> + Send {
    async_stream::stream! {
        let _guard = guard;
        loop {
            match rx.recv().await {
                Ok(text) => yield Ok(Event::default().event("alert").data(text)),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// Records the access it was asked for and returns a token URL that is not
    /// a live Azure endpoint.
    struct FakeMinter {
        calls: Mutex<Vec<ClientAccess>>,
        fail: Mutex<bool>,
    }

    impl FakeMinter {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                fail: Mutex::new(false),
            }
        }
    }

    impl TokenMinter for FakeMinter {
        fn mint(&self, access: &ClientAccess) -> Result<MintedClient, PubSubFail> {
            if *self.fail.lock().unwrap_or_else(|p| p.into_inner()) {
                return Err(PubSubFail);
            }
            self.calls
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(access.clone());
            Ok(MintedClient {
                url: format!(
                    "wss://example.invalid/client/hubs/alerts?access_token=fake&group={}",
                    access.group
                ),
                expires_in: 900,
                group: access.group.clone(),
            })
        }
    }

    struct RecordingPublisher {
        sent: Mutex<Vec<(String, String)>>,
    }

    impl RecordingPublisher {
        fn new() -> Self {
            Self {
                sent: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait::async_trait]
    impl AlertPublisher for RecordingPublisher {
        async fn publish(&self, group: &str, body: &[u8]) -> Result<(), PubSubFail> {
            let text = std::str::from_utf8(body)
                .map_err(|_| PubSubFail)?
                .to_string();
            self.sent
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push((group.to_string(), text));
            Ok(())
        }
    }

    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tower::ServiceExt;

    use super::*;
    use crate::config::Config;
    use crate::server::{Metrics, build_router_with};

    fn config(dir: &Path, token: &str, allow_enroll: bool) -> Config {
        Config {
            data_dir: dir.to_path_buf(),
            listen: "127.0.0.1:9".into(),
            token: token.into(),
            client_url: None,
            allow_enroll,
        }
    }

    fn app(dir: &Path, alerts: Alerts) -> axum::Router {
        build_router_with(
            &config(dir, "test-token", false),
            Arc::new(Metrics::default()),
            Arc::new(alerts),
        )
        .unwrap()
    }

    fn sse_alerts(dir: &Path) -> Alerts {
        Alerts::new(dir, Transport::Sse, LimitConfig::standard())
    }

    fn tight_alerts(dir: &Path) -> Alerts {
        Alerts::new(
            dir,
            Transport::Sse,
            LimitConfig {
                post_device: 2,
                post_vault: 3,
                token_device: 2,
                streams: 2,
            },
        )
    }

    async fn call(router: &axum::Router, request: Request<Body>) -> axum::response::Response {
        router.clone().oneshot(request).await.unwrap()
    }

    fn authed(method: &str, uri: &str, body: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", "Bearer test-token");
        if body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        builder
            .body(Body::from(body.unwrap_or("").to_string()))
            .unwrap()
    }

    async fn register(router: &axum::Router, id: Uuid) -> StatusCode {
        let response = call(
            router,
            authed(
                "POST",
                "/v1/devices",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        response.status()
    }

    fn blob() -> (String, String) {
        let nonce = B64.encode([7u8; 24]);
        let ciphertext = B64.encode([9u8; 32]);
        (nonce, ciphertext)
    }

    #[test]
    fn publish_request_rejects_host_label() {
        let (nonce, ciphertext) = blob();
        let raw = format!(
            r#"{{"device_id":"11111111-1111-4111-8111-111111111111","nonce":"{nonce}","ciphertext":"{ciphertext}","host_label":"tethra-vm"}}"#
        );
        assert!(parse_publish(raw.as_bytes()).is_err());
    }

    #[test]
    fn missing_connection_string_selects_sse() {
        let dir = tempdir().unwrap();
        let alerts = Alerts::from_connection(dir.path(), None, "alerts");
        assert!(matches!(alerts.transport, Transport::Sse));
    }

    #[test]
    fn a_set_but_unusable_connection_string_is_not_sse() {
        let dir = tempdir().unwrap();
        let alerts = Alerts::from_connection(dir.path(), Some("Endpoint=nope"), "alerts");
        assert!(matches!(alerts.transport, Transport::Broken));
    }

    #[tokio::test]
    async fn open_server_cannot_publish_or_register() {
        let dir = tempdir().unwrap();
        let alerts = sse_alerts(dir.path());
        let router = build_router_with(
            &config(dir.path(), "", false),
            Arc::new(Metrics::default()),
            Arc::new(alerts),
        )
        .unwrap();
        let response = call(
            &router,
            Request::builder()
                .method("POST")
                .uri("/v1/alerts")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = call(
            &router,
            Request::builder()
                .method("POST")
                .uri("/v1/devices")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"device_id":"11111111-1111-4111-8111-111111111111"}"#,
                ))
                .unwrap(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn publish_reaches_another_device_and_does_not_touch_the_data_dir() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        let publisher = Uuid::new_v4();
        let listener = Uuid::new_v4();
        assert_eq!(register(&router, publisher).await, StatusCode::NO_CONTENT);
        assert_eq!(register(&router, listener).await, StatusCode::NO_CONTENT);
        let before = dir_snapshot(dir.path());

        let mut listen = authed("GET", "/v1/alerts/stream", None);
        listen
            .headers_mut()
            .insert(DEVICE_HEADER, listener.to_string().parse().unwrap());
        let response = call(&router, listen).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .starts_with("text/event-stream")
        );
        let mut body = response.into_body();

        let (nonce, ciphertext) = blob();
        let post = format!(
            r#"{{"device_id":"{publisher}","nonce":"{nonce}","ciphertext":"{ciphertext}"}}"#
        );
        let response = call(&router, authed("POST", "/v1/alerts", Some(&post))).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(dir_snapshot(dir.path()), before);

        let frame = tokio::time::timeout(Duration::from_secs(2), body.frame())
            .await
            .expect("stream")
            .unwrap()
            .unwrap();
        let text = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
        assert!(text.contains("event: alert"), "{text}");
        let data = text
            .lines()
            .find_map(|line| line.strip_prefix("data:"))
            .unwrap()
            .trim();
        let parsed: serde_json::Value = serde_json::from_str(data).unwrap();
        assert_eq!(parsed["nonce"], nonce);
        assert_eq!(parsed["ciphertext"], ciphertext);
        assert_eq!(parsed["device_id"], publisher.to_string());
        assert!(parsed.get("host_label").is_none());
        assert!(parsed.get("state").is_none());
    }

    #[tokio::test]
    async fn revoked_device_cannot_publish_or_mint() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let response = call(
            &router,
            authed("DELETE", &format!("/v1/devices/{id}"), None),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let (nonce, ciphertext) = blob();
        let post =
            format!(r#"{{"device_id":"{id}","nonce":"{nonce}","ciphertext":"{ciphertext}"}}"#);
        let response = call(&router, authed("POST", "/v1/alerts", Some(&post))).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let again = call(
            &router,
            authed(
                "POST",
                "/v1/devices",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        assert_eq!(again.status(), StatusCode::UNAUTHORIZED);
        let token = call(
            &router,
            authed(
                "POST",
                "/v1/alerts/token",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        assert_eq!(token.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn over_budget_is_429() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), tight_alerts(dir.path()));
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let (nonce, ciphertext) = blob();
        let post =
            format!(r#"{{"device_id":"{id}","nonce":"{nonce}","ciphertext":"{ciphertext}"}}"#);
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&post)))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&post)))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        let limited = call(&router, authed("POST", "/v1/alerts", Some(&post))).await;
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(
            limited
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0)
                >= 1
        );
    }

    #[tokio::test]
    async fn a_ninth_stream_is_refused_at_the_test_cap() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), tight_alerts(dir.path()));
        let mut held = Vec::new();
        for _ in 0..2 {
            let id = Uuid::new_v4();
            assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
            let mut request = authed("GET", "/v1/alerts/stream", None);
            request
                .headers_mut()
                .insert(DEVICE_HEADER, id.to_string().parse().unwrap());
            let response = call(&router, request).await;
            assert_eq!(response.status(), StatusCode::OK);
            held.push(response);
        }
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let mut request = authed("GET", "/v1/alerts/stream", None);
        request
            .headers_mut()
            .insert(DEVICE_HEADER, id.to_string().parse().unwrap());
        let response = call(&router, request).await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        drop(held);
    }

    #[tokio::test]
    async fn an_oversized_blob_is_rejected() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let nonce = B64.encode([7u8; 24]);
        let ciphertext = B64.encode(vec![9u8; 1001]);
        let post =
            format!(r#"{{"device_id":"{id}","nonce":"{nonce}","ciphertext":"{ciphertext}"}}"#);
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&post)))
                .await
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[tokio::test]
    async fn host_label_and_a_short_nonce_are_rejected() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let (nonce, ciphertext) = blob();
        let labeled = format!(
            r#"{{"device_id":"{id}","nonce":"{nonce}","ciphertext":"{ciphertext}","host_label":"box"}}"#
        );
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&labeled)))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let short = format!(
            r#"{{"device_id":"{id}","nonce":"{}","ciphertext":"{ciphertext}"}}"#,
            B64.encode([1u8; 3])
        );
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&short)))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let long_nonce = "A".repeat(MAX_NONCE_B64 + 1);
        let long =
            format!(r#"{{"device_id":"{id}","nonce":"{long_nonce}","ciphertext":"{ciphertext}"}}"#);
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&long)))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn fake_minter_is_receive_only_and_a_failed_mint_is_503() {
        let dir = tempdir().unwrap();
        let minter = Arc::new(FakeMinter::new());
        let publisher = Arc::new(RecordingPublisher::new());
        let alerts = Alerts::new(
            dir.path(),
            Transport::Service {
                minter: minter.clone(),
                publisher: publisher.clone(),
            },
            LimitConfig::standard(),
        );
        let router = app(dir.path(), alerts);
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let response = call(
            &router,
            authed(
                "POST",
                "/v1/alerts/token",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["transport"], "webpubsub");
        assert!(parsed["group"].as_str().unwrap().starts_with("v-"));
        assert!(!parsed["url"].as_str().unwrap().contains("sendToGroup"));
        {
            let calls = minter.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert!(calls[0].roles.is_empty());
            assert_eq!(calls[0].groups, vec![calls[0].group.clone()]);
            assert!(!calls[0].group.contains("sendToGroup"));
        }

        let (nonce, ciphertext) = blob();
        let post =
            format!(r#"{{"device_id":"{id}","nonce":"{nonce}","ciphertext":"{ciphertext}"}}"#);
        assert_eq!(
            call(&router, authed("POST", "/v1/alerts", Some(&post)))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        {
            let sent = publisher.sent.lock().unwrap();
            assert_eq!(sent.len(), 1);
            let body: serde_json::Value = serde_json::from_str(&sent[0].1).unwrap();
            assert!(body.get("host_label").is_none());
            assert!(body.get("state").is_none());
            assert_eq!(body["device_id"], id.to_string());
        }

        let stream = {
            let mut request = authed("GET", "/v1/alerts/stream", None);
            request
                .headers_mut()
                .insert(DEVICE_HEADER, id.to_string().parse().unwrap());
            call(&router, request).await
        };
        assert_eq!(stream.status(), StatusCode::CONFLICT);

        *minter.fail.lock().unwrap() = true;
        let response = call(
            &router,
            authed(
                "POST",
                "/v1/alerts/token",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(!bytes.windows(3).any(|w| w == b"sse"));
    }

    #[tokio::test]
    async fn unset_transport_reports_sse_and_a_broken_string_reports_503() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        let id = Uuid::new_v4();
        assert_eq!(register(&router, id).await, StatusCode::NO_CONTENT);
        let response = call(
            &router,
            authed(
                "POST",
                "/v1/alerts/token",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["transport"], "sse");
        assert_eq!(parsed["stream"], "/v1/alerts/stream");

        let broken = app(
            dir.path(),
            Alerts::new(dir.path(), Transport::Broken, LimitConfig::standard()),
        );
        let response = call(
            &broken,
            authed(
                "POST",
                "/v1/alerts/token",
                Some(&format!(r#"{{"device_id":"{id}"}}"#)),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn the_active_device_cap_is_32() {
        let dir = tempdir().unwrap();
        let router = app(dir.path(), sse_alerts(dir.path()));
        for _ in 0..MAX_ACTIVE_DEVICES {
            assert_eq!(
                register(&router, Uuid::new_v4()).await,
                StatusCode::NO_CONTENT
            );
        }
        let response = call(
            &router,
            authed(
                "POST",
                "/v1/devices",
                Some(&format!(r#"{{"device_id":"{}"}}"#, Uuid::new_v4())),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
    }

    fn dir_snapshot(dir: &Path) -> Vec<(String, u64)> {
        let mut out = Vec::new();
        let entries = std::fs::read_dir(dir).unwrap();
        for entry in entries {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            let len = entry.metadata().unwrap().len();
            out.push((name, len));
        }
        out.sort();
        out
    }
}
