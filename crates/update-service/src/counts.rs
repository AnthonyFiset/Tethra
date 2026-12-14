//! Anonymous counters. A log line from here has a kind, a platform, a version,
//! and the new total. It does not have an address, a name, or a request header.

use std::collections::BTreeMap;
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CountKey {
    pub kind: &'static str,
    pub platform: String,
    pub version: String,
}

#[derive(Default)]
pub struct Counts {
    inner: Mutex<BTreeMap<CountKey, u64>>,
}

impl Counts {
    pub fn record(&self, kind: &'static str, platform: &str, version: &str) {
        let mut map = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let key = CountKey {
            kind,
            platform: platform.to_string(),
            version: version.to_string(),
        };
        let count = map.entry(key).or_insert(0);
        *count = count.saturating_add(1);
        let count = *count;
        tracing::info!(kind, platform, version, count, "update");
    }

    pub fn snapshot(&self) -> BTreeMap<CountKey, u64> {
        self.inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recorded_fields_are_platform_and_version() {
        let counts = Counts::default();
        counts.record("check", "darwin-aarch64", "0.6.0");
        counts.record("check", "darwin-aarch64", "0.6.0");
        counts.record("download", "windows-x86_64", "0.6.0");
        let snap = counts.snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(
            snap[&CountKey {
                kind: "check",
                platform: "darwin-aarch64".into(),
                version: "0.6.0".into(),
            }],
            2
        );
        let rendered = format!("{snap:?}");
        assert!(!rendered.contains('@'));
        assert!(!rendered.contains("127.0.0.1"));
    }
}
