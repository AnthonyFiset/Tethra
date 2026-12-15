//! Cross-device agent alerts. Ciphertext only leaves the device.
//!
//! The key is HKDF of the vault key, separate from `auth_key` (which the
//! sync server sees) and from the key that seals vault items.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, Utc};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use uuid::Uuid;
use zeroize::Zeroizing;

use platform::{AppPaths, PlatformError, SecretStore};

use crate::vault::crypto::{self, NONCE_LEN, VaultKey};
use crate::{Error, Result};

const KEY_LEN: usize = 32;

const INFO: &[u8] = b"alert-enc-v1";
const AAD_PREFIX: &[u8] = b"alert-v1";
const MAX_LABEL: usize = 64;
const MAX_PLAINTEXT: usize = 512;
/// How far `at` may sit from the receiver's clock.
const MAX_SKEW: Duration = Duration::from_secs(5 * 60);
/// How long a nonce is remembered so a replay is dropped.
pub const NONCE_MEMORY: Duration = Duration::from_secs(10 * 60);

/// Where the device id is kept. Not a vault item: a vault item would sync
/// and collapse every device into one id.
pub const DEVICE_SECRET_KEY: &str = "alert-device-id";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertState {
    Waiting,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AlertPlaintext {
    pub v: u8,
    pub host_label: String,
    pub state: AlertState,
    pub at: DateTime<Utc>,
    pub running_session_id: Uuid,
    pub device_id: Uuid,
}

/// What the server and the other devices see beside the ciphertext.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AlertWire {
    pub device_id: Uuid,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Copy)]
pub struct AlertPrefs {
    pub others: bool,
    pub waiting: bool,
    pub done: bool,
    pub failed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    Ignore,
    /// Vault is locked. No host, project, or agent name.
    Generic,
    Show {
        title: String,
        body: String,
        running_session_id: Uuid,
    },
}

/// Nonces seen recently. Process memory only.
#[derive(Debug, Default)]
pub struct SeenNonces {
    entries: Vec<(String, DateTime<Utc>)>,
}

impl SeenNonces {
    pub fn remember(&mut self, nonce: &str, now: DateTime<Utc>) -> bool {
        self.entries.retain(|(_, at)| {
            now.signed_duration_since(*at).num_seconds() < NONCE_MEMORY.as_secs() as i64
        });
        if self.entries.iter().any(|(seen, _)| seen == nonce) {
            return false;
        }
        self.entries.push((nonce.to_string(), now));
        true
    }
}

pub fn derive_alert_key(vault_key: &[u8; KEY_LEN]) -> Result<[u8; KEY_LEN]> {
    let hk = Hkdf::<Sha256>::new(None, vault_key);
    let mut out = [0u8; KEY_LEN];
    hk.expand(INFO, &mut out)
        .map_err(|e| Error::Crypto(format!("alert key: {e}")))?;
    Ok(out)
}

pub fn validate_host_label(label: &str) -> Result<String> {
    let label = label.trim();
    if label.is_empty() || label.chars().count() > MAX_LABEL {
        return Err(Error::Crypto("host label length".into()));
    }
    if label.chars().any(is_unsafe_label_char) {
        return Err(Error::Crypto("host label".into()));
    }
    Ok(label.to_string())
}

fn is_unsafe_label_char(c: char) -> bool {
    let u = c as u32;
    c.is_control() || u == 0x7f || (0x202a..=0x202e).contains(&u) || (0x2066..=0x2069).contains(&u)
}

pub fn seal(
    vault_key: &VaultKey,
    vault_id: Uuid,
    device_id: Uuid,
    host_label: &str,
    state: AlertState,
    at: DateTime<Utc>,
    running_session_id: Uuid,
) -> Result<AlertWire> {
    let host_label = validate_host_label(host_label)?;
    let plain = AlertPlaintext {
        v: 1,
        host_label,
        state,
        at,
        running_session_id,
        device_id,
    };
    let bytes = serde_json::to_vec(&plain)?;
    if bytes.len() > MAX_PLAINTEXT {
        return Err(Error::Crypto("alert plaintext too large".into()));
    }
    let alert_key = Zeroizing::new(derive_alert_key(vault_key.expose())?);
    seal_with_alert_key(&alert_key, vault_id, device_id, &bytes)
}

pub fn seal_with_alert_key(
    alert_key: &[u8; KEY_LEN],
    vault_id: Uuid,
    device_id: Uuid,
    plaintext: &[u8],
) -> Result<AlertWire> {
    let key = VaultKey::new(*alert_key);
    let blob = crypto::seal_with_vault_key(&key, &aad(vault_id, device_id), plaintext)?;
    Ok(AlertWire {
        device_id,
        nonce: B64.encode(&blob.nonce),
        ciphertext: B64.encode(&blob.ciphertext),
    })
}

