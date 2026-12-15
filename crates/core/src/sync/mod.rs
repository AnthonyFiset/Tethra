//! Sync adapters and reconciliation.
//!
//! [`LocalOnly`] ships as the default. [`FileBackend`] stores opaque ciphertext
//! rows in a user-chosen directory (Dropbox, OneDrive, Syncthing, or a folder
//! on a Tailscale host). [`HttpBackend`] talks to the same row protocol over
//! HTTP so an always-on Linux box can host sync for Mac and Windows clients.
//!
//! Passwords, private keys, and assist API keys sync under the same item
//! encryption as hosts. A device can decline to take part. The shared
//! vault header (salt + password-wrapped vault key) is published so another
//! device can unlock with the same master password. Coordinated re-key
//! publishes a `rekey_from` attestation so peers adopt a new password wrap
//! without reset.

mod conflict;
mod encode;
mod engine;
mod file;
mod http;
mod merge;
mod types;

pub use conflict::wins_over;
pub use encode::{item_row_from_sync, sync_item_from_row};
pub use engine::{SyncEngine, SyncReport, SyncStatus};
pub use file::FileBackend;
pub use http::{AlertToken, HttpBackend, VaultChanged, VaultHeaderPublic, VaultWatch};
pub use types::{RekeyFrom, SyncCursor, SyncItem, SyncedVaultHeader, TOMBSTONE_RETENTION_DAYS};

use async_trait::async_trait;

use crate::Result;

/// Opaque storage the sync server / folder is allowed to see.
#[async_trait]
pub trait SyncBackend: Send + Sync {
    async fn pull(&self, since: &SyncCursor) -> Result<(Vec<SyncItem>, SyncCursor)>;
    /// `observed` is the revision this push was read from.
    /// `None` is an old client: a newer stored item is left in place, and the
    /// push still succeeds. `Some` rejects the whole push when that revision
    /// has moved or any item is older than the stored one.
    async fn push(&self, observed: Option<&SyncCursor>, items: &[SyncItem]) -> Result<SyncCursor>;
    async fn get_header(&self) -> Result<Option<SyncedVaultHeader>>;
    async fn put_header(&self, header: &SyncedVaultHeader) -> Result<()>;
}

/// No sync at all.
#[derive(Debug, Default)]
pub struct LocalOnly;

#[async_trait]
impl SyncBackend for LocalOnly {
    async fn pull(&self, since: &SyncCursor) -> Result<(Vec<SyncItem>, SyncCursor)> {
        Ok((Vec::new(), since.clone()))
    }

    async fn push(
        &self,
        _observed: Option<&SyncCursor>,
        _items: &[SyncItem],
    ) -> Result<SyncCursor> {
        Ok(SyncCursor::default())
    }

    async fn get_header(&self) -> Result<Option<SyncedVaultHeader>> {
        Ok(None)
    }

    async fn put_header(&self, _header: &SyncedVaultHeader) -> Result<()> {
        Ok(())
    }
}
