//! Encrypted vault: create / unlock / lock / recover / change password.
//!
//! Key material never leaves this module except through deliberate decrypt APIs
//! while the vault is unlocked.

pub(crate) mod crypto;
mod kdf;
pub(crate) mod records;
mod repository;
pub(crate) mod store;

use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use platform::{AppPaths, SecretStore};
use tokio::sync::{Mutex, Notify};
// The idle timer reads tokio's clock: the same monotonic clock as
// `std::time::Instant`, except in a test that pauses time and moves it by hand.
use tokio::time::Instant;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crypto::VaultKey;
use store::{RECOVERY_SECRET_KEY, VaultDb, VaultHeader};

use crate::model::SecretString;
use crate::{Error, Result};

pub use crypto::EncryptedBlob;
pub use kdf::{Argon2Params, DerivedKeys, derive_keys};
pub use records::{
    ApiKeyRecord, HostRecord, IdentityRecord, PasswordIdentityRecord, ProjectRecord,
    RunningSessionRecord, SshKeyIdentityRecord,
};
pub use repository::{
    ApiKeySummary, ClipboardField, CreateApiKeyRequest, CreateHostRequest, CreateProjectRequest,
    HostSummary, IdentityDeleteResult, IdentitySummary, ProjectSummary, RunningSessionSummary,
    VaultRepository,
};
pub use store::{ItemKind, ItemRow, RECOVERY_SECRET_KEY as VAULT_RECOVERY_SECRET_KEY};

/// Default idle auto-lock duration.
pub const DEFAULT_IDLE_LOCK: Duration = Duration::from_secs(15 * 60);

/// Sentinel: idle auto-lock disabled (`set_idle_timeout_secs(0)`).
pub const IDLE_LOCK_DISABLED: Duration = Duration::MAX;

/// Snapshot of vault availability without exposing secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultStatus {
    pub exists: bool,
    pub unlocked: bool,
    pub recovery_available: bool,
}

enum LockState {
    Locked,
    Unlocked {
        vault_key: VaultKey,
        /// HKDF auth_key retained for sync device auth; never crosses IPC.
        auth_key: Zeroizing<[u8; kdf::KEY_LEN]>,
        last_activity: Instant,
    },
}

/// Portable encrypted vault backed by SQLite under [`AppPaths::data_dir`].
pub struct Vault {
    paths: Arc<dyn AppPaths>,
    secrets: Arc<dyn SecretStore>,
    db: Mutex<VaultDb>,
    state: Mutex<LockState>,
    idle_timeout: StdMutex<Duration>,
    /// Per-install clock. The device id is random; it is not a hostname.
    clock: StdMutex<crate::hlc::HybridClock>,
    locked_itself: Notify,
}

impl Vault {
    pub fn open(paths: Arc<dyn AppPaths>, secrets: Arc<dyn SecretStore>) -> Result<Self> {
        Self::open_with_idle(paths, secrets, DEFAULT_IDLE_LOCK)
    }

    pub fn open_with_idle(
        paths: Arc<dyn AppPaths>,
        secrets: Arc<dyn SecretStore>,
        idle_timeout: Duration,
    ) -> Result<Self> {
        let db_path = vault_db_path(paths.as_ref());
        let db = VaultDb::open(db_path)?;
        let data_dir = paths.data_dir();
        let device = crate::hlc::load_device_id(&data_dir)?;
        Ok(Self {
            paths,
            secrets,
            db: Mutex::new(db),
            state: Mutex::new(LockState::Locked),
            idle_timeout: StdMutex::new(idle_timeout),
            clock: StdMutex::new(crate::hlc::HybridClock {
                ms: 0,
                counter: 0,
                device,
            }),
            locked_itself: Notify::new(),
        })
    }

    /// Stamp a local edit. The result is after every clock this device has seen.
    pub(crate) fn tick_clock(&self) -> crate::hlc::HybridClock {
        let mut clock = self
            .clock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        clock.tick(crate::hlc::now_ms());
        clock.clone()
    }

    /// Remember a remote clock so the next local edit sorts after it.
    pub(crate) fn observe_clock(&self, other: &crate::hlc::HybridClock) {
        let mut clock = self
            .clock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        clock.observe(other, crate::hlc::now_ms());
    }

