//! Where the device verifier lives.
//!
//! The default is `device-auth.json` in the data directory. `TETHRA_SYNC_DATABASE_URL`
//! switches that one row to Postgres. The file is imported once, on the first
//! start that finds an empty table, and is not written again after that.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

use uuid::Uuid;

use crate::device_auth::{self, DeviceAuthRecord};

#[async_trait]
pub trait DeviceAuthStore: Send + Sync {
    async fn load(&self) -> Result<Option<DeviceAuthRecord>, String>;
    async fn save(&self, record: &DeviceAuthRecord) -> Result<(), String>;
}

pub struct FileDeviceAuthStore {
    data_dir: PathBuf,
}

impl FileDeviceAuthStore {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }
}

#[async_trait]
impl DeviceAuthStore for FileDeviceAuthStore {
    async fn load(&self) -> Result<Option<DeviceAuthRecord>, String> {
        device_auth::load_record(&self.data_dir)
    }

    async fn save(&self, record: &DeviceAuthRecord) -> Result<(), String> {
        device_auth::save_record(&self.data_dir, record)
    }
}

struct PostgresDeviceAuthStore {
    pool: PgPool,
}

impl PostgresDeviceAuthStore {
    async fn import_file_if_empty(&self, data_dir: &Path) -> Result<(), String> {
        if self.load().await?.is_some() {
            return Ok(());
        }
        let Some(record) = device_auth::load_record(data_dir)? else {
            return Ok(());
        };
        let created = i64::try_from(record.created_at_unix)
            .map_err(|_| "device-auth created_at_unix does not fit".to_string())?;
        sqlx::query(
            "INSERT INTO device_auth (singleton, verifier, created_at_unix, vault_id)
             VALUES (1, $1, $2, $3)
             ON CONFLICT (singleton) DO NOTHING",
        )
        .bind(&record.verifier)
        .bind(created)
        .bind(record.vault_id.map(|id| id.to_string()))
        .execute(&self.pool)
        .await
        .map_err(pg_err)?;
        Ok(())
    }
}

#[async_trait]
impl DeviceAuthStore for PostgresDeviceAuthStore {
    async fn load(&self) -> Result<Option<DeviceAuthRecord>, String> {
        let row: Option<(String, i64, Option<String>)> = sqlx::query_as(
            "SELECT verifier, created_at_unix, vault_id FROM device_auth WHERE singleton = 1",
        )
        .fetch_optional(&self.pool)
        .await
        .map_err(pg_err)?;
        Ok(
            row.map(|(verifier, created_at_unix, vault_id)| DeviceAuthRecord {
                verifier,
                created_at_unix: u64::try_from(created_at_unix).unwrap_or(0),
                vault_id: vault_id.and_then(|value| Uuid::parse_str(&value).ok()),
            }),
        )
    }

    async fn save(&self, record: &DeviceAuthRecord) -> Result<(), String> {
        let created = i64::try_from(record.created_at_unix)
            .map_err(|_| "device-auth created_at_unix does not fit".to_string())?;
        sqlx::query(
            "INSERT INTO device_auth (singleton, verifier, created_at_unix, vault_id)
             VALUES (1, $1, $2, $3)
             ON CONFLICT (singleton) DO UPDATE
             SET verifier = EXCLUDED.verifier,
                 created_at_unix = EXCLUDED.created_at_unix,
                 vault_id = EXCLUDED.vault_id",
        )
        .bind(&record.verifier)
        .bind(created)
        .bind(record.vault_id.map(|id| id.to_string()))
        .execute(&self.pool)
        .await
        .map_err(pg_err)?;
        Ok(())
    }
}

/// `None` or blank keeps the JSON file. A URL that does not connect is an
/// error, so a configured database is not silently ignored.
pub async fn open(
    database_url: Option<&str>,
    data_dir: &Path,
) -> Result<Arc<dyn DeviceAuthStore>, String> {
    let Some(url) = database_url.map(str::trim).filter(|url| !url.is_empty()) else {
        tracing::info!("device store: file");
        return Ok(Arc::new(FileDeviceAuthStore::new(data_dir.to_path_buf())));
    };
    let url = prepare_database_url(url)?;
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(10))
        .connect(&url)
        .await
        .map_err(pg_err)?;
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(pg_err)?;
    let store = PostgresDeviceAuthStore { pool };
    store.import_file_if_empty(data_dir).await?;
    tracing::info!("device store: postgres");
    Ok(Arc::new(store))
}

/// Require TLS unless the host is loopback and the URL already opts out.
/// A missing `sslmode` becomes `require`.
pub fn prepare_database_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    if !(url.starts_with("postgres://") || url.starts_with("postgresql://")) {
        return Err("database url must start with postgres:// or postgresql://".into());
    }
    let host = db_host(url)
        .filter(|host| !host.is_empty())
        .ok_or_else(|| "database url is missing a host".to_string())?;
    match sslmode(url).as_deref() {
        Some("require" | "verify-ca" | "verify-full") => Ok(url.to_string()),
        Some("disable" | "allow" | "prefer") if is_loopback(&host) => Ok(url.to_string()),
        Some("disable" | "allow" | "prefer") => Err(
            "database tls is required (sslmode=require). sslmode=disable is only allowed for localhost"
                .into(),
        ),
        Some(_) => Err("database sslmode must be require, verify-ca, or verify-full".into()),
        None => Ok(append_sslmode(url, "require")),
    }
}

fn db_host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let after_user = match rest.rfind('@') {
        Some(at) => &rest[at + 1..],
        None => rest,
    };
    let hostport = after_user.split(['/', '?']).next().unwrap_or(after_user);
    if let Some(inside) = hostport.strip_prefix('[') {
        return Some(inside.split_once(']')?.0.to_string());
    }
    if let Some((host, port)) = hostport.rsplit_once(':')
        && port.chars().all(|c| c.is_ascii_digit())
    {
        return Some(host.to_string());
    }
    Some(hostport.to_string())
}

