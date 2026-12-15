//! Which session store and rate limiter this process uses.
//!
//! No Redis URL means the in-memory pair, which is what a self-hosted server
//! and today's production container do.

use std::sync::Arc;

use crate::rate_limit::{AuthRateLimiter, MemoryAuthRateLimiter, RedisAuthRateLimiter};
use crate::redis_client::RedisConn;
use crate::sessions::{MemorySessionStore, RedisSessionStore, SessionStore};

pub struct RuntimeStores {
    pub sessions: Arc<dyn SessionStore>,
    pub rate_limit: Arc<dyn AuthRateLimiter>,
    #[cfg(test)]
    backend: &'static str,
}

impl RuntimeStores {
    pub fn memory() -> Self {
        Self {
            sessions: Arc::new(MemorySessionStore::new()),
            rate_limit: Arc::new(MemoryAuthRateLimiter::new()),
            #[cfg(test)]
            backend: "memory",
        }
    }

    #[cfg(test)]
    pub fn from_parts(
        sessions: Arc<dyn SessionStore>,
        rate_limit: Arc<dyn AuthRateLimiter>,
    ) -> Self {
        Self {
            sessions,
            rate_limit,
            backend: "custom",
        }
    }

    #[cfg(test)]
    pub fn backend_name(&self) -> &'static str {
        self.backend
    }

    /// `None` or a blank URL keeps memory. A URL that does not connect is an
    /// error: a configured Redis that is down must not silently split rate
    /// limits across replicas.
    pub async fn open(redis_url: Option<&str>) -> Result<Self, String> {
        let Some(url) = redis_url.map(str::trim).filter(|url| !url.is_empty()) else {
            tracing::info!("session store: memory");
            return Ok(Self::memory());
        };
        let conn = RedisConn::connect(url).await?;
        tracing::info!(
            scheme = conn.scheme(),
            port = conn.port(),
            "session store: redis"
        );
        Ok(Self {
            sessions: Arc::new(RedisSessionStore::new(conn.clone())),
            rate_limit: Arc::new(RedisAuthRateLimiter::new(conn)),
            #[cfg(test)]
            backend: "redis",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_blank_url_keeps_memory() {
        let stores = RuntimeStores::open(None).await.unwrap();
        assert_eq!(stores.backend_name(), "memory");
        let stores = RuntimeStores::open(Some("  ")).await.unwrap();
        assert_eq!(stores.backend_name(), "memory");
    }

    #[tokio::test]
    async fn a_rejected_url_does_not_echo_the_secret() {
        let Err(err) = RuntimeStores::open(Some("http://:s3cret@cache.example:6380")).await else {
            panic!("a non-redis url was accepted");
        };
        assert!(!err.contains("s3cret"), "{err}");
        assert!(!err.contains("cache.example"), "{err}");
    }

    #[tokio::test]
    async fn redis_open_uses_redis() {
        let Some(url) = crate::redis_client::test_redis_url() else {
            return;
        };
        let stores = RuntimeStores::open(Some(&url)).await.unwrap();
        assert_eq!(stores.backend_name(), "redis");
        let (token, _) = stores.sessions.issue().await.unwrap();
        assert!(stores.sessions.valid(&token).await.unwrap());
        assert!(
            stores
                .rate_limit
                .check_and_record("203.0.113.50")
                .await
                .unwrap()
        );
    }
}
