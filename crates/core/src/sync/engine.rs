//! Orchestrates pull, keep the later edit, then push that revision.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use chrono::Utc;

use crate::sync::SyncBackend;
use crate::sync::conflict::wins_over;
use crate::sync::encode::{item_row_from_sync, sync_item_from_row};
use crate::sync::merge::{Keep, choose_plaintext};
use crate::sync::types::{RekeyFrom, SyncCursor, SyncedVaultHeader};
use crate::vault::Vault;
use crate::vault::crypto::{self, VaultKey};
use crate::vault::store::{ItemKind, ItemRow, VaultHeader};
use crate::{Error, Result};

const REKEY_AAD: &[u8] = b"tethra-rekey-attestation-v1";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncStatus {
    pub configured: bool,
    pub backend_kind: String,
    pub last_cursor: Option<String>,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    pub last_pulled: u32,
    pub last_pushed: u32,
    pub last_applied: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncReport {
    pub pulled: u32,
    pub applied: u32,
    pub pushed: u32,
    pub cursor: String,
}

pub(crate) const MISMATCH_MESSAGE: &str = "this device's vault was created separately from the synced vault; \
reset this device's vault and join the sync server before unlocking";

/// Two headers describe the same vault when the wrapped key and its KDF inputs
/// match; anything else derives a different vault key. `rekey_from` is ignored.
fn same_vault(a: &SyncedVaultHeader, b: &SyncedVaultHeader) -> bool {
    a.salt == b.salt && a.argon2 == b.argon2 && a.wrapped_vault_key == b.wrapped_vault_key
}

fn header_matches_previous(header: &SyncedVaultHeader, rekey: &RekeyFrom) -> bool {
    header.salt == rekey.previous_salt
        && header.argon2 == rekey.previous_argon2
        && header.wrapped_vault_key == rekey.previous_wrapped_vault_key
}

fn attestation_plaintext(header: &SyncedVaultHeader) -> Vec<u8> {
    let mut out =
        Vec::with_capacity(header.salt.len() + header.wrapped_vault_key.ciphertext.len() + 16);
    out.extend_from_slice(&header.salt);
    out.extend_from_slice(&header.wrapped_vault_key.nonce);
    out.extend_from_slice(&header.wrapped_vault_key.ciphertext);
    out
}

fn build_rekey_from(
    previous: &SyncedVaultHeader,
    next: &SyncedVaultHeader,
    vault_key: &VaultKey,
) -> Result<RekeyFrom> {
    let attestation =
        crypto::seal_with_vault_key(vault_key, REKEY_AAD, &attestation_plaintext(next))?;
    Ok(RekeyFrom {
        previous_salt: previous.salt.clone(),
        previous_argon2: previous.argon2,
        previous_wrapped_vault_key: previous.wrapped_vault_key.clone(),
        attestation,
    })
}

fn verify_rekey_attestation(
    vault_key: &VaultKey,
    previous: &SyncedVaultHeader,
    next: &SyncedVaultHeader,
) -> Result<bool> {
    let Some(rekey) = &next.rekey_from else {
        return Ok(false);
    };
    if !header_matches_previous(previous, rekey) {
        return Ok(false);
    }
    let opened = crypto::open_with_vault_key(vault_key, REKEY_AAD, &rekey.attestation)?;
    Ok(opened == attestation_plaintext(next))
}

/// Coordinates vault rows with a [`SyncBackend`].
pub struct SyncEngine {
    vault: Arc<Vault>,
    backend: Arc<dyn SyncBackend>,
    cursor: tokio::sync::Mutex<SyncCursor>,
    status: tokio::sync::Mutex<SyncStatus>,
    /// One sync at a time. The interval poll and a live nudge can otherwise overlap.
    run: tokio::sync::Mutex<()>,
    /// This device takes part in sync. Off means no pull and no push.
    participating: AtomicBool,
}

impl SyncEngine {
    pub fn new(
        vault: Arc<Vault>,
        backend: Arc<dyn SyncBackend>,
        backend_kind: impl Into<String>,
    ) -> Self {
        let backend_kind = backend_kind.into();
        Self {
            vault,
            backend,
            cursor: tokio::sync::Mutex::new(SyncCursor::default()),
            run: tokio::sync::Mutex::new(()),
            participating: AtomicBool::new(true),
            status: tokio::sync::Mutex::new(SyncStatus {
                configured: true,
                backend_kind,
                ..SyncStatus::default()
            }),
        }
    }

    pub async fn status(&self) -> SyncStatus {
        self.status.lock().await.clone()
    }

    /// When false, [`sync_now`](Self::sync_now) does not pull or push.
    /// The vault on this device stays as it is.
    pub fn set_participating(&self, on: bool) {
        self.participating.store(on, Ordering::SeqCst);
    }

    pub fn participating(&self) -> bool {
        self.participating.load(Ordering::SeqCst)
    }

    /// Publish the local password-wrapped vault header so another device can
    /// unlock with the same master password.
    ///
    /// Refuses to overwrite a different vault's header unless this device is
    /// publishing a coordinated re-key of the remote header.
    pub async fn publish_header(&self) -> Result<()> {
        let local = self.vault.export_sync_header().await?;
        match self.backend.get_header().await? {
            Some(remote) if same_vault(&remote, &local) => Ok(()),
            Some(remote) => {
                if let Some(rekey) = &local.rekey_from
                    && header_matches_previous(&remote, rekey)
                {
                    // Intentional re-key: overwrite remote with attested header.
                    return self.backend.put_header(&local).await;
                }
                Err(Error::Sync(MISMATCH_MESSAGE.into()))
            }
            None => self.backend.put_header(&local).await,
        }
    }

    /// After a master-password change, publish the new wrap with a re-key
    /// attestation so peers can adopt it on next sync.
    pub async fn publish_password_rekey(&self, previous: &SyncedVaultHeader) -> Result<()> {
        let vault_key = self.vault.require_key().await?;
        let mut next = self.vault.export_sync_header().await?;
        next.rekey_from = Some(build_rekey_from(previous, &next, &vault_key)?);
        self.backend.put_header(&next).await
    }

    /// True when the backend holds a header for a different vault than this
    /// device's, which means the master password cannot decrypt synced rows.
    pub async fn header_matches_backend(&self) -> Result<bool> {
        let Some(remote) = self.backend.get_header().await? else {
            return Ok(true);
        };
        let local = self.vault.export_sync_header().await?;
        if same_vault(&remote, &local) {
            return Ok(true);
        }
        // A pending re-key of our header is not a "separately created" vault.
        if self.vault.is_unlocked().await?
            && let Ok(key) = self.vault.require_key().await
            && verify_rekey_attestation(&key, &local, &remote)?
        {
            return Ok(true);
        }
        Ok(false)
    }

    /// If the local vault does not exist but the backend has a header, import
    /// it so unlock can proceed with the shared master password.
    pub async fn bootstrap_from_backend_if_needed(&self) -> Result<bool> {
        let exists = self.vault.status().await?.exists;
        if exists {
            return Ok(false);
        }
        let Some(header) = self.backend.get_header().await? else {
            return Ok(false);
        };
        self.vault.import_sync_header(&header).await?;
        Ok(true)
    }

    /// Pull remote changes, keep the later edit, push local non-`local_only` rows.
    ///
    /// A rejected push is pulled and merged again. The stored rows are unchanged
    /// until a push names the revision it just read.
    pub async fn sync_now(&self) -> Result<SyncReport> {
        let _run = self.run.lock().await;
        if !self.vault.is_unlocked().await? {
            return Err(Error::VaultLocked);
        }
        if !self.participating() {
            let cursor = self.cursor.lock().await.0.clone();
            return Ok(SyncReport {
                pulled: 0,
                applied: 0,
                pushed: 0,
                cursor,
            });
        }

        let result = self.sync_now_inner().await;
        match &result {
            Ok(report) => {
                let mut status = self.status.lock().await;
                status.last_cursor = Some(report.cursor.clone());
                status.last_synced_at = Some(Utc::now().to_rfc3339());
                status.last_error = None;
                status.last_pulled = report.pulled;
                status.last_pushed = report.pushed;
                status.last_applied = report.applied;
            }
            Err(err) => {
                let mut status = self.status.lock().await;
                status.last_error = Some(err.to_string());
            }
        }
        result
    }

    async fn sync_now_inner(&self) -> Result<SyncReport> {
        // Adopt a peer's coordinated re-key before publishing our own header.
        self.adopt_remote_rekey_if_needed().await?;

        // Seeds the shared header on a fresh backend, and refuses to run at all
        // when this device's vault key differs from the one already published.
        self.publish_header().await?;
        // Identities saved when secrets stayed on one device start syncing.
        crate::vault::promote_secrets_for_sync(&self.vault).await?;

        // A stale push is rejected with nothing written. Read the whole vault
        // again and retry. Four attempts covers a peer pushing between them.
        const ATTEMPTS: u32 = 4;
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            match self.reconcile_once().await {
                Err(Error::SyncConflict) if attempt < ATTEMPTS => {
                    *self.cursor.lock().await = SyncCursor::default();
                }
                other => return other,
            }
        }
    }

    async fn reconcile_once(&self) -> Result<SyncReport> {
        let since = self.cursor.lock().await.clone();
        let (remote_items, remote_cursor) = self.backend.pull(&since).await?;
        let pulled = remote_items.len() as u32;

        let mut applied = 0u32;
        for item in &remote_items {
            if self.fold_remote(item).await? {
                applied += 1;
            }
        }

        let local_rows = self.vault.list_sync_eligible_items().await?;
        let outgoing: Vec<_> = local_rows.iter().map(sync_item_from_row).collect();
        let pushed = outgoing.len() as u32;
        // Name the revision this push was read from. A peer that wrote in
        // between is a conflict: nothing of this push is stored.
        let push_cursor = self.backend.push(Some(&remote_cursor), &outgoing).await?;
        // The rows we just agreed are the parent of the next field merge.
        self.remember_base().await?;

        // Advance to the max of pull/push cursors.
        let next = if push_cursor.parse_revision() > remote_cursor.parse_revision() {
            push_cursor
        } else {
            remote_cursor
        };
        *self.cursor.lock().await = next.clone();

        Ok(SyncReport {
            pulled,
            applied,
            pushed,
            cursor: next.0,
        })
    }

    /// Apply one remote row. True when the local row changed.
    async fn fold_remote(&self, item: &crate::sync::SyncItem) -> Result<bool> {
        if let Some(clock) = &item.hlc {
            self.vault.observe_clock(clock);
        }
        let local = self.vault.with_db(|db| db.get_item(item.id)).await?;
        let Some(local) = local else {
            let row = item_row_from_sync(item)?;
            self.vault.with_db_mut(|db| db.upsert_item(&row)).await?;
            return Ok(true);
        };
        if local.local_only {
            return Ok(false);
        }

        let mut remote = item_row_from_sync(item)?;
        remote.base = local.base.clone();
        if local.deleted || remote.deleted {
            if !wins_over(item, &local) {
                return Ok(false);
            }
            if !local.deleted {
                remote.previous = Some(crate::vault::store::VersionedBlob {
                    version: local.version,
                    blob: local.blob.clone(),
                });
            }
            self.vault.with_db_mut(|db| db.upsert_item(&remote)).await?;
            return Ok(true);
        }

        let key = self.vault.require_key().await?;
        let local_plain =
            match crate::vault::crypto::decrypt_item(&key, local.id, local.version, &local.blob) {
                Ok(plain) => plain,
                Err(_) => {
                    if wins_over(item, &local) {
                        self.vault.with_db_mut(|db| db.upsert_item(&remote)).await?;
                        return Ok(true);
                    }
                    return Ok(false);
                }
            };
        let remote_plain =
            match crate::vault::crypto::decrypt_item(&key, remote.id, remote.version, &remote.blob)
            {
                Ok(plain) => plain,
                Err(_) => return Ok(false),
            };
        let base_plain = match &local.base {
            Some(base) => {
                crate::vault::crypto::decrypt_item(&key, local.id, base.version, &base.blob).ok()
            }
            None => None,
        };
        let remote_later = wins_over(item, &local);
        let choice = choose_plaintext(
            base_plain.as_deref(),
            &local_plain,
            &remote_plain,
            remote_later,
        );
        match choice {
            Keep::Local => {
                let remote_was_an_edit = match &base_plain {
                    Some(base) => remote_plain.as_slice() != base.as_slice(),
                    None => remote_plain != local_plain,
                };
                if !remote_was_an_edit {
                    return Ok(false);
                }
                if remote_later {
                    // The server already has the later clock. Re-stamp our plaintext
                    // so the push is not rejected as stale, and keep theirs once.
                    self.store_merged(&key, &local, &local_plain, &remote)
                        .await?;
                    return Ok(true);
                }
                let mut row = local;
                row.previous = Some(crate::vault::store::VersionedBlob {
                    version: remote.version,
                    blob: remote.blob,
                });
                self.vault.with_db_mut(|db| db.upsert_item(&row)).await?;
                Ok(true)
            }
            Keep::Remote => {
                let local_was_an_edit = match &base_plain {
                    Some(base) => local_plain.as_slice() != base.as_slice(),
                    None => local_plain != remote_plain,
                };
                if local_was_an_edit {
                    remote.previous = Some(crate::vault::store::VersionedBlob {
                        version: local.version,
                        blob: local.blob.clone(),
                    });
                }
                self.vault.with_db_mut(|db| db.upsert_item(&remote)).await?;
                Ok(true)
            }
            Keep::Merged(plain) => {
                let earlier = if remote_later { &local } else { &remote };
                self.store_merged(&key, &local, &plain, earlier).await?;
                Ok(true)
            }
        }
    }

    async fn store_merged(
        &self,
        key: &crate::vault::crypto::VaultKey,
        local: &crate::vault::ItemRow,
        plain: &[u8],
        earlier: &crate::vault::ItemRow,
    ) -> Result<()> {
        let version = local.version.max(earlier.version).saturating_add(1);
        let clock = self.vault.tick_clock();
        let blob = crate::vault::crypto::encrypt_item(key, local.id, version, plain)?;
        let row = crate::vault::ItemRow {
            id: local.id,
            kind: local.kind,
            version,
            updated_at: clock.to_datetime(),
            deleted: false,
            local_only: false,
            blob,
            hlc: Some(clock),
            previous: Some(crate::vault::store::VersionedBlob {
                version: earlier.version,
                blob: earlier.blob.clone(),
            }),
            base: local.base.clone(),
        };
        self.vault.with_db_mut(|db| db.upsert_item(&row)).await
    }

    async fn remember_base(&self) -> Result<()> {
        let rows = self.vault.list_sync_eligible_items().await?;
        self.vault
            .with_db_mut(|db| {
                for mut row in rows {
                    row.base = Some(crate::vault::store::VersionedBlob {
                        version: row.version,
                        blob: row.blob.clone(),
                    });
                    db.upsert_item(&row)?;
                }
                Ok(())
            })
            .await
    }

    async fn adopt_remote_rekey_if_needed(&self) -> Result<()> {
        let Some(remote) = self.backend.get_header().await? else {
            return Ok(());
        };
        let local = self.vault.export_sync_header().await?;
        if same_vault(&remote, &local) {
            return Ok(());
        }
        let vault_key = self.vault.require_key().await?;
        if !verify_rekey_attestation(&vault_key, &local, &remote)? {
            return Ok(());
        }
        self.vault.adopt_sync_header(&remote).await
    }
}

