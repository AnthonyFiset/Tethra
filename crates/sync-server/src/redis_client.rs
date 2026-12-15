//! Optional Redis connection.
//!
//! The URL comes from the caller (`TETHRA_SYNC_REDIS_URL`). It is never stored
//! on this type and never written into an error string that leaves this module
//! without passing through [`redact_secrets`].

use std::time::Duration;

use redis::ConnectionAddr;

/// How long a cold start waits for Redis before the process gives up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A live connection. Cloning shares the underlying socket.
#[derive(Clone)]
pub struct RedisConn {
    manager: redis::aio::ConnectionManager,
    scheme: &'static str,
    port: u16,
}

impl RedisConn {
    pub async fn connect(url: &str) -> Result<Self, String> {
        require_supported_scheme(url)?;
        let client = redis::Client::open(url)
            .map_err(|err| format!("redis url: {}", redact_secrets(&err.to_string())))?;
        let (scheme, port, insecure) = addr_facts(client.get_connection_info().addr().clone())?;
        if insecure {
            // `#insecure` would accept any certificate. Azure presents a public
            // one; a private cache belongs in the machine's trust store.
            return Err(
                "redis tls must verify the server certificate (rediss://, not insecure)".into(),
            );
        }
        let manager = tokio::time::timeout(CONNECT_TIMEOUT, client.get_connection_manager())
            .await
            .map_err(|_| "redis connect timed out".to_string())?
            .map_err(|err| format!("redis connect: {}", redact_secrets(&err.to_string())))?;
        let mut probe = manager.clone();
        let pong: String = tokio::time::timeout(
            Duration::from_secs(5),
            redis::cmd("PING").query_async(&mut probe),
        )
        .await
        .map_err(|_| "redis ping timed out".to_string())?
        .map_err(|err| format!("redis ping: {}", redact_secrets(&err.to_string())))?;
        if pong != "PONG" {
            return Err("redis ping did not answer PONG".into());
        }
        Ok(Self {
            manager,
            scheme,
            port,
        })
    }

    pub fn manager(&self) -> redis::aio::ConnectionManager {
        self.manager.clone()
    }

    pub fn scheme(&self) -> &'static str {
        self.scheme
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

fn require_supported_scheme(url: &str) -> Result<(), String> {
    let url = url.trim();
    if url.starts_with("rediss://") || url.starts_with("redis://") {
        Ok(())
    } else {
        Err("redis url must start with redis:// or rediss://".into())
    }
}

fn addr_facts(addr: ConnectionAddr) -> Result<(&'static str, u16, bool), String> {
    match addr {
        ConnectionAddr::Tcp(_, port) => Ok(("redis", port, false)),
        ConnectionAddr::TcpTls { port, insecure, .. } => Ok(("rediss", port, insecure)),
        _ => Err("redis url must be a tcp address".into()),
    }
}

/// Replace connection URLs so a driver error can be logged.
pub fn redact_secrets(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = earliest_scheme(rest) {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let Some(scheme) = scheme_at(tail) else {
            out.push_str(tail);
            break;
        };
        out.push_str(scheme);
        out.push_str("[redacted]");
        let after = &tail[scheme.len()..];
        let end = after
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']' | ',')
            })
            .unwrap_or(after.len());
        rest = &after[end..];
    }
    out.push_str(rest);
    redact_password_params(&out)
}

fn earliest_scheme(text: &str) -> Option<usize> {
    const SCHEMES: [&str; 4] = ["rediss://", "redis://", "postgresql://", "postgres://"];
    SCHEMES.iter().filter_map(|scheme| text.find(scheme)).min()
}

fn scheme_at(text: &str) -> Option<&'static str> {
    const SCHEMES: [&str; 4] = ["rediss://", "redis://", "postgresql://", "postgres://"];
    SCHEMES.into_iter().find(|scheme| text.starts_with(scheme))
}

fn redact_password_params(text: &str) -> String {
    let needle = "password=";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.to_ascii_lowercase().find(needle) {
        let value_at = start + needle.len();
        out.push_str(&rest[..value_at]);
        out.push_str("[redacted]");
        let tail = &rest[value_at..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ','))
            .unwrap_or(tail.len());
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// The Redis the live tests should use. Unset means skip. `TETHRA_REQUIRE_REDIS=1`
/// means a skip is a failure, which is how CI refuses a green run that never
/// connected.
#[cfg(test)]
pub fn test_redis_url() -> Option<String> {
    let url = std::env::var("TETHRA_TEST_REDIS_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if url.is_none() && std::env::var("TETHRA_REQUIRE_REDIS").ok().as_deref() == Some("1") {
        panic!("TETHRA_REQUIRE_REDIS=1 but TETHRA_TEST_REDIS_URL is unset");
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rediss_url_is_tls_on_port_6380() {
        let client = redis::Client::open("rediss://:s3cret@cache.example:6380").unwrap();
        let (scheme, port, insecure) =
            addr_facts(client.get_connection_info().addr().clone()).unwrap();
        assert_eq!(scheme, "rediss");
        assert_eq!(port, 6380);
        assert!(!insecure);
    }

    #[tokio::test]
    async fn insecure_tls_is_refused_before_connecting() {
        let Err(err) = RedisConn::connect("rediss://127.0.0.1:1/#insecure").await else {
            panic!("insecure tls was accepted");
        };
        assert!(err.contains("verify the server certificate"), "{err}");
        assert!(!err.contains("#insecure"), "{err}");
    }

    #[test]
    fn plain_redis_url_is_not_tls() {
        let client = redis::Client::open("redis://127.0.0.1:6379").unwrap();
        let (scheme, port, insecure) =
            addr_facts(client.get_connection_info().addr().clone()).unwrap();
        assert_eq!(scheme, "redis");
        assert_eq!(port, 6379);
        assert!(!insecure);
    }

    #[test]
    fn percent_encoded_password_still_selects_tls() {
        let client = redis::Client::open("rediss://:%2F%2B%3D@cache.example:6380").unwrap();
        let (scheme, port, _) = addr_facts(client.get_connection_info().addr().clone()).unwrap();
        assert_eq!(scheme, "rediss");
        assert_eq!(port, 6380);
    }

    #[test]
    fn secrets_do_not_survive_redaction() {
        let raw = "connect failed: rediss://:s3cret@cache.example:6380 (password=s3cret)";
        let clean = redact_secrets(raw);
        assert!(!clean.contains("s3cret"), "{clean}");
        assert!(!clean.contains("cache.example"), "{clean}");
        assert!(clean.contains("rediss://[redacted]"), "{clean}");
        assert!(clean.contains("password=[redacted]"), "{clean}");
    }

    #[test]
    fn an_ordinary_sentence_is_left_alone() {
        let text = "session store: memory";
        assert_eq!(redact_secrets(text), text);
    }

    #[test]
    fn unsupported_schemes_fail_before_the_secret_is_repeated() {
        let err = require_supported_scheme("http://:s3cret@cache.example:6380").unwrap_err();
        assert!(!err.contains("s3cret"), "{err}");
        assert!(!err.contains("cache.example"), "{err}");
    }
}