    pub fn db_path(&self) -> PathBuf {
        vault_db_path(self.paths.as_ref())
    }

    /// Current idle auto-lock timeout (`Duration::MAX` means disabled).
    pub fn idle_timeout(&self) -> Duration {
        *self
            .idle_timeout
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Seconds until idle lock, or `0` when disabled.
    pub fn idle_timeout_secs(&self) -> u64 {
        let timeout = self.idle_timeout();
        if timeout == IDLE_LOCK_DISABLED || timeout.as_secs() >= u64::from(u32::MAX) {
            0
        } else {
            timeout.as_secs()
        }
    }

    /// Set idle auto-lock. `0` disables; otherwise clamped to 60s…24h.
    pub fn set_idle_timeout_secs(&self, secs: u64) {
        let next = if secs == 0 {
            IDLE_LOCK_DISABLED
        } else {
            Duration::from_secs(secs.clamp(60, 24 * 60 * 60))
        };
        *self
            .idle_timeout
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = next;
    }

    pub async fn status(&self) -> Result<VaultStatus> {
        self.touch_idle().await?;
        let db = self.db.lock().await;
        let exists = db.has_header()?;
        let recovery_available = if exists {
            db.read_header()?.recovery_wrapped_vault_key.is_some()
        } else {
            false
        };
        let unlocked = matches!(*self.state.lock().await, LockState::Unlocked { .. });
        Ok(VaultStatus {
            exists,
            unlocked,
            recovery_available,
        })
    }

    /// Create a new vault. Optionally stores a recovery key in the secret store.
    pub async fn create(
        &self,
        password: &SecretString,
        enable_recovery: bool,
    ) -> Result<VaultStatus> {
        {
            let db = self.db.lock().await;
            if db.has_header()? {
                return Err(Error::VaultAlreadyExists);
            }
        }

        let salt = kdf::random_salt()?;
        let params = Argon2Params::default();
        let derived = kdf::derive_keys(password.expose().as_bytes(), &salt, &params)?;
        let vault_key = VaultKey::random()?;
        let wrapped = crypto::wrap_key(&derived.enc_key, &vault_key)?;

        let recovery_wrapped = if enable_recovery {
            match self.install_recovery_key(&vault_key).await {
                Ok(blob) => Some(blob),
                Err(Error::Platform(_)) | Err(Error::Unsupported(_)) => None,
                Err(other) => return Err(other),
            }
        } else {
            None
        };

        let header = VaultHeader {
            salt: salt.to_vec(),
            argon2: params,
            wrapped_vault_key: wrapped,
            recovery_wrapped_vault_key: recovery_wrapped,
            created_at: Utc::now(),
        };

        {
            let mut db = self.db.lock().await;
            db.write_header(&header)?;
        }

        *self.state.lock().await = LockState::Unlocked {
            vault_key,
            auth_key: Zeroizing::new(derived.auth_key),
            last_activity: Instant::now(),
        };

        drop(derived);
        self.status().await
    }

    /// Destroy this device's vault: every item, the header, and the keyring
    /// recovery secret. Irreversible — callers must confirm with the user.
    ///
    /// Synced hosts come back from the backend; anything `local_only` (saved
    /// passwords) is gone.
    pub async fn reset(&self) -> Result<VaultStatus> {
        *self.state.lock().await = LockState::Locked;
        {
            let mut db = self.db.lock().await;
            db.wipe()?;
        }
        // Best-effort: a stale recovery secret is harmless once the header it
        // unwraps no longer exists.
        let _ = self.secrets.delete(RECOVERY_SECRET_KEY).await;
        self.status().await
    }

    pub async fn unlock(&self, password: &SecretString) -> Result<VaultStatus> {
        let header = {
            let db = self.db.lock().await;
            if !db.has_header()? {
                return Err(Error::VaultNotFound);
            }
            db.read_header()?
        };

        let derived = kdf::derive_keys(password.expose().as_bytes(), &header.salt, &header.argon2)?;
        let vault_key = crypto::unwrap_key(&derived.enc_key, &header.wrapped_vault_key)?;
        let auth_key = Zeroizing::new(derived.auth_key);
        drop(derived);

        *self.state.lock().await = LockState::Unlocked {
            vault_key,
            auth_key,
            last_activity: Instant::now(),
        };
        self.status().await
    }

    /// Recover using the keyring-held recovery key and set a new master password.
    pub async fn recover_with_new_password(
        &self,
        new_password: &SecretString,
    ) -> Result<VaultStatus> {
        let mut header = {
            let db = self.db.lock().await;
            if !db.has_header()? {
                return Err(Error::VaultNotFound);
            }
            db.read_header()?
        };

        let recovery_blob = header
            .recovery_wrapped_vault_key
            .clone()
            .ok_or(Error::RecoveryUnavailable)?;

        let recovery_key = self
            .secrets
            .get(RECOVERY_SECRET_KEY)
            .await?
            .ok_or(Error::RecoveryUnavailable)?;
        if recovery_key.len() != kdf::KEY_LEN {
            return Err(Error::RecoveryUnavailable);
        }
        let mut recovery_arr = [0u8; kdf::KEY_LEN];
        recovery_arr.copy_from_slice(&recovery_key);

        let vault_key = crypto::unwrap_key(&recovery_arr, &recovery_blob)
            .map_err(|_| Error::RecoveryUnavailable)?;
        recovery_arr.zeroize();

        let salt = kdf::random_salt()?;
        let params = Argon2Params::default();
        let derived = kdf::derive_keys(new_password.expose().as_bytes(), &salt, &params)?;
        let wrapped = crypto::wrap_key(&derived.enc_key, &vault_key)?;
        let auth_key = Zeroizing::new(derived.auth_key);
        drop(derived);

        header.salt = salt.to_vec();
        header.argon2 = params;
        header.wrapped_vault_key = wrapped;

        {
            let mut db = self.db.lock().await;
            db.write_header(&header)?;
        }

        *self.state.lock().await = LockState::Unlocked {
            vault_key,
            auth_key,
            last_activity: Instant::now(),
        };
        self.status().await
    }

    pub async fn change_password(
        &self,
        current: &SecretString,
        new_password: &SecretString,
    ) -> Result<()> {
        let header = {
            let db = self.db.lock().await;
            db.read_header()?
        };
        let derived = kdf::derive_keys(current.expose().as_bytes(), &header.salt, &header.argon2)?;
        let vault_key = crypto::unwrap_key(&derived.enc_key, &header.wrapped_vault_key)?;
        drop(derived);

        let salt = kdf::random_salt()?;
        let params = Argon2Params::default();
        let new_derived = kdf::derive_keys(new_password.expose().as_bytes(), &salt, &params)?;
        let wrapped = crypto::wrap_key(&new_derived.enc_key, &vault_key)?;
        let auth_key = Zeroizing::new(new_derived.auth_key);
        drop(new_derived);

        let mut header = header;
        header.salt = salt.to_vec();
        header.argon2 = params;
        header.wrapped_vault_key = wrapped;

        {
            let mut db = self.db.lock().await;
            db.write_header(&header)?;
        }

        *self.state.lock().await = LockState::Unlocked {
            vault_key,
            auth_key,
            last_activity: Instant::now(),
        };
        Ok(())
    }

    pub async fn lock(&self) -> Result<()> {
        *self.state.lock().await = LockState::Locked;
        Ok(())
    }

    pub async fn is_unlocked(&self) -> Result<bool> {
        self.touch_idle().await?;
        Ok(matches!(
            *self.state.lock().await,
            LockState::Unlocked { .. }
        ))
    }

    /// Record that a person is using the app right now: a key press, a click,
    /// a scroll, a paste. Restarts the idle timer and returns `true` while the
    /// vault is unlocked.
    ///
    /// It never unlocks anything. On a locked vault it does nothing, and a
    /// vault whose timer has already run out is locked here rather than
    /// revived; both return `false`.
    ///
    /// Callers must report people, not programs: terminal output, the
    /// terminal's own answers to a program's queries and background work are
    /// not activity, or a program that prints forever would hold the vault
    /// open with nobody there.
    pub async fn note_activity(&self) -> Result<bool> {
        let timeout = self.idle_timeout();
        let mut state = self.state.lock().await;
        let expired = match &*state {
            LockState::Locked => return Ok(false),
            LockState::Unlocked { last_activity, .. } => {
                timeout != IDLE_LOCK_DISABLED && last_activity.elapsed() >= timeout
            }
        };
        if expired {
            *state = LockState::Locked;
            self.locked_itself.notify_one();
            return Ok(false);
        }
        if let LockState::Unlocked { last_activity, .. } = &mut *state {
            *last_activity = Instant::now();
        }
        Ok(true)
    }

    /// The key that the records are encrypted with, while the vault is
    /// unlocked.
    ///
    /// Taking it is no sign of a person: a sync in the background, the watch on
    /// sessions and every connection that is made anew take it too. So it
    /// leaves the idle timer alone, and only [`note_activity`] restarts that.
    ///
    /// [`note_activity`]: Self::note_activity
    pub(crate) async fn require_key(&self) -> Result<VaultKey> {
        self.touch_idle().await?;
        match &*self.state.lock().await {
            LockState::Locked => Err(Error::VaultLocked),
            LockState::Unlocked { vault_key, .. } => Ok(vault_key.clone()),
        }
    }

    /// Key for cross-device alert ciphertext. Not `auth_key`, and not the
    /// item key. Gone when the vault locks. Taking it is no activity.
    pub async fn alert_device_id(&self) -> Result<Uuid> {
        crate::alerts::load_or_create_device_id(self.secrets.as_ref(), self.paths.as_ref()).await
    }

    pub async fn alert_key(&self) -> Result<Zeroizing<[u8; kdf::KEY_LEN]>> {
        let vault_key = self.require_key().await?;
        Ok(Zeroizing::new(crate::alerts::derive_alert_key(
            vault_key.expose(),
        )?))
    }

    /// Copy of the vault-derived sync auth key (PROJECT.md §6.1). Never log,
    /// and let go of it when the vault locks. As with the other key, taking it
    /// is no activity.
    pub async fn auth_key(&self) -> Result<Zeroizing<[u8; kdf::KEY_LEN]>> {
        self.touch_idle().await?;
        match &*self.state.lock().await {
            LockState::Locked => Err(Error::VaultLocked),
            LockState::Unlocked { auth_key, .. } => Ok(auth_key.clone()),
        }
    }

    pub(crate) async fn with_db_mut<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut VaultDb) -> Result<T>,
    {
        let mut db = self.db.lock().await;
        f(&mut db)
    }