impl Vault {
    /// Export the password-wrapped header for sync (no recovery wrap).
    pub async fn export_sync_header(&self) -> Result<SyncedVaultHeader> {
        let header = self.with_db(|db| db.read_header()).await?;
        Ok(SyncedVaultHeader {
            salt: header.salt,
            argon2: header.argon2,
            wrapped_vault_key: header.wrapped_vault_key,
            created_at: header.created_at,
            rekey_from: None,
        })
    }

    /// Import a synced header into an empty local vault database.
    pub async fn import_sync_header(&self, header: &SyncedVaultHeader) -> Result<()> {
        let exists = self.with_db(|db| db.has_header()).await?;
        if exists {
            return Err(Error::VaultAlreadyExists);
        }
        let local = VaultHeader {
            salt: header.salt.clone(),
            argon2: header.argon2,
            wrapped_vault_key: header.wrapped_vault_key.clone(),
            recovery_wrapped_vault_key: None,
            created_at: header.created_at,
        };
        self.with_db_mut(|db| db.write_header(&local)).await
    }

    /// Replace the local password wrap after verifying a coordinated re-key.
    /// Keeps any recovery wrap intact (still wraps the same vault key).
    pub async fn adopt_sync_header(&self, header: &SyncedVaultHeader) -> Result<()> {
        let mut local = self.with_db(|db| db.read_header()).await?;
        local.salt = header.salt.clone();
        local.argon2 = header.argon2;
        local.wrapped_vault_key = header.wrapped_vault_key.clone();
        local.created_at = header.created_at;
        self.with_db_mut(|db| db.write_header(&local)).await
    }

