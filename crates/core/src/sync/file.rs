//! Directory-backed sync storage.
//!
//! Layout:
//! ```text
//! <root>/
//!   manifest.json
//!   vault-header.json
//!   items/<uuid>.json
//! ```
//!
//! Writes use temp-file + rename so cloud sync tools and concurrent readers
//! see complete files.

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::fs;
use uuid::Uuid;

use crate::sync::SyncBackend;
use crate::sync::conflict::{item_is_older, item_wins_over};
use crate::sync::types::{SyncCursor, SyncItem, SyncedVaultHeader};
use crate::{Error, Result};

const MANIFEST_NAME: &str = "manifest.json";
const HEADER_NAME: &str = "vault-header.json";
const ITEMS_DIR: &str = "items";
const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Manifest {
    format_version: u32,
    revision: u64,
}

impl Default for Manifest {
    fn default() -> Self {
        Self {
            format_version: FORMAT_VERSION,
            revision: 0,
        }
    }
}

pub struct FileBackend {
    root: PathBuf,
    /// One writer at a time, so a push either sees the revision it named or
    /// it is rejected. Readers take it too: a pull must not observe a half-written push.
    gate: tokio::sync::Mutex<()>,
}

impl FileBackend {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            gate: tokio::sync::Mutex::new(()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    async fn ensure_layout(&self) -> Result<()> {
        fs::create_dir_all(self.root.join(ITEMS_DIR)).await?;
        if !self.root.join(MANIFEST_NAME).exists() {
            self.write_manifest(&Manifest::default()).await?;
        }
        Ok(())
    }

    async fn read_manifest(&self) -> Result<Manifest> {
        let path = self.root.join(MANIFEST_NAME);
        if !path.exists() {
            return Ok(Manifest::default());
        }
        let bytes = fs::read(&path).await?;
        serde_json::from_slice(&bytes).map_err(|e| Error::Other(format!("sync manifest: {e}")))
    }

    async fn write_manifest(&self, manifest: &Manifest) -> Result<()> {
        atomic_write_json(&self.root.join(MANIFEST_NAME), manifest).await
    }

    fn item_path(&self, id: Uuid) -> PathBuf {
        self.root.join(ITEMS_DIR).join(format!("{id}.json"))
    }

    async fn read_all_items(&self) -> Result<Vec<SyncItem>> {
        let dir = self.root.join(ITEMS_DIR);
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        let mut entries = fs::read_dir(&dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let bytes = fs::read(&path).await?;
            match serde_json::from_slice::<SyncItem>(&bytes) {
                Ok(item) => out.push(item),
                Err(err) => {
                    tracing::warn!(
                        path = %path.display(),
                        error = %err,
                        "skipping unreadable sync item"
                    );
                }
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl SyncBackend for FileBackend {
    async fn pull(&self, since: &SyncCursor) -> Result<(Vec<SyncItem>, SyncCursor)> {
        let _gate = self.gate.lock().await;
        self.ensure_layout().await?;
        let manifest = self.read_manifest().await?;
        let since_rev = since.parse_revision();
        let items = if since_rev >= manifest.revision {
            Vec::new()
        } else {
            // FileBackend has no per-item revision index; clients that lag
            // receive the full opaque set and apply LWW locally.
            self.read_all_items().await?
        };
        Ok((items, SyncCursor::from_revision(manifest.revision)))
    }

    async fn push(&self, observed: Option<&SyncCursor>, items: &[SyncItem]) -> Result<SyncCursor> {
        let _gate = self.gate.lock().await;
        self.ensure_layout().await?;
        let manifest = self.read_manifest().await?;
        // A named revision that has already moved is a stale push. Write nothing.
        if let Some(observed) = observed
            && observed.parse_revision() != manifest.revision
        {
            return Err(Error::SyncConflict);
        }
        if items.is_empty() {
            return Ok(SyncCursor::from_revision(manifest.revision));
        }

        // Read first. A stale item rejects the whole push before any write,
        // when the caller named the revision it read.
        let mut writes: Vec<&SyncItem> = Vec::new();
        for incoming in items {
            let path = self.item_path(incoming.id);
            if !path.exists() {
                writes.push(incoming);
                continue;
            }
            let bytes = fs::read(&path).await?;
            let existing: SyncItem = serde_json::from_slice(&bytes)
                .map_err(|e| Error::Other(format!("sync item {}: {e}", incoming.id)))?;
            if item_is_older(incoming, &existing) {
                if observed.is_some() {
                    return Err(Error::SyncConflict);
                }
                // Old client: leave the newer row, keep going.
                continue;
            }
            if item_wins_over(incoming, &existing) {
                writes.push(incoming);
            }
        }

        let mut changed = false;
        for item in writes {
            atomic_write_json(&self.item_path(item.id), item).await?;
            changed = true;
        }

        let mut manifest = self.read_manifest().await?;
        if changed {
            manifest.revision = manifest.revision.saturating_add(1);
            self.write_manifest(&manifest).await?;
        }
        Ok(SyncCursor::from_revision(manifest.revision))
    }

    async fn get_header(&self) -> Result<Option<SyncedVaultHeader>> {
        let _gate = self.gate.lock().await;
        self.ensure_layout().await?;
        let path = self.root.join(HEADER_NAME);
        if !path.exists() {
            return Ok(None);
        }
        let bytes = fs::read(&path).await?;
        let header = serde_json::from_slice(&bytes)
            .map_err(|e| Error::Other(format!("sync vault header: {e}")))?;
        Ok(Some(header))
    }

    async fn put_header(&self, header: &SyncedVaultHeader) -> Result<()> {
        let _gate = self.gate.lock().await;
        self.ensure_layout().await?;
        atomic_write_json(&self.root.join(HEADER_NAME), header).await?;
        let mut manifest = self.read_manifest().await?;
        manifest.revision = manifest.revision.saturating_add(1);
        self.write_manifest(&manifest).await
    }
}

async fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let bytes = serde_json::to_vec_pretty(value)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &bytes).await?;
    fs::rename(&tmp, path).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use tempfile::tempdir;
    use uuid::Uuid;

    use super::*;
    use crate::Error;

    fn sample_item(version: u64, at: chrono::DateTime<Utc>, ciphertext: &str) -> SyncItem {
        SyncItem {
            id: Uuid::nil(),
            kind: "host".into(),
            version,
            updated_at: at,
            deleted: false,
            nonce: "AQID".into(),
            ciphertext: ciphertext.into(),
            hlc: None,
            previous: None,
        }
    }

    #[tokio::test]
    async fn push_pull_roundtrip() {
        let dir = tempdir().unwrap();
        let backend = FileBackend::new(dir.path());
        let cursor = backend
            .push(
                Some(&SyncCursor::from_revision(0)),
                &[sample_item(1, Utc::now(), "BAUG")],
            )
            .await
            .unwrap();
        assert_eq!(cursor.parse_revision(), 1);
        let (items, next) = backend.pull(&SyncCursor::default()).await.unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(next.parse_revision(), 1);
        let (empty, _) = backend.pull(&next).await.unwrap();
        assert!(empty.is_empty());
    }

    #[tokio::test]
    async fn a_stale_push_does_not_replace_a_newer_item() {
        let dir = tempdir().unwrap();
        let backend = FileBackend::new(dir.path());
        let now = Utc::now();
        let cursor = backend
            .push(
                Some(&SyncCursor::from_revision(0)),
                &[sample_item(2, now, "newer")],
            )
            .await
            .unwrap();

        // Higher counter, older timestamp: the offline device.
        let stale = sample_item(9, now - chrono::Duration::hours(5), "stale");
        let err = backend.push(Some(&cursor), &[stale]).await.unwrap_err();
        assert!(matches!(err, Error::SyncConflict));

        // The revision it read is already gone. Also a reject, and still no write.
        let err = backend
            .push(
                Some(&SyncCursor::from_revision(0)),
                &[sample_item(1, now, "other")],
            )
            .await
            .unwrap_err();
        assert!(matches!(err, Error::SyncConflict));

        let (items, after) = backend.pull(&SyncCursor::default()).await.unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].ciphertext, "newer");
        assert_eq!(after, cursor);
    }

    #[tokio::test]
    async fn an_old_client_cannot_replace_a_newer_item() {
        let dir = tempdir().unwrap();
        let backend = FileBackend::new(dir.path());
        let now = Utc::now();
        backend
            .push(
                Some(&SyncCursor::from_revision(0)),
                &[sample_item(2, now, "newer")],
            )
            .await
            .unwrap();
        // No base cursor: the push is accepted, and the newer row stays.
        let cursor = backend
            .push(
                None,
                &[sample_item(9, now - chrono::Duration::hours(5), "stale")],
            )
            .await
            .unwrap();
        let (items, _) = backend.pull(&SyncCursor::default()).await.unwrap();
        assert_eq!(items[0].ciphertext, "newer");
        assert_eq!(cursor.parse_revision(), 1);
    }

    #[tokio::test]
    async fn a_later_edit_replaces_a_higher_version() {
        let dir = tempdir().unwrap();
        let backend = FileBackend::new(dir.path());
        let now = Utc::now();
        let cursor = backend
            .push(
                Some(&SyncCursor::from_revision(0)),
                &[sample_item(9, now - chrono::Duration::hours(5), "old")],
            )
            .await
            .unwrap();
        let next = backend
            .push(Some(&cursor), &[sample_item(2, now, "later")])
            .await
            .unwrap();
        assert!(next.parse_revision() > cursor.parse_revision());
        let (items, _) = backend.pull(&SyncCursor::default()).await.unwrap();
        assert_eq!(items[0].ciphertext, "later");
        assert_eq!(items[0].version, 2);
    }
}