    pub(crate) async fn with_db<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&VaultDb) -> Result<T>,
    {
        let db = self.db.lock().await;
        f(&db)
    }

    async fn install_recovery_key(&self, vault_key: &VaultKey) -> Result<EncryptedBlob> {
        let recovery = kdf::random_key()?;
        self.secrets
            .set(RECOVERY_SECRET_KEY, &recovery)
            .await
            .map_err(|e| match e {
                platform::PlatformError::Unsupported => {
                    Error::Unsupported("keyring unavailable".into())
                }
                other => Error::from(other),
            })?;
        crypto::wrap_key(&recovery, vault_key)
    }

    async fn touch_idle(&self) -> Result<()> {
        let timeout = self.idle_timeout();
        if timeout == IDLE_LOCK_DISABLED {
            return Ok(());
        }
        let mut state = self.state.lock().await;
        let expired = match &*state {
            LockState::Unlocked { last_activity, .. } => last_activity.elapsed() >= timeout,
            LockState::Locked => false,
        };
        if expired {
            *state = LockState::Locked;
            self.locked_itself.notify_one();
        }
        Ok(())
    }

    /// Waits until the vault has locked itself because nobody was there. That
    /// happens when anything asks it for something after its time has run out,
    /// so whoever shows that it is locked cannot rely on asking in time. It is
    /// told once, also when nobody waited at that moment.
    pub async fn locked_itself(&self) {
        self.locked_itself.notified().await;
    }
}