pub fn open(vault_key: &VaultKey, vault_id: Uuid, wire: &AlertWire) -> Result<AlertPlaintext> {
    let alert_key = Zeroizing::new(derive_alert_key(vault_key.expose())?);
    open_with_alert_key(&alert_key, vault_id, wire)
}

pub fn open_with_alert_key(
    alert_key: &[u8; KEY_LEN],
    vault_id: Uuid,
    wire: &AlertWire,
) -> Result<AlertPlaintext> {
    let nonce = B64
        .decode(wire.nonce.as_bytes())
        .map_err(|_| Error::Crypto("alert nonce".into()))?;
    let ciphertext = B64
        .decode(wire.ciphertext.as_bytes())
        .map_err(|_| Error::Crypto("alert ciphertext".into()))?;
    open_with_alert_key_raw(alert_key, vault_id, wire, nonce, ciphertext)
}

fn open_with_alert_key_raw(
    alert_key: &[u8; KEY_LEN],
    vault_id: Uuid,
    wire: &AlertWire,
    nonce: Vec<u8>,
    ciphertext: Vec<u8>,
) -> Result<AlertPlaintext> {
    if nonce.len() != NONCE_LEN {
        return Err(Error::Crypto("alert nonce".into()));
    }
    let key = VaultKey::new(*alert_key);
    let blob = crypto::EncryptedBlob { nonce, ciphertext };
    let bytes = crypto::open_with_vault_key(&key, &aad(vault_id, wire.device_id), &blob)?;
    let plain: AlertPlaintext =
        serde_json::from_slice(&bytes).map_err(|_| Error::Crypto("alert plaintext".into()))?;
    if plain.v != 1 || plain.device_id != wire.device_id {
        return Err(Error::Crypto("alert plaintext".into()));
    }
    validate_host_label(&plain.host_label)?;
    Ok(plain)
}

fn aad(vault_id: Uuid, device_id: Uuid) -> Vec<u8> {
    let mut out = Vec::with_capacity(AAD_PREFIX.len() + 32);
    out.extend_from_slice(AAD_PREFIX);
    out.extend_from_slice(vault_id.as_bytes());
    out.extend_from_slice(device_id.as_bytes());
    out
}

pub fn should_publish(
    state: AlertState,
    prefs: AlertPrefs,
    unlocked: bool,
    http_sync: bool,
) -> bool {
    if !unlocked || !http_sync || !prefs.others {
        return false;
    }
    match state {
        AlertState::Waiting => prefs.waiting,
        AlertState::Done => prefs.done,
        AlertState::Failed => prefs.failed,
    }
}

pub struct NoticeInput<'a> {
    pub plain: &'a AlertPlaintext,
    pub nonce: &'a str,
    pub prefs: AlertPrefs,
    pub locked: bool,
    pub self_device: Uuid,
    pub agent_name: Option<&'a str>,
    pub project_name: Option<&'a str>,
    pub now: DateTime<Utc>,
    pub seen: &'a mut SeenNonces,
}

/// What to show after a blob has been decrypted. `locked` skips the sentence.
pub fn notice(input: NoticeInput<'_>) -> Notice {
    let NoticeInput {
        plain,
        nonce,
        prefs,
        locked,
        self_device,
        agent_name,
        project_name,
        now,
        seen,
    } = input;
    if !seen.remember(nonce, now) || plain.device_id == self_device || !prefs.others {
        return Notice::Ignore;
    }
    let skew = now
        .signed_duration_since(plain.at)
        .num_seconds()
        .unsigned_abs();
    if skew > MAX_SKEW.as_secs() {
        return Notice::Ignore;
    }
    if locked {
        return Notice::Generic;
    }
    let allowed = match plain.state {
        AlertState::Waiting => prefs.waiting,
        AlertState::Done => prefs.done,
        AlertState::Failed => prefs.failed,
    };
    if !allowed {
        return Notice::Ignore;
    }
    let (title, body) = sentence(
        agent_name.unwrap_or("Agent"),
        &plain.host_label,
        project_name,
        plain.state,
    );
    Notice::Show {
        title,
        body,
        running_session_id: plain.running_session_id,
    }
}

