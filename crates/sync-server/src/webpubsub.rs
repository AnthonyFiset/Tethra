//! Azure Web PubSub client tokens and group send for `tethra-pubsub`.
//!
//! The connection string stays in the process. Nothing here calls Azure
//! Resource Manager, creates a hub, or logs the access key. A client token
//! can join one group and cannot publish; publish is a service-side send.

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::alerts::{ClientAccess, MintedClient};

const TOKEN_TTL_SECS: u64 = 15 * 60;
const API_VERSION: &str = "2024-12-01";

type HmacSha256 = Hmac<Sha256>;

/// Why a mint or a send did not happen. The message is fixed so a connection
/// string or a request URL cannot leak through it.
#[derive(Debug)]
pub struct PubSubFail;

impl fmt::Display for PubSubFail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("web pubsub unavailable")
    }
}

pub struct WebPubSub {
    endpoint: String,
    host: String,
    key: Zeroizing<Vec<u8>>,
    hub: String,
    client: reqwest::Client,
}

impl fmt::Debug for WebPubSub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebPubSub")
            .field("hub", &self.hub)
            .finish_non_exhaustive()
    }
}

impl WebPubSub {
    pub fn connect(connection: &str, hub: &str) -> Result<Self, PubSubFail> {
        if !valid_hub(hub) {
            return Err(PubSubFail);
        }
        let (endpoint, host, key) = parse_connection(connection).ok_or(PubSubFail)?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|_| PubSubFail)?;
        Ok(Self {
            endpoint,
            host,
            key,
            hub: hub.to_string(),
            client,
        })
    }

    pub fn mint(&self, access: &ClientAccess) -> Result<MintedClient, PubSubFail> {
        // Fail closed: a client token never carries a send permission, and it
        // joins exactly the one group the caller named.
        if !access.roles.is_empty() || access.groups.len() != 1 || access.groups[0] != access.group
        {
            return Err(PubSubFail);
        }
        if !access.group.starts_with("v-") {
            return Err(PubSubFail);
        }
        let now = unix_now();
        let aud = format!("https://{}/client/hubs/{}", self.host, self.hub);
        let claims = ClientClaims {
            aud: &aud,
            iat: now,
            exp: now.saturating_add(TOKEN_TTL_SECS),
            sub: &access.device_id,
            group: &access.group,
        };
        let payload = serde_json::to_vec(&claims).map_err(|_| PubSubFail)?;
        let token = sign_hs256(&self.key, &payload)?;
        let url = format!(
            "wss://{}/client/hubs/{}?access_token={token}",
            self.host, self.hub
        );
        Ok(MintedClient {
            url,
            expires_in: TOKEN_TTL_SECS,
            group: access.group.clone(),
        })
    }

    pub async fn publish(&self, group: &str, body: &[u8]) -> Result<(), PubSubFail> {
        let request = self.group_send(group, body)?;
        let response = self
            .client
            .post(&request.url)
            .bearer_auth(&request.token)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(request.body)
            .send()
            .await
            .map_err(|_| PubSubFail)?;
        if response.status().is_success() {
            Ok(())
        } else {
            tracing::warn!(status = %response.status(), "web pubsub send rejected");
            Err(PubSubFail)
        }
    }

    /// The service-side send, without performing it. Tests check the path and
    /// the token audience; they do not print the access key.
    pub fn group_send(&self, group: &str, body: &[u8]) -> Result<GroupSend, PubSubFail> {
        if group.is_empty() || group.contains('/') || group.contains('?') {
            return Err(PubSubFail);
        }
        let now = unix_now();
        let aud = format!("{}/api", self.endpoint);
        let claims = ServerClaims {
            aud: &aud,
            iat: now,
            exp: now.saturating_add(10 * 60),
        };
        let payload = serde_json::to_vec(&claims).map_err(|_| PubSubFail)?;
        let token = sign_hs256(&self.key, &payload)?;
        let url = format!(
            "{}/api/hubs/{}/groups/{group}/:send?api-version={API_VERSION}",
            self.endpoint, self.hub
        );
        Ok(GroupSend {
            url,
            token,
            body: body.to_vec(),
        })
    }
}

pub struct GroupSend {
    pub url: String,
    pub token: String,
    pub body: Vec<u8>,
}

#[derive(Serialize)]
struct ClientClaims<'a> {
    aud: &'a str,
    iat: u64,
    exp: u64,
    sub: &'a str,
    #[serde(rename = "webpubsub.group")]
    group: &'a str,
}

#[derive(Serialize)]
struct ServerClaims<'a> {
    aud: &'a str,
    iat: u64,
    exp: u64,
}

