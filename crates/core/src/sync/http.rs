//! HTTP client for the self-hosted sync server.
//!
//! Authenticates with either a legacy shared bearer token or a vault-derived
//! `auth_key` session (`POST /v1/auth`). On 401 with an auth_key available,
//! refreshes the session once and retries.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::sync::SyncBackend;
use crate::sync::types::{SyncCursor, SyncItem, SyncedVaultHeader};
use crate::vault::Argon2Params;
use crate::{Error, Result};

#[derive(Default)]
struct AuthState {
    /// Legacy shared secret (optional). It is in the settings of the app, not
    /// in the vault.
    legacy_token: Option<Zeroizing<String>>,
    /// Vault HKDF auth_key (32 bytes); never logged.
    auth_key: Option<Zeroizing<[u8; 32]>>,
    /// Short-lived session from `/v1/auth` (sent as Bearer raw, not re-encoded).
    session: Option<Zeroizing<String>>,
    /// How often the key was taken away. The answer to a login that was under
    /// way at that moment is for nobody.
    cleared: u64,
    /// Last device-auth status for Settings UI.
    status: String,
}

/// Says which of them there are, never what they are.
impl fmt::Debug for AuthState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthState")
            .field("legacy_token", &self.legacy_token.is_some())
            .field("auth_key", &self.auth_key.is_some())
            .field("session", &self.session.is_some())
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct HttpBackend {
    base_url: String,
    auth: Arc<Mutex<AuthState>>,
}

impl HttpBackend {
    pub fn new(base_url: impl Into<String>, legacy_token: Option<String>) -> Self {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        Self {
            base_url,
            auth: Arc::new(Mutex::new(AuthState {
                legacy_token: legacy_token.map(Zeroizing::new),
                status: "configured".into(),
                ..Default::default()
            })),
        }
    }

    pub async fn set_auth_key(&self, auth_key: impl Into<Zeroizing<[u8; 32]>>) {
        let mut guard = self.auth.lock().await;
        guard.auth_key = Some(auth_key.into());
        guard.session = None;
        guard.status = "auth_key_ready".into();
    }

    /// Lets go of what came from the vault: its key, and the session that the
    /// server gave for it. The vault is locked, and from here on nobody can
    /// speak for it to the server until it has been unlocked.
    pub async fn clear_auth(&self) {
        let mut guard = self.auth.lock().await;
        if guard.auth_key.is_some() || guard.session.is_some() {
            guard.status = "configured".into();
        }
        guard.auth_key = None;
        guard.session = None;
        guard.cleared += 1;
    }

    /// Whether it has anything that came from the vault.
    pub async fn has_auth(&self) -> bool {
        let guard = self.auth.lock().await;
        guard.auth_key.is_some() || guard.session.is_some()
    }

    /// A bearer this process can send: a vault session, the key that creates
    /// one, or the legacy shared secret.
    #[cfg(feature = "sync-http")]
    pub(crate) async fn has_credential(&self) -> bool {
        let guard = self.auth.lock().await;
        guard.auth_key.is_some() || guard.session.is_some() || guard.legacy_token.is_some()
    }

    pub async fn auth_status(&self) -> String {
        self.auth.lock().await.status.clone()
    }

    /// Obtain a session token via `/v1/auth` when an auth_key is set.
    pub async fn ensure_session(&self) -> Result<()> {
        self.refresh_session().await
    }

    /// Register this vault's auth_key with the server (first device).
    pub async fn enroll(&self) -> Result<()> {
        let auth_key = {
            let guard = self.auth.lock().await;
            guard
                .auth_key
                .clone()
                .ok_or_else(|| Error::Sync("enroll requires vault unlock".into()))?
        };
        let url = format!("{}/v1/enroll", self.base_url);
        let body = key_request(&auth_key)?;
        let legacy = self.legacy_auth_header().await;
        match request("POST", &url, Some(&body), header_text(&legacy)).await {
            Ok(_) => {
                self.auth.lock().await.status = "enrolled".into();
                Ok(())
            }
            Err(Error::Sync(msg)) if msg.contains("409") => {
                self.auth.lock().await.status = "enrolled".into();
                Ok(())
            }
            Err(other) => Err(other),
        }
    }