    /// All non-`local_only` rows, including tombstones.
    pub async fn list_sync_eligible_items(&self) -> Result<Vec<ItemRow>> {
        self.require_key().await?;
        self.with_db(|db| {
            let mut rows = Vec::new();
            for kind in [
                ItemKind::Host,
                ItemKind::Identity,
                ItemKind::Project,
                ItemKind::RunningSession,
                ItemKind::ApiKey,
            ] {
                for row in db.list_items(kind, true)? {
                    if !row.local_only {
                        rows.push(row);
                    }
                }
            }
            Ok(rows)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use platform_desktop::{FixedAppPaths, MemorySecretStore};
    use tempfile::tempdir;

    use super::*;
    use crate::model::{AuthMaterial, SecretString};
    use crate::ssh::AuthProvider;
    use crate::sync::{FileBackend, SyncCursor, SyncItem, SyncedVaultHeader};
    use crate::vault::{CreateHostRequest, VaultRepository};
    use crate::{Error, Result};

    async fn vault_at(path: &std::path::Path) -> Arc<Vault> {
        let paths = Arc::new(FixedAppPaths {
            data: path.join("data"),
            cache: path.join("cache"),
        });
        let secrets = Arc::new(MemorySecretStore::default());
        Arc::new(Vault::open_with_idle(paths, secrets, Duration::from_secs(3600)).unwrap())
    }

    fn host_request(label: &str) -> CreateHostRequest {
        host_at(label, "192.0.2.10")
    }

    fn host_at(label: &str, hostname: &str) -> CreateHostRequest {
        CreateHostRequest {
            use_default_keys: false,
            label: label.into(),
            hostname: hostname.into(),
            port: 22,
            username: "anthony".into(),
            password: None,
            identity_id: None,
            sync_secret: false,
            color: None,
            shell_integration: Default::default(),
            tunnels: Vec::new(),
            forward_agent: false,
        }
    }

    #[tokio::test]
    async fn two_devices_share_hosts_not_passwords_by_default() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let created = repo_a
            .create_host(CreateHostRequest {
                use_default_keys: false,
                label: "lab".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "anthony".into(),
                password: Some(SecretString::new("s3cret")),
                identity_id: None,
                sync_secret: false,
                color: Some("#4C8DF6".into()),
                shell_integration: Default::default(),
                tunnels: Vec::new(),
                forward_agent: false,
            })
            .await
            .unwrap();

        let backend_a = Arc::new(FileBackend::new(&sync_dir));
        let engine_a = SyncEngine::new(Arc::clone(&device_a), backend_a, "file");
        let report = engine_a.sync_now().await.unwrap();
        assert_eq!(report.pushed, 2); // host and the password, promoted onto sync

        let device_b = vault_at(&root.path().join("b")).await;
        let backend_b = Arc::new(FileBackend::new(&sync_dir));
        let engine_b = SyncEngine::new(Arc::clone(&device_b), backend_b, "file");
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        let report_b = engine_b.sync_now().await.unwrap();
        assert!(report_b.applied >= 1);

        let repo_b = VaultRepository::new(device_b);
        let hosts = repo_b.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, created.id);
        assert_eq!(hosts[0].label, "lab");
        assert!(hosts[0].has_password);
        assert!(hosts[0].sync_secret);

        let host = repo_b.get_host(created.id).await.unwrap();
        match repo_b.credentials_for(&host).await.unwrap() {
            AuthMaterial::Password { ref password } => {
                assert_eq!(password.expose(), "s3cret");
            }
            _ => panic!("expected password"),
        }

        // A later edit on B replaces it and syncs back.
        let updated = repo_b
            .update_host(
                created.id,
                CreateHostRequest {
                    use_default_keys: false,
                    label: "lab".into(),
                    hostname: "10.0.0.1".into(),
                    port: 22,
                    username: "anthony".into(),
                    password: Some(SecretString::new("s3cret-on-b")),
                    identity_id: None,
                    sync_secret: true,
                    color: Some("#4C8DF6".into()),
                    shell_integration: Default::default(),
                    tunnels: Vec::new(),
                    forward_agent: false,
                },
            )
            .await
            .unwrap();
        assert!(updated.has_password);
        assert!(updated.sync_secret);
        let host = repo_b.get_host(created.id).await.unwrap();
        match repo_b.credentials_for(&host).await.unwrap() {
            AuthMaterial::Password { ref password } => {
                assert_eq!(password.expose(), "s3cret-on-b");
            }
            _ => panic!("expected password"),
        }
    }

    #[tokio::test]
    async fn sync_secret_password_reaches_second_device() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let created = repo_a
            .create_host(CreateHostRequest {
                use_default_keys: false,
                label: "lab".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "anthony".into(),
                password: Some(SecretString::new("s3cret")),
                identity_id: None,
                sync_secret: true,
                color: None,
                shell_integration: Default::default(),
                tunnels: Vec::new(),
                forward_agent: false,
            })
            .await
            .unwrap();
        assert!(created.sync_secret);

        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        let report = engine_a.sync_now().await.unwrap();
        assert_eq!(report.pushed, 2); // host + identity

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        let repo_b = VaultRepository::new(device_b);
        let hosts = repo_b.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert!(hosts[0].has_password);
        assert!(hosts[0].sync_secret);
        let host = repo_b.get_host(created.id).await.unwrap();
        match repo_b.credentials_for(&host).await.unwrap() {
            AuthMaterial::Password { ref password } => {
                assert_eq!(password.expose(), "s3cret");
            }
            _ => panic!("expected password"),
        }
    }

