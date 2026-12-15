//! Shared sync DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::hlc::HybridClock;
use crate::vault::{Argon2Params, EncryptedBlob};

/// Opaque sync cursor. For FileBackend this is a revision counter string.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncCursor(pub String);

impl SyncCursor {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn parse_revision(&self) -> u64 {
        self.0.parse().unwrap_or(0)
    }

    pub fn from_revision(revision: u64) -> Self {
        Self(revision.to_string())
    }
}

/// Row shape every backend stores. Ciphertext only — never plaintext.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncItem {
    pub id: Uuid,
    pub kind: String,
    pub version: u64,
    pub updated_at: DateTime<Utc>,
    pub deleted: bool,
    /// Base64-encoded nonce.
    pub nonce: String,
    /// Base64-encoded ciphertext.
    pub ciphertext: String,
    /// Absent on items written before clocks existed. Compared ahead of `version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hlc: Option<HybridClock>,
    /// One previous ciphertext, kept when a merge discarded that plaintext.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<SyncPrevious>,
}

/// The losing item, still encrypted. One generation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPrevious {
    pub version: u64,
    pub nonce: String,
    pub ciphertext: String,
}

/// Shared vault header published into the sync backend.
///
/// Recovery wraps stay device-local (keyring) and are intentionally omitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedVaultHeader {
    pub salt: Vec<u8>,
    pub argon2: Argon2Params,
    pub wrapped_vault_key: EncryptedBlob,
    pub created_at: DateTime<Utc>,
    /// Present after a coordinated master-password change. Peers that still
    /// hold the previous vault key verify the attestation and adopt this header.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rekey_from: Option<RekeyFrom>,
}

/// Proof that a new shared header is a legitimate re-wrap of the same vault key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RekeyFrom {
    pub previous_salt: Vec<u8>,
    pub previous_argon2: Argon2Params,
    pub previous_wrapped_vault_key: EncryptedBlob,
    /// AEAD under the vault key binding the new wrap material.
    pub attestation: EncryptedBlob,
}

/// Tombstones are retained this many days before optional GC.
pub const TOMBSTONE_RETENTION_DAYS: i64 = 30;