    /// Fetch public KDF metadata (no auth).
    pub async fn fetch_vault_header_public(&self) -> Result<VaultHeaderPublic> {
        let url = format!("{}/v1/vault-header", self.base_url);
        let body = request("GET", &url, None, None).await?;
        serde_json::from_slice(&body).map_err(|e| Error::Sync(format!("vault-header decode: {e}")))
    }

    async fn legacy_auth_header(&self) -> Option<Zeroizing<String>> {
        self.auth
            .lock()
            .await
            .legacy_token
            .as_ref()
            .map(|token| Zeroizing::new(format!("Bearer {}", B64.encode(token.as_bytes()))))
    }

    async fn active_auth_header(&self) -> Option<Zeroizing<String>> {
        let guard = self.auth.lock().await;
        if let Some(session) = guard.session.as_ref() {
            return Some(Zeroizing::new(format!("Bearer {}", session.as_str())));
        }
        drop(guard);
        self.legacy_auth_header().await
    }

    async fn refresh_session(&self) -> Result<()> {
        let (auth_key, cleared) = {
            let guard = self.auth.lock().await;
            let key = guard.auth_key.clone();
            let key = key.ok_or_else(|| Error::Sync("no auth_key for /v1/auth".into()))?;
            (key, guard.cleared)
        };
        let url = format!("{}/v1/auth", self.base_url);
        let body = key_request(&auth_key)?;
        let response = Zeroizing::new(request("POST", &url, Some(&body), None).await?);
        let parsed: AuthResponse = serde_json::from_slice(&response)
            .map_err(|e| Error::Sync(format!("auth decode: {e}")))?;
        let token = Zeroizing::new(parsed.token);
        let mut guard = self.auth.lock().await;
        if guard.cleared != cleared {
            // The vault was locked while the server answered.
            return Err(Error::VaultLocked);
        }
        guard.session = Some(token);
        guard.status = "authenticated".into();
        Ok(())
    }

    /// Register this install with the alert routes. Idempotent.
    pub async fn register_alert_device(&self, device_id: uuid::Uuid) -> Result<()> {
        let url = format!("{}/v1/devices", self.base_url);
        let body = serde_json::to_vec(&AlertDeviceBody { device_id })?;
        self.request_authed("POST", &url, Some(&body)).await?;
        Ok(())
    }

    /// Post ciphertext. `device_id` is the registered id, not a host name.
    pub async fn post_alert(&self, wire: &crate::alerts::AlertWire) -> Result<()> {
        let url = format!("{}/v1/alerts", self.base_url);
        let body = serde_json::to_vec(wire)?;
        self.request_authed("POST", &url, Some(&body)).await?;
        Ok(())
    }

    /// Short-lived receive token, or the SSE fallback when Web PubSub is unset.
    pub async fn alert_token(&self, device_id: uuid::Uuid) -> Result<AlertToken> {
        let url = format!("{}/v1/alerts/token", self.base_url);
        let body = serde_json::to_vec(&AlertDeviceBody { device_id })?;
        let bytes = self.request_authed("POST", &url, Some(&body)).await?;
        serde_json::from_slice(&bytes).map_err(|e| Error::Sync(format!("alert token: {e}")))
    }

    /// Origin and bearer for a long-lived `GET /v1/alerts/stream`. The body is
    /// not buffered here.
    pub async fn alert_stream_auth(&self, device_id: uuid::Uuid) -> Result<AlertStreamAuth> {
        self.ensure_bearer().await?;
        let authorization = self
            .active_auth_header()
            .await
            .ok_or_else(|| Error::Sync("no bearer for alerts".into()))?;
        Ok(AlertStreamAuth {
            url: format!("{}/v1/alerts/stream", self.base_url),
            authorization: authorization.to_string(),
            device_id,
        })
    }

