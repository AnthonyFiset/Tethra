//! Tauri updater manifest, the same shape as `crates/sync-server/src/updates.rs`
//! and as GitHub's `latest.json`. Parsing only decides whether the bytes are
//! safe to cache. The bytes that are served are the ones that were fetched.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    pub platforms: BTreeMap<String, PlatformEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PlatformEntry {
    pub signature: String,
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    /// Younger than the TTL. Serve it and do not refresh on this request.
    Fresh,
    /// Past the TTL, still inside the grace period. Try to refresh, and serve
    /// this copy if the refresh fails.
    Stale,
    /// No copy, or the copy is older than TTL plus grace. Refresh, and answer
    /// 503 if that fails so the desktop client tries GitHub.
    Expired,
}

pub fn freshness(age: Option<Duration>, ttl: Duration, grace: Duration) -> Freshness {
    let Some(age) = age else {
        return Freshness::Expired;
    };
    if age <= ttl {
        Freshness::Fresh
    } else if age <= ttl.saturating_add(grace) {
        Freshness::Stale
    } else {
        Freshness::Expired
    }
}

pub fn parse_manifest(bytes: &[u8]) -> Option<UpdateManifest> {
    if bytes.len() > crate::MAX_MANIFEST_BYTES {
        return None;
    }
    let manifest: UpdateManifest = serde_json::from_slice(bytes).ok()?;
    if !valid_version(&manifest.version) || manifest.platforms.is_empty() {
        return None;
    }
    for (key, entry) in &manifest.platforms {
        if !valid_platform_key(key) || entry.signature.is_empty() || entry.url.is_empty() {
            return None;
        }
    }
    Some(manifest)
}

pub fn valid_platform_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && !key.contains("..")
        && key
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.'))
}

pub fn valid_version(version: &str) -> bool {
    (1..=64).contains(&version.len())
        && version
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'.' | b'+' | b'-'))
}

pub fn valid_target_or_arch(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

/// `target-arch`, the same key Tauri looks up and that `updates.rs` builds.
pub fn platform_key(target: &str, arch: &str) -> String {
    format!("{target}-{arch}")
}

/// Location for `/download/<platform>`. Only https GitHub hosts, and the
/// returned string is the parsed URL so a newline in the source cannot become
/// a second header. `None` means "do not redirect".
pub fn asset_redirect(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?;
    let allowed = host == "github.com" || host.ends_with(".githubusercontent.com");
    if !allowed {
        return None;
    }
    Some(parsed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freshness_windows() {
        let ttl = Duration::from_secs(60);
        let grace = Duration::from_secs(900);
        assert_eq!(freshness(None, ttl, grace), Freshness::Expired);
        assert_eq!(
            freshness(Some(Duration::from_secs(60)), ttl, grace),
            Freshness::Fresh
        );
        assert_eq!(
            freshness(Some(Duration::from_secs(61)), ttl, grace),
            Freshness::Stale
        );
        assert_eq!(
            freshness(Some(Duration::from_secs(960)), ttl, grace),
            Freshness::Stale
        );
        assert_eq!(
            freshness(Some(Duration::from_secs(961)), ttl, grace),
            Freshness::Expired
        );
    }

    #[test]
    fn redirect_stays_on_github() {
        let asset = "https://github.com/AnthonyFiset/Tethra/releases/download/v0.6.0/Tethra_aarch64.app.tar.gz";
        assert_eq!(asset_redirect(asset).as_deref(), Some(asset));
        assert_eq!(
            asset_redirect("https://release-assets.githubusercontent.com/tethra/app.tar.gz")
                .as_deref(),
            Some("https://release-assets.githubusercontent.com/tethra/app.tar.gz")
        );
        assert!(asset_redirect("https://evil.example/app.tar.gz").is_none());
        assert!(asset_redirect("http://github.com/AnthonyFiset/Tethra/app.tar.gz").is_none());
        assert!(asset_redirect("https://user@github.com/AnthonyFiset/Tethra/app.tar.gz").is_none());
        assert!(asset_redirect("https://github.com.evil.example/app.tar.gz").is_none());
    }

    #[test]
    fn platform_key_matches_the_sync_server() {
        assert_eq!(platform_key("darwin", "aarch64"), "darwin-aarch64");
        assert!(valid_platform_key("windows-x86_64-nsis"));
        assert!(!valid_platform_key(".."));
        assert!(!valid_platform_key("a/b"));
        assert!(valid_version("0.6.0"));
        assert!(!valid_version("0.6.0 user@host"));
    }
}