    #[tokio::test]
    async fn sync_secret_ssh_key_reaches_second_device() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let key_path = root.path().join("id_ed25519");
        let status = std::process::Command::new("ssh-keygen")
            .args(["-t", "ed25519", "-f"])
            .arg(&key_path)
            .args(["-N", "", "-q"])
            .status();
        let Ok(status) = status else {
            eprintln!("skipped: ssh-keygen is not installed");
            return;
        };
        assert!(status.success(), "ssh-keygen");
        let key_bytes = std::fs::read(&key_path).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let identity = repo_a
            .import_ssh_key_identity("cloud".into(), &key_bytes, None, false, true)
            .await
            .unwrap();
        assert!(identity.sync_secret);
        let created = repo_a
            .create_host(CreateHostRequest {
                use_default_keys: false,
                label: "tethra-vm".into(),
                hostname: "10.0.0.9".into(),
                port: 22,
                username: "anthony".into(),
                password: None,
                identity_id: Some(identity.id),
                sync_secret: false,
                color: None,
                shell_integration: Default::default(),
                tunnels: Vec::new(),
                forward_agent: false,
            })
            .await
            .unwrap();
        assert_eq!(created.auth_kind, "sshKey");
        assert!(created.sync_secret);

        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        let report = engine_a.sync_now().await.unwrap();
        assert_eq!(report.pushed, 2); // host + key identity

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        let repo_b = VaultRepository::new(device_b);
        let hosts = repo_b.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].auth_kind, "sshKey");
        assert!(hosts[0].sync_secret);
        let host = repo_b.get_host(created.id).await.unwrap();
        match repo_b.credentials_for(&host).await.unwrap() {
            AuthMaterial::PrivateKey { ref key, .. } => {
                assert!(!key.expose().is_empty());
            }
            _ => panic!("expected private key on device B"),
        }
    }

    #[tokio::test]
    async fn separately_created_vault_refuses_to_clobber_header() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();
        let published = device_a.export_sync_header().await.unwrap();

        // Device B created its own vault instead of joining, so its vault key
        // differs even though the master password is identical.
        let device_b = vault_at(&root.path().join("b")).await;
        device_b
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );

        assert!(!engine_b.header_matches_backend().await.unwrap());
        let err = engine_b.sync_now().await.unwrap_err();
        assert!(
            matches!(&err, Error::Sync(msg) if msg.contains("created separately")),
            "unexpected error: {err:?}"
        );

        // Device A's header must survive device B's attempt.
        let backend = FileBackend::new(&sync_dir);
        let remote = backend.get_header().await.unwrap().unwrap();
        assert!(same_vault(&remote, &published));
    }

    #[tokio::test]
    async fn coordinated_rekey_lets_peer_adopt_new_password() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("old-password"), false)
            .await
            .unwrap();
        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("old-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        let previous = device_a.export_sync_header().await.unwrap();
        device_a
            .change_password(
                &SecretString::new("old-password"),
                &SecretString::new("new-password"),
            )
            .await
            .unwrap();
        engine_a.publish_password_rekey(&previous).await.unwrap();

        // Peer still unlocked under the old wrap adopts the re-key on sync.
        engine_b.sync_now().await.unwrap();
        device_b.lock().await.unwrap();
        device_b
            .unlock(&SecretString::new("new-password"))
            .await
            .unwrap();
        assert!(
            device_b
                .unlock(&SecretString::new("old-password"))
                .await
                .is_err()
        );
    }

    /// A laptop that sat offline can hold a higher `version` than the edit
    /// made yesterday on another machine. That counter is not a clock: the
    /// later edit has to survive the stale push.
    #[tokio::test]
    async fn stale_device_does_not_overwrite_a_newer_edit() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let created = repo_a.create_host(host_request("original")).await.unwrap();
        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        // Device B edited this host many times while it was offline, then sat
        // for a month. The counter is ahead. The timestamp is not.
        let (mut record, row) =
            crate::vault::get_encrypted_json::<crate::vault::HostRecord>(&device_b, created.id)
                .await
                .unwrap();
        record.label = "stale-from-b".into();
        crate::vault::put_encrypted_json(
            &device_b,
            created.id,
            crate::vault::ItemKind::Host,
            row.version + 30,
            false,
            false,
            &record,
        )
        .await
        .unwrap();
        device_b
            .with_db_mut(|db| {
                let mut stored = db.get_item(created.id)?.expect("host row");
                stored.updated_at -= chrono::Duration::days(30);
                db.upsert_item(&stored)?;
                Ok(())
            })
            .await
            .unwrap();

        repo_a
            .update_host(created.id, host_request("kept"))
            .await
            .unwrap();
        engine_a.sync_now().await.unwrap();

        engine_b.sync_now().await.unwrap();
        engine_a.sync_now().await.unwrap();

        let label_a = repo_a.list_hosts().await.unwrap()[0].label.clone();
        let repo_b = VaultRepository::new(device_b);
        let label_b = repo_b.list_hosts().await.unwrap()[0].label.clone();
        assert_eq!(label_a, "kept", "device A lost the newer label");
        assert_eq!(label_b, "kept", "device B kept its stale label");
    }

    /// A key saved while secrets stayed on one device is promoted and arrives
    /// on the other device with the next sync.
    #[tokio::test]
    async fn a_local_key_reaches_the_other_device() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();
        let key_path = root.path().join("id_ed25519");
        let status = std::process::Command::new("ssh-keygen")
            .args(["-t", "ed25519", "-f"])
            .arg(&key_path)
            .args(["-N", "", "-q"])
            .status();
        let Ok(status) = status else {
            eprintln!("skipped: ssh-keygen is not installed");
            return;
        };
        assert!(status.success(), "ssh-keygen");
        let key_bytes = std::fs::read(&key_path).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let identity = repo_a
            .import_ssh_key_identity("cloud".into(), &key_bytes, None, false, false)
            .await
            .unwrap();
        assert!(!identity.sync_secret);
        let created = repo_a
            .create_host(CreateHostRequest {
                use_default_keys: false,
                label: "lab".into(),
                hostname: "192.0.2.20".into(),
                port: 22,
                username: "anthony".into(),
                password: None,
                identity_id: Some(identity.id),
                sync_secret: false,
                color: None,
                shell_integration: Default::default(),
                tunnels: Vec::new(),
                forward_agent: false,
            })
            .await
            .unwrap();

        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();
        let promoted = repo_a.list_identities().await.unwrap();
        assert!(
            promoted
                .iter()
                .any(|item| item.id == identity.id && item.sync_secret)
        );

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        let repo_b = VaultRepository::new(device_b);
        let host = repo_b.get_host(created.id).await.unwrap();
        match repo_b.credentials_for(&host).await.unwrap() {
            AuthMaterial::PrivateKey { ref key, .. } => {
                assert!(!key.expose().is_empty());
            }
            _ => panic!("expected the private key on device B"),
        }
    }

    #[tokio::test]
    async fn sync_off_on_this_device_does_not_push() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();
        let device = vault_at(&root.path().join("a")).await;
        device
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo = VaultRepository::new(Arc::clone(&device));
        repo.create_host(host_request("stays")).await.unwrap();
        let engine = SyncEngine::new(
            Arc::clone(&device),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine.set_participating(false);
        let report = engine.sync_now().await.unwrap();
        assert_eq!(report.pushed, 0);
        assert_eq!(report.pulled, 0);
        let (items, _) = FileBackend::new(&sync_dir)
            .pull(&SyncCursor::default())
            .await
            .unwrap();
        assert!(
            items.is_empty(),
            "a paused device must not publish its vault"
        );
    }

    #[tokio::test]
    async fn two_devices_keep_both_field_edits() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let created = repo_a.create_host(host_request("one")).await.unwrap();
        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        repo_a
            .update_host(created.id, host_request("from-a"))
            .await
            .unwrap();
        engine_a.sync_now().await.unwrap();
        let repo_b = VaultRepository::new(Arc::clone(&device_b));
        repo_b
            .update_host(created.id, host_at("one", "192.0.2.11"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();
        engine_a.sync_now().await.unwrap();

        let host_a = repo_a.list_hosts().await.unwrap().remove(0);
        let host_b = repo_b.list_hosts().await.unwrap().remove(0);
        assert_eq!(host_a.label, "from-a");
        assert_eq!(host_a.hostname, "192.0.2.11");
        assert_eq!(host_b.label, "from-a");
        assert_eq!(host_b.hostname, "192.0.2.11");
    }

    #[tokio::test]
    async fn a_delete_is_not_resurrected_by_an_old_copy() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();

        let device_a = vault_at(&root.path().join("a")).await;
        device_a
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo_a = VaultRepository::new(Arc::clone(&device_a));
        let created = repo_a.create_host(host_request("gone")).await.unwrap();
        let engine_a = SyncEngine::new(
            Arc::clone(&device_a),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        engine_a.sync_now().await.unwrap();

        let device_b = vault_at(&root.path().join("b")).await;
        let engine_b = SyncEngine::new(
            Arc::clone(&device_b),
            Arc::new(FileBackend::new(&sync_dir)),
            "file",
        );
        assert!(engine_b.bootstrap_from_backend_if_needed().await.unwrap());
        device_b
            .unlock(&SecretString::new("shared-password"))
            .await
            .unwrap();
        engine_b.sync_now().await.unwrap();

        repo_a.delete_host(created.id).await.unwrap();
        engine_a.sync_now().await.unwrap();
        engine_b.sync_now().await.unwrap();
        engine_a.sync_now().await.unwrap();

        assert!(repo_a.list_hosts().await.unwrap().is_empty());
        let repo_b = VaultRepository::new(device_b);
        assert!(repo_b.list_hosts().await.unwrap().is_empty());
    }

    /// The first push is rejected, as a peer that wrote in between would be.
    /// The engine pulls again and the host still lands.
    #[tokio::test]
    async fn sync_retries_after_a_rejected_push() {
        let root = tempdir().unwrap();
        let sync_dir = root.path().join("sync");
        std::fs::create_dir_all(&sync_dir).unwrap();
        let device = vault_at(&root.path().join("a")).await;
        device
            .create(&SecretString::new("shared-password"), false)
            .await
            .unwrap();
        let repo = VaultRepository::new(Arc::clone(&device));
        repo.create_host(host_request("kept")).await.unwrap();

        let backend = Arc::new(RejectFirstPush {
            inner: FileBackend::new(&sync_dir),
            reject: std::sync::atomic::AtomicBool::new(true),
            pushes: std::sync::atomic::AtomicU32::new(0),
        });
        let engine = SyncEngine::new(Arc::clone(&device), Arc::clone(&backend) as _, "file");
        engine.sync_now().await.unwrap();
        assert_eq!(backend.pushes.load(std::sync::atomic::Ordering::SeqCst), 2);

        let (items, _) = FileBackend::new(&sync_dir)
            .pull(&SyncCursor::default())
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        let again = engine.sync_now().await.unwrap();
        assert_eq!(again.pushed, 1);
        assert_eq!(backend.pushes.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    struct RejectFirstPush {
        inner: FileBackend,
        reject: std::sync::atomic::AtomicBool,
        pushes: std::sync::atomic::AtomicU32,
    }

    #[async_trait::async_trait]
    impl crate::sync::SyncBackend for RejectFirstPush {
        async fn pull(&self, since: &SyncCursor) -> Result<(Vec<SyncItem>, SyncCursor)> {
            self.inner.pull(since).await
        }

        async fn push(
            &self,
            observed: Option<&SyncCursor>,
            items: &[SyncItem],
        ) -> Result<SyncCursor> {
            self.pushes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.reject.swap(false, std::sync::atomic::Ordering::SeqCst) {
                return Err(Error::SyncConflict);
            }
            self.inner.push(observed, items).await
        }

        async fn get_header(&self) -> Result<Option<SyncedVaultHeader>> {
            self.inner.get_header().await
        }

        async fn put_header(&self, header: &SyncedVaultHeader) -> Result<()> {
            self.inner.put_header(header).await
        }
    }
}