    async fn ensure_bearer(&self) -> Result<()> {
        let needs = {
            let guard = self.auth.lock().await;
            guard.session.is_none() && guard.auth_key.is_some()
        };
        if needs {
            self.refresh_session().await?;
        }
        Ok(())
    }

    async fn request_authed(
        &self,
        method: &str,
        url: &str,
        body: Option<&[u8]>,
    ) -> Result<Vec<u8>> {
        let auth = self.active_auth_header().await;
        match request(method, url, body, header_text(&auth)).await {
            Ok(bytes) => Ok(bytes),
            Err(Error::Sync(msg)) if msg.contains("401") => {
                // Prefer vault session refresh when possible.
                if self.auth.lock().await.auth_key.is_some() {
                    self.refresh_session().await?;
                    let auth = self.active_auth_header().await;
                    request(method, url, body, header_text(&auth)).await
                } else {
                    Err(Error::Sync(msg))
                }
            }
            Err(other) => Err(other),
        }
    }

    /// Authenticated request that leaves the status and body for the caller.
    /// A 401 with an auth key refreshes the session once. Transport failures
    /// are the only `Err`; the response body is not copied into the error.
    #[cfg(feature = "sync-http")]
    pub(crate) async fn open_authed(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<reqwest::Response> {
        let url = format!("{}{path}", self.base_url);
        let response = self
            .send_once(method, &url, body.as_deref(), timeout)
            .await?;
        if response.status().as_u16() == 401 && self.auth.lock().await.auth_key.is_some() {
            self.refresh_session().await?;
            return self.send_once(method, &url, body.as_deref(), timeout).await;
        }
        Ok(response)
    }

    #[cfg(feature = "sync-http")]
    async fn send_once(
        &self,
        method: &str,
        url: &str,
        body: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<reqwest::Response> {
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .build()
            .map_err(|error| Error::Sync(format!("http client: {error}")))?;
        let mut builder = match method {
            "GET" => client.get(url),
            "POST" => client.post(url),
            other => return Err(Error::Sync(format!("unsupported method {other}"))),
        };
        if let Some(header) = self.active_auth_header().await {
            builder = builder.header("authorization", header.as_str());
        }
        if let Some(bytes) = body {
            builder = builder
                .header("content-type", "application/json")
                .body(bytes.to_vec());
        }
        builder
            .send()
            .await
            .map_err(|error| Error::Sync(format!("http {method}: {error}")))
    }

    /// Wait until another device has pushed, or until `timeout`.
    ///
    /// [`VaultWatch::Unavailable`] means this server has no event stream (or it
    /// cannot be reached). The caller keeps the periodic pull. A timeout with
    /// the stream still open is [`VaultWatch::TimedOut`]: reconnect, do not pull.
    pub async fn wait_for_vault_change(&self, timeout: Duration) -> VaultWatch {
        #[cfg(feature = "sync-http")]
        {
            self.wait_for_vault_change_http(timeout).await
        }
        #[cfg(not(feature = "sync-http"))]
        {
            let _ = timeout;
            VaultWatch::Unavailable
        }
    }

    #[cfg(feature = "sync-http")]
    async fn wait_for_vault_change_http(&self, timeout: Duration) -> VaultWatch {
        match self.read_vault_event(timeout).await {
            WatchAttempt::Event(event) => VaultWatch::Changed(event),
            WatchAttempt::TimedOut => VaultWatch::TimedOut,
            WatchAttempt::Unauthorized if self.auth.lock().await.auth_key.is_some() => {
                if self.refresh_session().await.is_err() {
                    return VaultWatch::Unavailable;
                }
                match self.read_vault_event(timeout).await {
                    WatchAttempt::Event(event) => VaultWatch::Changed(event),
                    WatchAttempt::TimedOut => VaultWatch::TimedOut,
                    WatchAttempt::Unauthorized | WatchAttempt::Unavailable => {
                        VaultWatch::Unavailable
                    }
                }
            }
            WatchAttempt::Unauthorized | WatchAttempt::Unavailable => VaultWatch::Unavailable,
        }
    }

    #[cfg(feature = "sync-http")]
    async fn read_vault_event(&self, timeout: Duration) -> WatchAttempt {
        use futures_util::StreamExt;
        use reqwest::Client;

        let Ok(client) = Client::builder().timeout(timeout).build() else {
            return WatchAttempt::Unavailable;
        };
        let url = format!("{}/v1/events", self.base_url);
        let auth = self.active_auth_header().await;
        let mut builder = client.get(&url).header("accept", "text/event-stream");
        if let Some(header) = auth.as_ref() {
            builder = builder.header("authorization", header.as_str());
        }
        let response = match builder.send().await {
            Ok(response) => response,
            Err(err) if err.is_timeout() => return WatchAttempt::TimedOut,
            Err(_) => return WatchAttempt::Unavailable,
        };
        let status = response.status();
        if status.as_u16() == 401 {
            return WatchAttempt::Unauthorized;
        }
        if status.as_u16() == 404 || status.as_u16() == 405 || !status.is_success() {
            return WatchAttempt::Unavailable;
        }
        let mut body = response.bytes_stream();
        let mut buffer = String::new();
        loop {
            match body.next().await {
                Some(Ok(chunk)) => {
                    let text = String::from_utf8_lossy(&chunk);
                    if let Some(event) = push_sse(&mut buffer, &text) {
                        return WatchAttempt::Event(event);
                    }
                }
                Some(Err(err)) if err.is_timeout() => return WatchAttempt::TimedOut,
                // The stream opened and then ended (a proxy idle limit, the
                // server closing it). Reconnect. A missing endpoint never gets
                // here: that is a 404 before the body.
                Some(Err(_)) | None => return WatchAttempt::TimedOut,
            }
        }
    }
}

/// What a waiting device hears from `GET /v1/events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultWatch {
    Changed(VaultChanged),
    /// The stream stayed up and nothing was pushed.
    TimedOut,
    /// No stream, or it cannot be reached. Keep the periodic pull.
    Unavailable,
}

/// Metadata from a push. Extra fields are refused so a ciphertext row cannot
/// ride along unnoticed.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct VaultChanged {
    pub cursor: String,
    pub item_count: u64,
}