fn vault_db_path(paths: &dyn AppPaths) -> PathBuf {
    paths.data_dir().join("vault.sqlite3")
}

/// Encrypt and persist a JSON payload as a vault item.
pub(crate) async fn put_encrypted_json<T: serde::Serialize>(
    vault: &Vault,
    id: Uuid,
    kind: ItemKind,
    version: u64,
    local_only: bool,
    deleted: bool,
    value: &T,
) -> Result<()> {
    let key = vault.require_key().await?;
    let plaintext = serde_json::to_vec(value)?;
    let blob = crypto::encrypt_item(&key, id, version, &plaintext)?;
    let existing = vault.with_db(|db| db.get_item(id)).await?;
    let clock = vault.tick_clock();
    let (previous, base) = match existing {
        Some(row) => (row.previous, row.base),
        None => (None, None),
    };
    let row = ItemRow {
        id,
        kind,
        version,
        updated_at: clock.to_datetime(),
        deleted,
        local_only,
        blob,
        hlc: Some(clock),
        previous,
        base,
    };
    vault.with_db_mut(|db| db.upsert_item(&row)).await
}

/// Passwords, private keys, and API keys saved before sync was the default
/// are marked to sync. The ciphertext is unchanged in kind: only the
/// `local_only` bit and the flag inside it move. Already-syncing rows are left
/// alone.
pub async fn promote_secrets_for_sync(vault: &Vault) -> Result<u32> {
    let mut changed = 0u32;
    let identities = vault
        .with_db(|db| db.list_items(store::ItemKind::Identity, false))
        .await?;
    for row in identities {
        if !row.local_only {
            continue;
        }
        let (mut identity, _) =
            get_encrypted_json::<records::IdentityRecord>(vault, row.id).await?;
        identity.set_sync_secret(true);
        put_encrypted_json(
            vault,
            row.id,
            store::ItemKind::Identity,
            row.version + 1,
            false,
            false,
            &identity,
        )
        .await?;
        changed += 1;
    }
    let keys = vault
        .with_db(|db| db.list_items(store::ItemKind::ApiKey, false))
        .await?;
    for row in keys {
        if !row.local_only {
            continue;
        }
        let (mut record, _) = get_encrypted_json::<records::ApiKeyRecord>(vault, row.id).await?;
        record.sync_secret = true;
        put_encrypted_json(
            vault,
            row.id,
            store::ItemKind::ApiKey,
            row.version + 1,
            false,
            false,
            &record,
        )
        .await?;
        changed += 1;
    }
    Ok(changed)
}