pub fn sentence(
    agent: &str,
    host: &str,
    project: Option<&str>,
    state: AlertState,
) -> (String, String) {
    let agent = scrub(agent, 64);
    let host = scrub(host, MAX_LABEL);
    let phrase = match state {
        AlertState::Waiting => "is waiting for you",
        AlertState::Done => "is done",
        AlertState::Failed => "failed",
    };
    let body = match project
        .map(|name| scrub(name, 80))
        .filter(|name| !name.is_empty())
    {
        Some(project) => format!("{agent} on {host} · {project} {phrase}"),
        None => format!("{agent} on {host} {phrase}"),
    };
    ("Tethra".into(), body)
}

fn scrub(value: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if is_unsafe_label_char(c) {
            continue;
        }
        out.push(c);
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

/// Stable id for this install. The secret store first; a file in the app
/// data directory when the store cannot keep it. Never a vault item.
pub async fn load_or_create_device_id(
    secrets: &dyn SecretStore,
    paths: &dyn AppPaths,
) -> Result<Uuid> {
    if let Some(id) = read_secret(secrets).await? {
        return Ok(id);
    }
    let path = paths.data_dir().join("alert-device-id");
    if let Ok(text) = std::fs::read_to_string(&path)
        && let Ok(id) = Uuid::parse_str(text.trim())
    {
        let _ = secrets
            .set(DEVICE_SECRET_KEY, id.to_string().as_bytes())
            .await;
        return Ok(id);
    }
    let id = Uuid::new_v4();
    match secrets
        .set(DEVICE_SECRET_KEY, id.to_string().as_bytes())
        .await
    {
        Ok(()) => Ok(id),
        Err(PlatformError::Unsupported) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&path, id.to_string())?;
            Ok(id)
        }
        Err(other) => Err(other.into()),
    }
}

async fn read_secret(secrets: &dyn SecretStore) -> Result<Option<Uuid>> {
    match secrets.get(DEVICE_SECRET_KEY).await {
        Ok(Some(bytes)) => Ok(std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| Uuid::parse_str(text.trim()).ok())),
        Ok(None) => Ok(None),
        Err(PlatformError::Unsupported) => Ok(None),
        Err(other) => Err(other.into()),
    }
}