#[cfg(feature = "sync-http")]
enum WatchAttempt {
    Event(VaultChanged),
    TimedOut,
    Unauthorized,
    Unavailable,
}

/// Feed the next chunk of an event stream. Returns the first vault event in it.
#[cfg(any(test, feature = "sync-http"))]
fn push_sse(buffer: &mut String, chunk: &str) -> Option<VaultChanged> {
    buffer.push_str(&chunk.replace("\r\n", "\n"));
    while let Some(at) = buffer.find("\n\n") {
        let frame = buffer[..at].to_string();
        *buffer = buffer[at + 2..].to_string();
        if let Some(event) = parse_vault_frame(&frame) {
            return Some(event);
        }
    }
    None
}

#[cfg(any(test, feature = "sync-http"))]
fn parse_vault_frame(frame: &str) -> Option<VaultChanged> {
    let mut event = String::new();
    let mut data = String::new();
    for line in frame.lines() {
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = name.trim().to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value.trim_start());
        }
    }
    if !event.is_empty() && event != "vault" {
        return None;
    }
    if data.is_empty() {
        return None;
    }
    serde_json::from_str(&data).ok()
}

#[derive(serde::Serialize)]
struct AuthKeyRequest<'a> {
    auth_key: &'a str,
}

/// The body that shows the server the key of the vault.
fn key_request(auth_key: &[u8; 32]) -> Result<Zeroizing<Vec<u8>>> {
    let encoded = Zeroizing::new(B64.encode(auth_key));
    let body = serde_json::to_vec(&AuthKeyRequest { auth_key: &encoded })?;
    Ok(Zeroizing::new(body))
}