/// Decrypt a vault item into JSON.
pub(crate) async fn get_encrypted_json<T: serde::de::DeserializeOwned>(
    vault: &Vault,
    id: Uuid,
) -> Result<(T, ItemRow)> {
    let key = vault.require_key().await?;
    let row = vault
        .with_db(|db| db.get_item(id))
        .await?
        .ok_or_else(|| Error::Other(format!("item not found: {id}")))?;
    if row.deleted {
        return Err(Error::Other(format!("item deleted: {id}")));
    }
    let plaintext = crypto::decrypt_item(&key, row.id, row.version, &row.blob)?;
    let value = serde_json::from_slice(&plaintext)?;
    Ok((value, row))
}

#[cfg(test)]
mod tests {
    use super::*;
    use platform_desktop::{FixedAppPaths, MemorySecretStore};

    #[test]
    fn recovery_secret_account_is_stable() {
        assert_eq!(RECOVERY_SECRET_KEY, "ssh-client.vault.recovery-key");
    }

    #[test]
    fn idle_timeout_secs_roundtrip_and_disable() {
        let (_dir, vault) = test_vault();
        assert_eq!(vault.idle_timeout_secs(), 3600);
        vault.set_idle_timeout_secs(300);
        assert_eq!(vault.idle_timeout_secs(), 300);
        vault.set_idle_timeout_secs(0);
        assert_eq!(vault.idle_timeout_secs(), 0);
        assert_eq!(vault.idle_timeout(), IDLE_LOCK_DISABLED);
    }

    use tempfile::tempdir;

    fn test_vault() -> (tempfile::TempDir, Vault) {
        let dir = tempdir().unwrap();
        let paths = Arc::new(FixedAppPaths {
            data: dir.path().join("data"),
            cache: dir.path().join("cache"),
        });
        let secrets = Arc::new(MemorySecretStore::default());
        // Fast idle for most tests.
        let vault = Vault::open_with_idle(paths, secrets, Duration::from_secs(3600)).unwrap();
        (dir, vault)
    }

    const FIFTEEN_MINUTES: Duration = Duration::from_secs(15 * 60);

