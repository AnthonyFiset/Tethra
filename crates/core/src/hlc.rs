//! Hybrid logical clock for vault items.
//!
//! Wall time, then a counter, then a random per-install device id. A higher
//! version counter is not a later edit. An item with no clock falls back to
//! `updated_at`.

use std::cmp::Ordering;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HybridClock {
    pub ms: u64,
    pub counter: u32,
    pub device: Uuid,
}

impl HybridClock {
    pub fn cmp_clock(&self, other: &Self) -> Ordering {
        self.ms
            .cmp(&other.ms)
            .then(self.counter.cmp(&other.counter))
            .then_with(|| self.device.as_bytes().cmp(other.device.as_bytes()))
    }

    pub fn to_datetime(&self) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(self.ms as i64).unwrap_or_else(Utc::now)
    }

    /// Local edit. Moves forward of both the wall clock and any clock already seen.
    pub fn tick(&mut self, now_ms: u64) {
        if now_ms > self.ms {
            self.ms = now_ms;
            self.counter = 0;
        } else {
            self.counter = self.counter.saturating_add(1);
        }
    }

    /// A remote clock we have seen. The next [`tick`](Self::tick) is strictly after it.
    pub fn observe(&mut self, other: &Self, now_ms: u64) {
        let ms = self.ms.max(other.ms).max(now_ms);
        let counter = if ms == self.ms && ms == other.ms {
            self.counter.max(other.counter).saturating_add(1)
        } else if ms == self.ms {
            self.counter.saturating_add(1)
        } else if ms == other.ms {
            other.counter.saturating_add(1)
        } else {
            0
        };
        self.ms = ms;
        self.counter = counter;
    }
}

pub fn now_ms() -> u64 {
    u64::try_from(Utc::now().timestamp_millis()).unwrap_or(0)
}

/// Random id for this install. Not a hostname. Created once beside the vault.
pub fn load_device_id(data_dir: &std::path::Path) -> Result<Uuid> {
    let path = data_dir.join("sync-device-id");
    if let Ok(text) = std::fs::read_to_string(&path)
        && let Ok(id) = Uuid::parse_str(text.trim())
    {
        return Ok(id);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let id = Uuid::now_v7();
    std::fs::write(&path, id.to_string()).map_err(Error::from)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock(ms: u64, counter: u32, device: u8) -> HybridClock {
        HybridClock {
            ms,
            counter,
            device: Uuid::from_bytes([device; 16]),
        }
    }

    #[test]
    fn later_wall_time_wins_over_a_higher_counter() {
        let older = clock(1_000, 50, 1);
        let newer = clock(2_000, 0, 2);
        assert_eq!(newer.cmp_clock(&older), Ordering::Greater);
    }

    #[test]
    fn a_tick_after_a_seen_clock_is_after_it() {
        let mut local = clock(1_000, 0, 1);
        let remote = clock(5_000, 3, 2);
        local.observe(&remote, 1_000);
        let seen = local.clone();
        local.tick(1_000);
        assert_eq!(local.cmp_clock(&seen), Ordering::Greater);
        assert_eq!(local.cmp_clock(&remote), Ordering::Greater);
    }

    #[test]
    fn device_id_is_stable() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_device_id(dir.path()).unwrap();
        let second = load_device_id(dir.path()).unwrap();
        assert_eq!(first, second);
        let text = std::fs::read_to_string(dir.path().join("sync-device-id")).unwrap();
        assert!(!text.contains("hostname"));
    }
}