/// Group name from the token response: `v-{uuid}`.
pub fn vault_id_from_group(group: &str) -> Result<Uuid> {
    let id = group
        .strip_prefix("v-")
        .ok_or_else(|| Error::Crypto("alert group".into()))?;
    Uuid::parse_str(id).map_err(|_| Error::Crypto("alert group".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> VaultKey {
        VaultKey::new([9u8; 32])
    }

    fn ids() -> (Uuid, Uuid, Uuid) {
        (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3))
    }

    fn prefs(others: bool, waiting: bool, done: bool, failed: bool) -> AlertPrefs {
        AlertPrefs {
            others,
            waiting,
            done,
            failed,
        }
    }

    #[test]
    fn round_trip_and_the_wire_has_no_label() {
        let (vault, device, session) = ids();
        let at = DateTime::parse_from_rfc3339("2026-12-14T19:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let wire = seal(
            &key(),
            vault,
            device,
            " tethra-vm ",
            AlertState::Waiting,
            at,
            session,
        )
        .unwrap();
        let encoded = serde_json::to_string(&wire).unwrap();
        assert!(!encoded.contains("tethra-vm"));
        assert!(!encoded.contains("waiting"));
        let plain = open(&key(), vault, &wire).unwrap();
        assert_eq!(plain.host_label, "tethra-vm");
        assert_eq!(plain.state, AlertState::Waiting);
        assert_eq!(plain.device_id, device);
        assert_eq!(plain.running_session_id, session);
    }

    #[test]
    fn wrong_key_vault_or_device_does_not_open() {
        let (vault, device, session) = ids();
        let at = Utc::now();
        let wire = seal(&key(), vault, device, "box", AlertState::Done, at, session).unwrap();
        assert!(open(&VaultKey::new([1u8; 32]), vault, &wire).is_err());
        assert!(open(&key(), Uuid::from_u128(9), &wire).is_err());
        let mut swapped = wire.clone();
        swapped.device_id = Uuid::from_u128(8);
        assert!(open(&key(), vault, &swapped).is_err());
    }

    #[test]
    fn a_label_with_a_control_or_the_wrong_state_is_refused() {
        let (vault, device, session) = ids();
        assert!(
            seal(
                &key(),
                vault,
                device,
                "bad\nlabel",
                AlertState::Failed,
                Utc::now(),
                session,
            )
            .is_err()
        );
        assert!(serde_json::from_str::<AlertState>("\"running\"").is_err());
        assert!(serde_json::from_str::<AlertPlaintext>(
            r#"{"v":1,"host_label":"box","state":"waiting","at":"2026-12-14T19:00:00Z","running_session_id":"00000000-0000-0000-0000-000000000001","device_id":"00000000-0000-0000-0000-000000000002","message":"approve this"}"#
        )
        .is_err());
    }

    #[test]
    fn publish_follows_the_toggles_and_needs_http_sync() {
        let on = prefs(true, true, false, true);
        assert!(should_publish(AlertState::Waiting, on, true, true));
        assert!(!should_publish(AlertState::Done, on, true, true));
        assert!(should_publish(AlertState::Failed, on, true, true));
        assert!(!should_publish(AlertState::Waiting, on, false, true));
        assert!(!should_publish(AlertState::Waiting, on, true, false));
        assert!(!should_publish(
            AlertState::Waiting,
            prefs(false, true, true, true),
            true,
            true
        ));
    }

    #[test]
    fn the_sentence_and_the_locked_notice() {
        let (title, body) = sentence(
            "Claude",
            "tethra-vm",
            Some("api-refactor"),
            AlertState::Waiting,
        );
        assert_eq!(title, "Tethra");
        assert_eq!(
            body,
            "Claude on tethra-vm · api-refactor is waiting for you"
        );
        let (_, unknown) = sentence("Claude", "tethra-vm", None, AlertState::Waiting);
        assert_eq!(unknown, "Claude on tethra-vm is waiting for you");
        let (_, failed) = sentence(
            "Claude",
            "tethra-vm",
            Some("api-refactor"),
            AlertState::Failed,
        );
        assert_eq!(failed, "Claude on tethra-vm · api-refactor failed");

        let (vault, device, session) = ids();
        let now = DateTime::parse_from_rfc3339("2026-12-14T19:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let wire = seal(
            &key(),
            vault,
            device,
            "tethra-vm",
            AlertState::Waiting,
            now,
            session,
        )
        .unwrap();
        let plain = open(&key(), vault, &wire).unwrap();
        let mut seen = SeenNonces::default();
        let shown = notice(NoticeInput {
            plain: &plain,
            nonce: &wire.nonce,
            prefs: prefs(true, true, false, true),
            locked: false,
            self_device: Uuid::from_u128(99),
            agent_name: Some("Claude"),
            project_name: Some("api-refactor"),
            now,
            seen: &mut seen,
        });
        match shown {
            Notice::Show {
                body,
                running_session_id,
                ..
            } => {
                assert_eq!(
                    body,
                    "Claude on tethra-vm · api-refactor is waiting for you"
                );
                assert_eq!(running_session_id, session);
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            notice(NoticeInput {
                plain: &plain,
                nonce: &wire.nonce,
                prefs: prefs(true, true, false, true),
                locked: false,
                self_device: Uuid::from_u128(99),
                agent_name: Some("Claude"),
                project_name: Some("api-refactor"),
                now,
                seen: &mut seen,
            }),
            Notice::Ignore
        ));

        let mut seen = SeenNonces::default();
        assert_eq!(
            notice(NoticeInput {
                plain: &plain,
                nonce: &wire.nonce,
                prefs: prefs(true, true, true, true),
                locked: true,
                self_device: Uuid::from_u128(99),
                agent_name: Some("Claude"),
                project_name: Some("api-refactor"),
                now,
                seen: &mut seen,
            }),
            Notice::Generic
        );
        let mut seen = SeenNonces::default();
        assert!(matches!(
            notice(NoticeInput {
                plain: &plain,
                nonce: &wire.nonce,
                prefs: prefs(true, false, false, false),
                locked: false,
                self_device: Uuid::from_u128(99),
                agent_name: None,
                project_name: None,
                now,
                seen: &mut seen,
            }),
            Notice::Ignore
        ));
        let mut seen = SeenNonces::default();
        assert!(matches!(
            notice(NoticeInput {
                plain: &plain,
                nonce: &wire.nonce,
                prefs: prefs(true, true, true, true),
                locked: false,
                self_device: device,
                agent_name: None,
                project_name: None,
                now,
                seen: &mut seen,
            }),
            Notice::Ignore
        ));
        let mut seen = SeenNonces::default();
        let stale = now + chrono::Duration::minutes(6);
        assert!(matches!(
            notice(NoticeInput {
                plain: &plain,
                nonce: &wire.nonce,
                prefs: prefs(true, true, true, true),
                locked: false,
                self_device: Uuid::from_u128(99),
                agent_name: None,
                project_name: None,
                now: stale,
                seen: &mut seen,
            }),
            Notice::Ignore
        ));
    }

    #[test]
    fn group_name_is_the_vault_id() {
        let id = Uuid::from_u128(7);
        assert_eq!(vault_id_from_group(&format!("v-{id}")).unwrap(), id);
        assert!(vault_id_from_group("alerts").is_err());
    }
}