fn valid_hub(hub: &str) -> bool {
    !hub.is_empty()
        && hub.len() <= 64
        && hub
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn parse_connection(raw: &str) -> Option<(String, String, Zeroizing<Vec<u8>>)> {
    let mut endpoint = None;
    let mut key = None;
    for part in raw.split(';') {
        let Some((name, value)) = part.split_once('=') else {
            continue;
        };
        match name.trim() {
            "Endpoint" => endpoint = Some(value.trim().trim_end_matches('/').to_string()),
            "AccessKey" => key = Some(value.trim().to_string()),
            _ => {}
        }
    }
    let endpoint = endpoint?;
    let key = key.filter(|k| !k.is_empty())?;
    let host = endpoint
        .strip_prefix("https://")?
        .split('/')
        .next()
        .unwrap_or("")
        .to_string();
    if host.is_empty() || host.contains('@') || host.contains(' ') {
        return None;
    }
    let key_bytes = B64.decode(key.as_bytes()).ok()?;
    if key_bytes.is_empty() {
        return None;
    }
    Some((endpoint, host, Zeroizing::new(key_bytes)))
}

fn sign_hs256(key: &[u8], payload: &[u8]) -> Result<String, PubSubFail> {
    let header = b64url(br#"{"alg":"HS256","typ":"JWT"}"#);
    let body = b64url(payload);
    let signing = format!("{header}.{body}");
    let mut mac = HmacSha256::new_from_slice(key).map_err(|_| PubSubFail)?;
    mac.update(signing.as_bytes());
    let sig = mac.finalize().into_bytes();
    Ok(format!("{signing}.{}", b64url(&sig)))
}

fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Decode a JWT payload. Tests use this; it does not check the signature.
#[cfg(test)]
fn jwt_payload(token: &str) -> serde_json::Value {
    let payload = token.split('.').nth(1).expect("payload");
    let bytes = URL_SAFE_NO_PAD.decode(payload).expect("b64");
    serde_json::from_slice(&bytes).expect("json")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection() -> String {
        // A made-up key. Not an Azure secret.
        let key = B64.encode(b"0123456789abcdef0123456789abcdef");
        format!("Endpoint=https://example.invalid;AccessKey={key};Version=1.0")
    }

    fn access(group: &str) -> ClientAccess {
        ClientAccess {
            device_id: "11111111-1111-4111-8111-111111111111".into(),
            group: group.into(),
            roles: Vec::new(),
            groups: vec![group.into()],
        }
    }

    #[test]
    fn client_token_joins_one_group_and_cannot_send() {
        let svc = WebPubSub::connect(&connection(), "alerts").unwrap();
        let group = "v-22222222-2222-4222-8222-222222222222";
        let minted = svc.mint(&access(group)).unwrap();
        assert!(
            minted
                .url
                .starts_with("wss://example.invalid/client/hubs/alerts?access_token=")
        );
        assert!(!minted.url.contains("sendToGroup"));
        assert_eq!(minted.expires_in, TOKEN_TTL_SECS);
        assert_eq!(minted.group, group);
        let token = minted.url.split("access_token=").nth(1).unwrap();
        let claims = jwt_payload(token);
        assert_eq!(claims["aud"], "https://example.invalid/client/hubs/alerts");
        assert_eq!(claims["sub"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(claims["webpubsub.group"], group);
        assert!(claims.get("role").is_none());
        assert_eq!(
            claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap(),
            TOKEN_TTL_SECS
        );
        let rendered = format!("{svc:?}");
        assert!(!rendered.contains("0123456789abcdef"));
        assert!(!rendered.contains("AccessKey"));
    }

    #[test]
    fn client_token_refuses_a_send_role() {
        let svc = WebPubSub::connect(&connection(), "alerts").unwrap();
        let mut access = access("v-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        access.roles.push("webpubsub.sendToGroup.v-group".into());
        assert!(svc.mint(&access).is_err());
    }

    #[test]
    fn group_send_url_uses_the_service_api() {
        let svc = WebPubSub::connect(&connection(), "alerts").unwrap();
        let send = svc
            .group_send("v-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b"{}")
            .unwrap();
        assert_eq!(
            send.url,
            "https://example.invalid/api/hubs/alerts/groups/v-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/:send?api-version=2024-12-01"
        );
        let claims = jwt_payload(&send.token);
        assert_eq!(claims["aud"], "https://example.invalid/api");
        assert!(claims.get("role").is_none());
        assert_eq!(send.body, b"{}");
    }

    #[test]
    fn a_bad_connection_string_does_not_connect() {
        assert!(WebPubSub::connect("not a connection", "alerts").is_err());
        assert!(WebPubSub::connect(&connection(), "bad hub").is_err());
        let key = B64.encode(b"0123456789abcdef0123456789abcdef");
        let http = format!("Endpoint=http://example.invalid;AccessKey={key};Version=1.0");
        assert!(WebPubSub::connect(&http, "alerts").is_err());
    }
}