#[derive(serde::Deserialize)]
struct AuthResponse {
    token: String,
    #[allow(dead_code)]
    expires_in: u64,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct VaultHeaderPublic {
    pub salt: Vec<u8>,
    pub argon2: Argon2Params,
}

#[async_trait]
impl SyncBackend for HttpBackend {
    async fn pull(&self, since: &SyncCursor) -> Result<(Vec<SyncItem>, SyncCursor)> {
        let url = format!(
            "{}/v1/items?since={}",
            self.base_url,
            urlencoding_lite(&since.0)
        );
        let body = self.request_authed("GET", &url, None).await?;
        let parsed: PullResponse =
            serde_json::from_slice(&body).map_err(|e| Error::Sync(format!("pull decode: {e}")))?;
        Ok((parsed.items, parsed.cursor))
    }

    async fn push(&self, observed: Option<&SyncCursor>, items: &[SyncItem]) -> Result<SyncCursor> {
        let url = format!("{}/v1/items", self.base_url);
        let body = serde_json::to_vec(&PushRequest {
            items: items.to_vec(),
            base_cursor: observed.cloned(),
        })?;
        let response = match self.request_authed("POST", &url, Some(&body)).await {
            Ok(response) => response,
            Err(Error::Sync(msg)) if msg.split_whitespace().any(|word| word == "409") => {
                return Err(Error::SyncConflict);
            }
            Err(other) => return Err(other),
        };
        let parsed: PushResponse = serde_json::from_slice(&response)
            .map_err(|e| Error::Sync(format!("push decode: {e}")))?;
        Ok(parsed.cursor)
    }

    async fn get_header(&self) -> Result<Option<SyncedVaultHeader>> {
        let url = format!("{}/v1/header", self.base_url);
        match self.request_authed("GET", &url, None).await {
            Ok(body) if body.is_empty() || body == b"null" => Ok(None),
            Ok(body) => {
                let header = serde_json::from_slice(&body)
                    .map_err(|e| Error::Sync(format!("header decode: {e}")))?;
                Ok(Some(header))
            }
            Err(Error::Sync(msg)) if msg.contains("404") => Ok(None),
            Err(other) => Err(other),
        }
    }

    async fn put_header(&self, header: &SyncedVaultHeader) -> Result<()> {
        let url = format!("{}/v1/header", self.base_url);
        let body = serde_json::to_vec(header)?;
        let _ = self.request_authed("PUT", &url, Some(&body)).await?;
        Ok(())
    }
}

#[derive(serde::Serialize)]
struct AlertDeviceBody {
    device_id: uuid::Uuid,
}

/// How to listen. `url` on the Web PubSub variant is a bearer; do not log it.
#[derive(serde::Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase")]
pub enum AlertToken {
    #[serde(rename = "webpubsub")]
    WebPubSub {
        url: String,
        expires_in: u64,
        group: String,
    },
    #[serde(rename = "sse")]
    Sse {
        stream: String,
        expires_in: u64,
        group: String,
    },
}

impl AlertToken {
    pub fn group(&self) -> &str {
        match self {
            Self::WebPubSub { group, .. } | Self::Sse { group, .. } => group,
        }
    }

    /// Client URL when this token is for Web PubSub. It is a bearer.
    pub fn web_pubsub_url(&self) -> Option<&str> {
        match self {
            Self::WebPubSub { url, .. } => Some(url),
            Self::Sse { .. } => None,
        }
    }
}

impl std::fmt::Debug for AlertToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WebPubSub {
                expires_in, group, ..
            } => f
                .debug_struct("WebPubSub")
                .field("expires_in", expires_in)
                .field("group", group)
                .finish_non_exhaustive(),
            Self::Sse {
                stream,
                expires_in,
                group,
            } => f
                .debug_struct("Sse")
                .field("stream", stream)
                .field("expires_in", expires_in)
                .field("group", group)
                .finish(),
        }
    }
}