    /// A vault that locks after `idle` without activity, created and left
    /// unlocked.
    async fn unlocked_vault(idle: Duration) -> (tempfile::TempDir, Vault) {
        let dir = tempdir().unwrap();
        let paths = Arc::new(FixedAppPaths {
            data: dir.path().join("data"),
            cache: dir.path().join("cache"),
        });
        let secrets = Arc::new(MemorySecretStore::default());
        let vault = Vault::open_with_idle(paths, secrets, idle).unwrap();
        vault
            .create(&SecretString::new("idle-clock"), false)
            .await
            .unwrap();
        (dir, vault)
    }

    /// A terminal as the vault sees it. Bytes reach the PTY for two reasons: a
    /// person pressed a key, or the terminal answered a question the program
    /// on the other end printed (cursor position, device attributes). Only the
    /// first is someone being present.
    struct Terminal<'a> {
        vault: &'a Vault,
        pty: Vec<u8>,
    }

    impl<'a> Terminal<'a> {
        fn new(vault: &'a Vault) -> Self {
            Self {
                vault,
                pty: Vec::new(),
            }
        }

        /// A key press: the bytes go to the PTY, and the app reports the key
        /// event to the vault as activity.
        async fn key_press(&mut self, bytes: &[u8]) {
            self.pty.extend_from_slice(bytes);
            self.vault.note_activity().await.unwrap();
        }

        /// The terminal's own answer to a query: bytes to the PTY, nothing
        /// else.
        fn reply(&mut self, bytes: &[u8]) {
            self.pty.extend_from_slice(bytes);
        }

        /// What the app's idle watcher asks on every tick.
        async fn vault_is_open(&self) -> bool {
            self.vault.is_unlocked().await.unwrap()
        }
    }

    /// Someone types in a terminal for an hour and touches nothing else. The
    /// vault holds every open session, so it must stay unlocked throughout,
    /// and lock one idle timeout after the last key.
    #[tokio::test(start_paused = true)]
    async fn typing_keeps_the_vault_unlocked() {
        let (_dir, vault) = unlocked_vault(FIFTEEN_MINUTES).await;
        let mut terminal = Terminal::new(&vault);

        for second in (2..=3600).step_by(2) {
            tokio::time::advance(Duration::from_secs(2)).await;
            terminal.key_press(b"x").await;
            assert!(
                terminal.vault_is_open().await,
                "the vault locked {second} s into typing"
            );
        }

        tokio::time::advance(FIFTEEN_MINUTES - Duration::from_secs(1)).await;
        assert!(terminal.vault_is_open().await, "one second early");
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(
            !terminal.vault_is_open().await,
            "fifteen minutes after the last key"
        );
    }

    /// Nobody is there, but a program prints a cursor-position and a
    /// device-attributes query every two seconds and the terminal answers each
    /// one. Those answers are PTY writes like keys are; they must not hold the
    /// vault open.
    #[tokio::test(start_paused = true)]
    async fn a_reply_storm_does_not_keep_the_vault_unlocked() {
        let (_dir, vault) = unlocked_vault(FIFTEEN_MINUTES).await;
        let mut terminal = Terminal::new(&vault);

        // Cursor position report, then the device attributes answer.
        const ANSWERS: &[u8] = b"\x1b[1;1R\x1b[?62;4;22c";

        let mut locked_at = None;
        for second in (2..=3600).step_by(2) {
            tokio::time::advance(Duration::from_secs(2)).await;
            terminal.reply(ANSWERS);
            if locked_at.is_none() && !terminal.vault_is_open().await {
                locked_at = Some(second);
            }
        }

        assert_eq!(
            locked_at,
            Some(900),
            "the vault must lock exactly at its idle timeout"
        );
        assert!(!terminal.vault_is_open().await, "and stay locked");
        assert_eq!(
            terminal.pty.len(),
            1800 * ANSWERS.len(),
            "the answers kept flowing for the whole hour"
        );
    }

    /// Activity extends an unlocked vault; it cannot bring back one whose
    /// timer has already run out, even before anything else noticed.
    #[tokio::test(start_paused = true)]
    async fn note_activity_never_revives() {
        const MINUTE: Duration = Duration::from_secs(60);
        let (_dir, vault) = unlocked_vault(MINUTE).await;

        tokio::time::advance(MINUTE - Duration::from_secs(1)).await;
        assert!(vault.note_activity().await.unwrap(), "one second left");
        tokio::time::advance(MINUTE - Duration::from_secs(1)).await;
        assert!(
            vault.is_unlocked().await.unwrap(),
            "the timer restarted from the activity, not from the unlock"
        );

        // The timer runs out and the first thing to happen is more activity.
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(!vault.note_activity().await.unwrap(), "too late");
        assert!(matches!(vault.require_key().await, Err(Error::VaultLocked)));
        assert!(!vault.note_activity().await.unwrap(), "still locked");
        assert!(!vault.is_unlocked().await.unwrap());
    }

    /// Anything may be the first to ask a vault whose time has run out. The
    /// app hears of it then, and not at its next look.
    #[tokio::test(start_paused = true)]
    async fn a_vault_that_locks_itself_says_so_at_once() {
        const MINUTE: Duration = Duration::from_secs(60);
        let told = async |vault: &Vault| {
            let soon = Duration::from_millis(1);
            tokio::time::timeout(soon, vault.locked_itself())
                .await
                .is_ok()
        };

        let (_dir, vault) = unlocked_vault(MINUTE).await;
        assert!(!told(&vault).await, "it is open");
        tokio::time::advance(MINUTE).await;
        assert!(!vault.status().await.unwrap().unlocked);
        assert!(told(&vault).await, "a window asked how it stands");
        assert!(!told(&vault).await, "once is enough");

        let (_dir, vault) = unlocked_vault(MINUTE).await;
        tokio::time::advance(MINUTE).await;
        assert!(!vault.note_activity().await.unwrap());
        assert!(told(&vault).await, "a key was pressed too late");

        let (_dir, vault) = unlocked_vault(MINUTE).await;
        vault.lock().await.unwrap();
        assert!(!told(&vault).await, "whoever locks it knows");
    }

    #[tokio::test]
    async fn note_activity_on_locked_vault_is_a_no_op() {
        // A vault that does not exist yet.
        let (_dir, missing) = test_vault();
        assert!(!missing.note_activity().await.unwrap());
        assert!(!missing.status().await.unwrap().exists);

        // One that was locked on purpose.
        let (_dir, vault) = unlocked_vault(FIFTEEN_MINUTES).await;
        vault.lock().await.unwrap();
        assert!(!vault.note_activity().await.unwrap());
        assert!(!vault.is_unlocked().await.unwrap());
        assert!(matches!(vault.require_key().await, Err(Error::VaultLocked)));
    }

    /// With the idle lock switched off nothing expires, and activity is still
    /// recorded: turning the lock on later counts from the last activity, not
    /// from the unlock.
    #[tokio::test(start_paused = true)]
    async fn note_activity_respects_disabled_timer() {
        let (_dir, vault) = unlocked_vault(FIFTEEN_MINUTES).await;
        vault.set_idle_timeout_secs(0);

        tokio::time::advance(Duration::from_secs(30 * 24 * 60 * 60)).await;
        assert!(vault.note_activity().await.unwrap());
        assert!(vault.is_unlocked().await.unwrap());

        tokio::time::advance(Duration::from_secs(30)).await;
        vault.set_idle_timeout_secs(60);
        assert!(
            vault.is_unlocked().await.unwrap(),
            "30 s since the last activity, against a 60 s lock"
        );
        tokio::time::advance(Duration::from_secs(30)).await;
        assert!(!vault.is_unlocked().await.unwrap());
    }

    /// Whatever works with nobody there takes a key now and then: the sync every
    /// five minutes, the watch on sessions, a transfer. That once restarted the
    /// timer, and such a vault never locked.
    #[tokio::test(start_paused = true)]
    async fn taking_a_key_does_not_keep_the_vault_unlocked() {
        let (_dir, vault) = unlocked_vault(FIFTEEN_MINUTES).await;
        for _ in 0..14 {
            tokio::time::advance(Duration::from_secs(60)).await;
            vault.require_key().await.unwrap();
            vault.auth_key().await.unwrap();
        }
        tokio::time::advance(Duration::from_secs(60)).await;
        assert!(matches!(vault.require_key().await, Err(Error::VaultLocked)));
        assert!(matches!(vault.auth_key().await, Err(Error::VaultLocked)));
        assert!(!vault.is_unlocked().await.unwrap());
    }

    #[tokio::test]
    async fn create_unlock_lock_roundtrip() {
        let (_dir, vault) = test_vault();
        let password = SecretString::new("correct horse battery");
        let status = vault.create(&password, true).await.unwrap();
        assert!(status.exists);
        assert!(status.unlocked);
        assert!(status.recovery_available);

        vault.lock().await.unwrap();
        assert!(!vault.is_unlocked().await.unwrap());

        vault
            .unlock(&SecretString::new("wrong"))
            .await
            .expect_err("wrong password");
        vault.unlock(&password).await.unwrap();
        assert!(vault.is_unlocked().await.unwrap());
    }

    #[tokio::test]
    async fn recovery_rewrites_password_wrap() {
        let (_dir, vault) = test_vault();
        vault
            .create(&SecretString::new("old-password"), true)
            .await
            .unwrap();
        vault.lock().await.unwrap();

        vault
            .recover_with_new_password(&SecretString::new("brand-new"))
            .await
            .unwrap();
        vault.lock().await.unwrap();
        vault.unlock(&SecretString::new("brand-new")).await.unwrap();
        vault
            .unlock(&SecretString::new("old-password"))
            .await
            .expect_err("old password must fail after recovery");
    }

    #[tokio::test]
    async fn change_password_keeps_same_vault_key() {
        let (dir, vault) = test_vault();
        vault
            .create(&SecretString::new("first-password"), true)
            .await
            .unwrap();
        let item_id = Uuid::now_v7();
        put_encrypted_json(
            &vault,
            item_id,
            ItemKind::Host,
            1,
            false,
            false,
            &HostRecord {
                use_default_keys: false,
                id: item_id,
                label: "lab".into(),
                hostname: "127.0.0.1".into(),
                port: 22,
                username: "u".into(),
                identity_id: None,
                jump_host_id: None,
                folder_id: None,
                known_host_key: None,
                tags: vec![],
                color: None,
                shell_integration: Default::default(),
                tunnels: Vec::new(),
                forward_agent: false,
                last_connected_at: None,
            },
        )
        .await
        .unwrap();

        vault
            .change_password(
                &SecretString::new("first-password"),
                &SecretString::new("second-password"),
            )
            .await
            .unwrap();
        vault.lock().await.unwrap();
        vault
            .unlock(&SecretString::new("second-password"))
            .await
            .unwrap();
        let (record, _) = get_encrypted_json::<HostRecord>(&vault, item_id)
            .await
            .unwrap();
        assert_eq!(record.label, "lab");

        // Re-open the same SQLite file with a fresh Vault handle.
        drop(vault);
        let paths = Arc::new(FixedAppPaths {
            data: dir.path().join("data"),
            cache: dir.path().join("cache"),
        });
        let secrets = Arc::new(MemorySecretStore::default());
        let reopened = Vault::open_with_idle(paths, secrets, Duration::from_secs(3600)).unwrap();
        reopened
            .unlock(&SecretString::new("second-password"))
            .await
            .unwrap();
        let status = reopened.status().await.unwrap();
        assert!(status.exists);
        assert!(status.unlocked);
    }

    #[tokio::test]
    async fn locked_vault_refuses_item_access() {
        let (_dir, vault) = test_vault();
        vault.create(&SecretString::new("pw"), false).await.unwrap();
        vault.lock().await.unwrap();
        let err = put_encrypted_json(
            &vault,
            Uuid::now_v7(),
            ItemKind::Host,
            1,
            false,
            false,
            &serde_json::json!({"x": 1}),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, Error::VaultLocked));
    }

    #[tokio::test]
    async fn persisted_argon2_params_are_used_on_unlock() {
        let (_dir, vault) = test_vault();
        vault
            .create(&SecretString::new("param-check"), false)
            .await
            .unwrap();
        let header = vault.with_db(|db| db.read_header()).await.unwrap();
        assert_eq!(header.argon2.memory_kib, kdf::DEFAULT_MEMORY_KIB);
        assert_eq!(header.argon2.time_cost, kdf::DEFAULT_TIME_COST);
        assert_eq!(header.argon2.parallelism, kdf::DEFAULT_PARALLELISM);
        assert_eq!(header.salt.len(), kdf::SALT_LEN);
        vault.lock().await.unwrap();
        vault
            .unlock(&SecretString::new("param-check"))
            .await
            .unwrap();
    }
}
