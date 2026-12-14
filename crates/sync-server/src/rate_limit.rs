//! Sign-in rate limit: 5 attempts per minute per client address.
//!
//! Memory trims that one address's window when it is checked. Redis does the
//! same on a single key and sets a TTL so an address that goes quiet disappears
//! without a sweep of the keyspace.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use rand::RngCore;

use crate::redis_client::RedisConn;

pub const AUTH_RATE_LIMIT: usize = 5;
pub const AUTH_RATE_WINDOW: Duration = Duration::from_secs(60);

const KEY_PREFIX: &str = "tethra:rl:";

/// One key, one sliding window. Returns 1 when the attempt is allowed.
const RATE_SCRIPT: &str = r#"
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window_ms)
local count = redis.call('ZCARD', key)
if count >= limit then
  redis.call('PEXPIRE', key, window_ms)
  return 0
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms)
return 1
"#;

#[async_trait]
pub trait AuthRateLimiter: Send + Sync {
    /// `true` when this attempt is allowed and has been recorded.
    async fn check_and_record(&self, ip: &str) -> Result<bool, String>;
}

pub struct MemoryAuthRateLimiter {
    hits: Mutex<HashMap<String, Vec<Instant>>>,
    limit: usize,
    window: Duration,
}

impl Default for MemoryAuthRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl MemoryAuthRateLimiter {
    pub fn new() -> Self {
        Self {
            hits: Mutex::new(HashMap::new()),
            limit: AUTH_RATE_LIMIT,
            window: AUTH_RATE_WINDOW,
        }
    }
}

#[async_trait]
impl AuthRateLimiter for MemoryAuthRateLimiter {
    async fn check_and_record(&self, ip: &str) -> Result<bool, String> {
        let mut map = self.hits.lock().expect("rate lock");
        let now = Instant::now();
        let entry = map.entry(ip.to_string()).or_default();
        entry.retain(|at| now.duration_since(*at) < self.window);
        if entry.len() >= self.limit {
            return Ok(false);
        }
        entry.push(now);
        Ok(true)
    }
}

pub struct RedisAuthRateLimiter {
    conn: RedisConn,
    limit: usize,
    window: Duration,
}

impl RedisAuthRateLimiter {
    pub fn new(conn: RedisConn) -> Self {
        Self::with_limit(conn, AUTH_RATE_LIMIT, AUTH_RATE_WINDOW)
    }

    pub fn with_limit(conn: RedisConn, limit: usize, window: Duration) -> Self {
        Self {
            conn,
            limit,
            window,
        }
    }
}

#[async_trait]
impl AuthRateLimiter for RedisAuthRateLimiter {
    async fn check_and_record(&self, ip: &str) -> Result<bool, String> {
        let mut conn = self.conn.manager();
        let mut nonce = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut nonce);
        let allowed: i64 = redis::cmd("EVAL")
            .arg(RATE_SCRIPT)
            .arg(1)
            .arg(rate_key(ip))
            .arg(unix_millis())
            .arg(
                u64::try_from(self.window.as_millis())
                    .unwrap_or(u64::MAX)
                    .max(1),
            )
            .arg(self.limit)
            .arg(hex::encode(nonce))
            .query_async(&mut conn)
            .await
            .map_err(|err| {
                format!(
                    "redis rate limit: {}",
                    crate::redis_client::redact_secrets(&err.to_string())
                )
            })?;
        Ok(allowed == 1)
    }
}

fn rate_key(ip: &str) -> String {
    let ip: String = ip.chars().take(128).collect();
    format!("{KEY_PREFIX}{ip}")
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| u64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn memory_rate_limit_trips() {
        let limiter = MemoryAuthRateLimiter::new();
        for _ in 0..AUTH_RATE_LIMIT {
            assert!(limiter.check_and_record("203.0.113.10").await.unwrap());
        }
        assert!(!limiter.check_and_record("203.0.113.10").await.unwrap());
        assert!(limiter.check_and_record("203.0.113.99").await.unwrap());
    }

    #[tokio::test]
    async fn redis_rate_limit_trips_and_the_key_expires() {
        let Some(url) = crate::redis_client::test_redis_url() else {
            return;
        };
        let ip = format!("redis-rl-{}", std::process::id());
        let key = rate_key(&ip);
        let conn = RedisConn::connect(&url).await.unwrap();
        let mut cleanup = conn.manager();
        let _: () = redis::cmd("DEL")
            .arg(&key)
            .query_async(&mut cleanup)
            .await
            .unwrap();

        let limiter = RedisAuthRateLimiter::with_limit(conn, 2, Duration::from_millis(400));
        assert!(limiter.check_and_record(&ip).await.unwrap());
        assert!(limiter.check_and_record(&ip).await.unwrap());
        assert!(!limiter.check_and_record(&ip).await.unwrap());

        let mut conn = RedisConn::connect(&url).await.unwrap().manager();
        let ttl: i64 = redis::cmd("PTTL")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .unwrap();
        assert!(ttl > 0, "ttl {ttl}");

        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(limiter.check_and_record(&ip).await.unwrap());
        let _: () = redis::cmd("DEL")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .unwrap();
    }
}