pub struct AlertStreamAuth {
    pub url: String,
    pub authorization: String,
    pub device_id: uuid::Uuid,
}

#[derive(serde::Serialize)]
struct PushRequest {
    items: Vec<SyncItem>,
    /// Revision this push was read from. Omitted by an old client.
    #[serde(skip_serializing_if = "Option::is_none")]
    base_cursor: Option<SyncCursor>,
}

#[derive(serde::Deserialize)]
struct PushResponse {
    cursor: SyncCursor,
}

#[derive(serde::Deserialize)]
struct PullResponse {
    items: Vec<SyncItem>,
    cursor: SyncCursor,
}

fn urlencoding_lite(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn header_text(header: &Option<Zeroizing<String>>) -> Option<&str> {
    header.as_ref().map(|text| text.as_str())
}

async fn request(
    method: &str,
    url: &str,
    body: Option<&[u8]>,
    auth: Option<&str>,
) -> Result<Vec<u8>> {
    #[cfg(feature = "sync-http")]
    {
        use reqwest::Client;
        let client = Client::new();
        let mut builder = match method {
            "GET" => client.get(url),
            "POST" => client.post(url),
            "PUT" => client.put(url),
            other => return Err(Error::Sync(format!("unsupported method {other}"))),
        };
        if let Some(token) = auth {
            builder = builder.header("Authorization", token);
        }
        if let Some(bytes) = body {
            builder = builder
                .header("Content-Type", "application/json")
                .body(bytes.to_vec());
        }
        let response = builder
            .send()
            .await
            .map_err(|e| Error::Sync(format!("http {method}: {e}")))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|e| Error::Sync(format!("http body: {e}")))?;
        if !status.is_success() {
            return Err(Error::Sync(format!(
                "http {method} {status}: {}",
                String::from_utf8_lossy(&bytes)
            )));
        }
        Ok(bytes.to_vec())
    }
    #[cfg(not(feature = "sync-http"))]
    {
        let _ = (method, url, body, auth);
        Err(Error::Unsupported(
            "HttpBackend requires the sync-http feature".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn backend() -> HttpBackend {
        HttpBackend::new("http://127.0.0.1:9", Some("shared-token".into()))
    }

    /// The vault forgets its keys when it locks. Whoever has a copy has to do
    /// the same, and the session that the server gave for it goes with it.
    #[tokio::test]
    async fn nothing_of_the_vault_is_left_behind_a_lock() {
        let http = backend();
        http.set_auth_key(Zeroizing::new([7; 32])).await;
        http.auth.lock().await.session = Some(Zeroizing::new("live-session".into()));
        assert!(http.has_auth().await);
        let header = http.active_auth_header().await.unwrap();
        assert_eq!(header.as_str(), "Bearer live-session");

        http.clear_auth().await;

        assert!(!http.has_auth().await);
        let header = http.active_auth_header().await.unwrap();
        assert!(!header.contains("live-session"), "{}", header.as_str());
        let refused = http.ensure_session().await.unwrap_err().to_string();
        assert!(refused.contains("no auth_key"), "{refused}");
        let refused = http.enroll().await.unwrap_err().to_string();
        assert!(refused.contains("requires vault unlock"), "{refused}");
    }

    #[tokio::test]
    async fn a_log_shows_no_key_and_no_token() {
        let http = backend();
        http.set_auth_key(Zeroizing::new([7; 32])).await;
        http.auth.lock().await.session = Some(Zeroizing::new("live-session".into()));
        let shown = format!("{http:?} {:?}", http.auth.lock().await);
        for secret in ["live-session", "shared-token", "7, 7"] {
            assert!(!shown.contains(secret), "{shown}");
        }
    }

    /// The server answers a login when the vault is locked already.
    #[cfg(feature = "sync-http")]
    #[tokio::test]
    async fn a_login_that_is_answered_after_the_lock_is_for_nobody() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let http = HttpBackend::new(url, None);
        http.set_auth_key(Zeroizing::new([7; 32])).await;
        let login = tokio::spawn({
            let http = http.clone();
            async move { http.ensure_session().await }
        });
        let (mut asked, _) = server.accept().await.unwrap();
        let mut start = [0; 16];
        asked.read_exact(&mut start).await.unwrap();

        http.clear_auth().await;

        let body = r#"{"token":"late","expires_in":60}"#;
        let answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        asked.write_all(answer.as_bytes()).await.unwrap();
        let mut rest = Vec::new();
        let _ = asked.read_to_end(&mut rest).await;
        let ended = login.await.unwrap();
        assert!(matches!(ended, Err(Error::VaultLocked)), "{ended:?}");
        assert!(!http.has_auth().await);
    }

    /// A 409 is the server refusing a stale push. The engine retries on that,
    /// and on no other HTTP failure.
    #[cfg(feature = "sync-http")]
    #[tokio::test]
    async fn a_rejected_push_is_a_conflict() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let http = HttpBackend::new(url, Some("shared-token".into()));
        let pushed = tokio::spawn({
            let http = http.clone();
            async move {
                http.push(Some(&crate::sync::SyncCursor::from_revision(3)), &[])
                    .await
            }
        });
        let (mut asked, _) = server.accept().await.unwrap();
        let mut buf = vec![0; 1024];
        let n = asked.read(&mut buf).await.unwrap();
        let request = String::from_utf8_lossy(&buf[..n]);
        assert!(request.contains("\"base_cursor\":\"3\""), "{request}");
        let answer = "HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        asked.write_all(answer.as_bytes()).await.unwrap();
        let ended = pushed.await.unwrap();
        assert!(matches!(ended, Err(Error::SyncConflict)), "{ended:?}");
    }

    #[test]
    fn an_event_is_only_the_cursor_and_the_count() {
        let mut buffer = String::new();
        let noise = ": ping\n\n";
        assert!(push_sse(&mut buffer, noise).is_none());
        let frame =
            "event: vault\ndata: {\"cursor\":\"3\",\"item_count\":2,\"ciphertext\":\"no\"}\n\n";
        assert!(
            push_sse(&mut buffer, frame).is_none(),
            "extra fields are refused"
        );
        buffer.clear();
        let event = push_sse(
            &mut buffer,
            "event: vault\ndata: {\"cursor\":\"3\",\"item_count\":2}\n\n",
        )
        .unwrap();
        assert_eq!(
            event,
            VaultChanged {
                cursor: "3".into(),
                item_count: 2,
            }
        );
    }

    #[cfg(feature = "sync-http")]
    #[tokio::test]
    async fn a_missing_event_stream_falls_back() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let http = HttpBackend::new(url, None);
        let task =
            tokio::spawn(async move { http.wait_for_vault_change(Duration::from_secs(2)).await });
        let (mut sock, _) = server.accept().await.unwrap();
        let mut buf = [0u8; 256];
        let _ = sock.read(&mut buf).await.unwrap();
        sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert_eq!(task.await.unwrap(), VaultWatch::Unavailable);
    }

    #[cfg(feature = "sync-http")]
    #[tokio::test]
    async fn a_vault_event_wakes_the_client() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let http = HttpBackend::new(url, None);
        let task =
            tokio::spawn(async move { http.wait_for_vault_change(Duration::from_secs(2)).await });
        let (mut sock, _) = server.accept().await.unwrap();
        let mut buf = [0u8; 512];
        let _ = sock.read(&mut buf).await.unwrap();
        let body = "event: vault\ndata: {\"cursor\":\"8\",\"item_count\":1}\n\n";
        let answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        sock.write_all(answer.as_bytes()).await.unwrap();
        assert_eq!(
            task.await.unwrap(),
            VaultWatch::Changed(VaultChanged {
                cursor: "8".into(),
                item_count: 1,
            })
        );
    }
}