fn sslmode(url: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    let query = query
        .split_once('#')
        .map(|(query, _)| query)
        .unwrap_or(query);
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        if key.eq_ignore_ascii_case("sslmode") {
            return Some(value.to_string());
        }
    }
    None
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

fn append_sslmode(url: &str, mode: &str) -> String {
    let joiner = if url.contains('?') { '&' } else { '?' };
    format!("{url}{joiner}sslmode={mode}")
}

fn pg_err(err: impl std::fmt::Display) -> String {
    format!(
        "postgres: {}",
        crate::redis_client::redact_secrets(&err.to_string())
    )
}

#[cfg(test)]
pub fn test_database_url() -> Option<String> {
    let url = std::env::var("TETHRA_TEST_DATABASE_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if url.is_none() && std::env::var("TETHRA_REQUIRE_DATABASE").ok().as_deref() == Some("1") {
        panic!("TETHRA_REQUIRE_DATABASE=1 but TETHRA_TEST_DATABASE_URL is unset");
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_blank_url_keeps_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(None, dir.path()).await.unwrap();
        assert!(store.load().await.unwrap().is_none());
        store
            .save(&DeviceAuthRecord {
                verifier: "v".into(),
                created_at_unix: 3,
                vault_id: None,
            })
            .await
            .unwrap();
        assert_eq!(
            device_auth::load_record(dir.path())
                .unwrap()
                .unwrap()
                .verifier,
            "v"
        );
    }

    #[test]
    fn tls_is_added_when_sslmode_is_missing() {
        let url = prepare_database_url("postgres://user:s3cret@db.example:5432/tethra").unwrap();
        assert!(url.ends_with("?sslmode=require"), "{url}");
    }

    #[test]
    fn disable_is_refused_off_loopback_without_echoing_the_secret() {
        let err =
            prepare_database_url("postgres://user:s3cret@db.example:5432/tethra?sslmode=disable")
                .unwrap_err();
        assert!(err.contains("tls is required"), "{err}");
        assert!(!err.contains("s3cret"), "{err}");
        assert!(!err.contains("db.example"), "{err}");
    }

    #[test]
    fn disable_is_allowed_on_loopback() {
        let url = "postgres://tethra:tethra@127.0.0.1:5432/tethra?sslmode=disable";
        assert_eq!(prepare_database_url(url).unwrap(), url);
    }

    #[test]
    fn a_non_postgres_url_does_not_echo_the_secret() {
        let err = prepare_database_url("http://user:s3cret@db.example/tethra").unwrap_err();
        assert!(!err.contains("s3cret"), "{err}");
        assert!(!err.contains("db.example"), "{err}");
    }

    #[tokio::test]
    async fn postgres_roundtrip_and_single_row() {
        let Some(url) = test_database_url() else {
            return;
        };
        let _guard = db_lock().lock().await;
        let dir = tempfile::tempdir().unwrap();
        wipe(&url).await;
        let store = open(Some(&url), dir.path()).await.unwrap();
        store
            .save(&DeviceAuthRecord {
                verifier: "first".into(),
                created_at_unix: 11,
                vault_id: None,
            })
            .await
            .unwrap();
        store
            .save(&DeviceAuthRecord {
                verifier: "second".into(),
                created_at_unix: 12,
                vault_id: None,
            })
            .await
            .unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded.verifier, "second");
        assert_eq!(loaded.created_at_unix, 12);
        assert!(loaded.vault_id.is_none());
        let again = open(Some(&url), dir.path()).await.unwrap();
        assert_eq!(again.load().await.unwrap().unwrap().verifier, "second");
        // The file was never the source, so it stays absent.
        assert!(device_auth::load_record(dir.path()).unwrap().is_none());
    }

    #[tokio::test]
    async fn postgres_imports_an_existing_file_once() {
        let Some(url) = test_database_url() else {
            return;
        };
        let _guard = db_lock().lock().await;
        wipe(&url).await;
        let dir = tempfile::tempdir().unwrap();
        device_auth::save_record(
            dir.path(),
            &DeviceAuthRecord {
                verifier: "from-file".into(),
                created_at_unix: 9,
                vault_id: Some(Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap()),
            },
        )
        .unwrap();
        let store = open(Some(&url), dir.path()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded.verifier, "from-file");
        assert_eq!(loaded.created_at_unix, 9);
        assert_eq!(
            loaded.vault_id,
            Some(Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap())
        );

        device_auth::save_record(
            dir.path(),
            &DeviceAuthRecord {
                verifier: "rewritten-file".into(),
                created_at_unix: 10,
                vault_id: None,
            },
        )
        .unwrap();
        let again = open(Some(&url), dir.path()).await.unwrap();
        assert_eq!(again.load().await.unwrap().unwrap().verifier, "from-file");
    }

    #[tokio::test]
    async fn postgres_empty_file_is_not_imported() {
        let Some(url) = test_database_url() else {
            return;
        };
        let _guard = db_lock().lock().await;
        wipe(&url).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("device-auth.json"), b" \n").unwrap();
        let store = open(Some(&url), dir.path()).await.unwrap();
        assert!(store.load().await.unwrap().is_none());
    }

    fn db_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        &LOCK
    }

    async fn wipe(url: &str) {
        let url = prepare_database_url(url).unwrap();
        let pool = PgPoolOptions::new().connect(&url).await.unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::query("DELETE FROM device_auth")
            .execute(&pool)
            .await
            .unwrap();
    }
}
