//! Device sessions.
//!
//! A session is a random bearer from `POST /v1/auth`. Memory keeps it until its
//! own expiry and drops it when that token is presented again. Redis stores a
//! hash of the bearer under a key that expires on its own, so nothing walks
//! the keyspace to sweep stale sessions, and a restart does not log devices out.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::redis_client::RedisConn;

pub const SESSION_TTL: Duration = Duration::from_secs(24 * 60 * 60);

const KEY_PREFIX: &str = "tethra:session:";

#[async_trait]
pub trait SessionStore: Send + Sync {
    /// Returns the raw bearer and how many seconds it remains valid.
    async fn issue(&self) -> Result<(String, u64), String>;
    async fn valid(&self, token: &str) -> Result<bool, String>;
}

pub struct MemorySessionStore {
    sessions: Mutex<HashMap<String, std::time::Instant>>,
    ttl: Duration,
}

impl Default for MemorySessionStore {
    fn default() -> Self {
        Self::new()
    }
}

impl MemorySessionStore {
    pub fn new() -> Self {
        Self::with_ttl(SESSION_TTL)
    }

    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            ttl,
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.sessions.lock().expect("session lock").len()
    }
}

#[async_trait]
impl SessionStore for MemorySessionStore {
    async fn issue(&self) -> Result<(String, u64), String> {
        let token = new_token();
        self.sessions
            .lock()
            .expect("session lock")
            .insert(token.clone(), std::time::Instant::now() + self.ttl);
        Ok((token, self.ttl.as_secs().max(1)))
    }

    async fn valid(&self, token: &str) -> Result<bool, String> {
        let mut map = self.sessions.lock().expect("session lock");
        match map.get(token).copied() {
            None => Ok(false),
            Some(expiry) if expiry <= std::time::Instant::now() => {
                map.remove(token);
                Ok(false)
            }
            Some(_) => Ok(true),
        }
    }
}

pub struct RedisSessionStore {
    conn: RedisConn,
    ttl: Duration,
}

impl RedisSessionStore {
    pub fn new(conn: RedisConn) -> Self {
        Self::with_ttl(conn, SESSION_TTL)
    }

    pub fn with_ttl(conn: RedisConn, ttl: Duration) -> Self {
        Self { conn, ttl }
    }
}

#[async_trait]
impl SessionStore for RedisSessionStore {
    async fn issue(&self) -> Result<(String, u64), String> {
        let token = new_token();
        let mut conn = self.conn.manager();
        let _: () = redis::cmd("SET")
            .arg(session_key(&token))
            .arg("1")
            .arg("PX")
            .arg(millis(self.ttl))
            .query_async(&mut conn)
            .await
            .map_err(|err| {
                format!(
                    "redis session write: {}",
                    crate::redis_client::redact_secrets(&err.to_string())
                )
            })?;
        Ok((token, self.ttl.as_secs().max(1)))
    }

    async fn valid(&self, token: &str) -> Result<bool, String> {
        if token.is_empty() {
            return Ok(false);
        }
        let mut conn = self.conn.manager();
        let found: Option<String> = redis::cmd("GET")
            .arg(session_key(token))
            .query_async(&mut conn)
            .await
            .map_err(|err| {
                format!(
                    "redis session read: {}",
                    crate::redis_client::redact_secrets(&err.to_string())
                )
            })?;
        Ok(found.is_some())
    }
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    B64.encode(bytes)
}

/// The Redis key is a hash of the bearer, so a copy of the keyspace is not a
/// list of usable session tokens.
pub fn session_key(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    format!("{KEY_PREFIX}{}", hex::encode(digest))
}

fn millis(ttl: Duration) -> u64 {
    u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn memory_session_expires_on_use_without_sweeping_others() {
        let store = MemorySessionStore::with_ttl(Duration::from_millis(30));
        let (expired, _) = store.issue().await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        let (live, lifetime) = store.issue().await.unwrap();
        assert_eq!(lifetime, 1);
        assert!(store.valid(&live).await.unwrap());
        // The expired token is still stored: nothing walked the map.
        assert_eq!(store.len(), 2);
        assert!(!store.valid(&expired).await.unwrap());
        assert_eq!(store.len(), 1);
        assert!(store.valid(&live).await.unwrap());
    }

    #[tokio::test]
    async fn redis_session_is_visible_to_a_new_connection() {
        let Some(url) = crate::redis_client::test_redis_url() else {
            return;
        };
        let first = RedisSessionStore::new(RedisConn::connect(&url).await.unwrap());
        let (token, lifetime) = first.issue().await.unwrap();
        assert_eq!(lifetime, SESSION_TTL.as_secs());
        let second = RedisSessionStore::new(RedisConn::connect(&url).await.unwrap());
        assert!(second.valid(&token).await.unwrap());
        assert!(!second.valid("not-a-session").await.unwrap());

        let mut conn = RedisConn::connect(&url).await.unwrap().manager();
        let keys: Vec<String> = redis::cmd("KEYS")
            .arg(format!("{KEY_PREFIX}*"))
            .query_async(&mut conn)
            .await
            .unwrap();
        let expected = session_key(&token);
        assert!(keys.iter().any(|key| key == &expected), "{keys:?}");
        assert!(keys.iter().all(|key| !key.contains(&token)));
        let _: () = redis::cmd("DEL")
            .arg(&expected)
            .query_async(&mut conn)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn redis_session_expires_from_its_ttl() {
        let Some(url) = crate::redis_client::test_redis_url() else {
            return;
        };
        let store = RedisSessionStore::with_ttl(
            RedisConn::connect(&url).await.unwrap(),
            Duration::from_millis(200),
        );
        let (token, _) = store.issue().await.unwrap();
        assert!(store.valid(&token).await.unwrap());
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert!(!store.valid(&token).await.unwrap());
    }
}
