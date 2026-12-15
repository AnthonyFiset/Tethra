//! Process configuration. Values come from the environment. Nothing here is a
//! secret: the manifest URL is the public GitHub Release file unless an
//! operator points it at another https URL.

use std::time::Duration;

/// Public GitHub Releases manifest. v0.6.0 clients already request this URL.
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json";

pub const DEFAULT_PORT: u16 = 8080;

const DEFAULT_TTL_SECS: u64 = 60;
const DEFAULT_GRACE_SECS: u64 = 15 * 60;
const MAX_SECS: u64 = 7 * 24 * 60 * 60;

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub manifest_url: String,
    pub ttl: Duration,
    pub grace: Duration,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let manifest_raw = std::env::var("TETHRA_UPDATES_MANIFEST_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let manifest_url = match manifest_raw {
            Some(raw) => parse_manifest_url(raw.trim())?,
            None => DEFAULT_MANIFEST_URL.to_string(),
        };
        Ok(Self {
            port: resolve_port(env_trimmed("PORT"), env_trimmed("WEBSITES_PORT"))?,
            manifest_url,
            ttl: duration_secs(
                "TETHRA_UPDATES_CACHE_TTL_SECS",
                env_trimmed("TETHRA_UPDATES_CACHE_TTL_SECS"),
                DEFAULT_TTL_SECS,
            )?,
            grace: duration_secs(
                "TETHRA_UPDATES_CACHE_GRACE_SECS",
                env_trimmed("TETHRA_UPDATES_CACHE_GRACE_SECS"),
                DEFAULT_GRACE_SECS,
            )?,
        })
    }
}

fn env_trimmed(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// `PORT` wins, then `WEBSITES_PORT`, then [`DEFAULT_PORT`].
///
/// App Service sets `WEBSITES_PORT` to the port the container must listen on.
/// A set value that is not a port is an error; it is not replaced with the default.
pub fn resolve_port(port: Option<String>, websites_port: Option<String>) -> Result<u16, String> {
    if let Some(raw) = port {
        return parse_port("PORT", &raw);
    }
    if let Some(raw) = websites_port {
        return parse_port("WEBSITES_PORT", &raw);
    }
    Ok(DEFAULT_PORT)
}

fn parse_port(name: &str, raw: &str) -> Result<u16, String> {
    match raw.parse::<u16>() {
        Ok(port) if port > 0 => Ok(port),
        _ => Err(format!("{name} must be a port from 1 to 65535")),
    }
}

fn duration_secs(name: &str, raw: Option<String>, default: u64) -> Result<Duration, String> {
    let Some(raw) = raw else {
        return Ok(Duration::from_secs(default));
    };
    let secs: u64 = raw
        .parse()
        .map_err(|_| format!("{name} must be a number of seconds"))?;
    if secs > MAX_SECS {
        return Err(format!("{name} is too large"));
    }
    Ok(Duration::from_secs(secs))
}

/// https only, and no userinfo. The error text does not repeat the value.
pub fn parse_manifest_url(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "TETHRA_UPDATES_MANIFEST_URL is not a url")?;
    if url.scheme() != "https" {
        return Err("TETHRA_UPDATES_MANIFEST_URL must be https".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("TETHRA_UPDATES_MANIFEST_URL must not carry credentials".into());
    }
    Ok(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_prefers_port_then_websites_port() {
        assert_eq!(
            resolve_port(Some("8081".into()), Some("80".into())).unwrap(),
            8081
        );
        assert_eq!(resolve_port(None, Some("9000".into())).unwrap(), 9000);
        assert_eq!(resolve_port(None, None).unwrap(), DEFAULT_PORT);
        assert!(resolve_port(Some("0".into()), None).is_err());
        assert!(resolve_port(Some("nope".into()), None).is_err());
        assert!(resolve_port(Some("65536".into()), None).is_err());
    }

    #[test]
    fn manifest_url_is_https_without_credentials() {
        assert!(parse_manifest_url(DEFAULT_MANIFEST_URL).is_ok());
        assert!(parse_manifest_url("http://github.com/latest.json").is_err());
        assert!(parse_manifest_url("https://user:token@github.com/latest.json").is_err());
        assert!(parse_manifest_url("not a url").is_err());
    }
}
