//! Last-write-wins conflict resolution.
//!
//! `version` is a per-device edit counter. A laptop that kept editing while
//! offline can hold a higher counter than the change made later on another
//! machine, so the counter is only a tie-break. The later `updated_at` is the
//! edit that happened last.

use std::cmp::Ordering;

use crate::sync::types::SyncItem;
use crate::vault::ItemRow;

/// `Greater` when `incoming` is the later edit.
fn order_against(
    incoming: &SyncItem,
    stored_version: u64,
    stored_at: chrono::DateTime<chrono::Utc>,
) -> Ordering {
    match incoming.updated_at.cmp(&stored_at) {
        Ordering::Equal => incoming.version.cmp(&stored_version),
        other => other,
    }
}

/// Returns true when `incoming` should replace `local`.
/// Later `updated_at` wins. A higher `version` wins only when the times match.
pub fn wins_over(incoming: &SyncItem, local: &ItemRow) -> bool {
    debug_assert_eq!(incoming.id, local.id);
    order_against(incoming, local.version, local.updated_at).is_gt()
}

/// Compare two sync items that share an id.
pub fn item_wins_over(incoming: &SyncItem, other: &SyncItem) -> bool {
    debug_assert_eq!(incoming.id, other.id);
    order_against(incoming, other.version, other.updated_at).is_gt()
}

/// True when applying `incoming` would replace a later edit.
pub fn item_is_older(incoming: &SyncItem, stored: &SyncItem) -> bool {
    debug_assert_eq!(incoming.id, stored.id);
    order_against(incoming, stored.version, stored.updated_at).is_lt()
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    use super::*;
    use crate::vault::{EncryptedBlob, ItemKind};

    fn item(version: u64, offset_secs: i64) -> SyncItem {
        SyncItem {
            id: Uuid::nil(),
            kind: "host".into(),
            version,
            updated_at: Utc::now() + Duration::seconds(offset_secs),
            deleted: false,
            nonce: "bg==".into(),
            ciphertext: "Yw==".into(),
        }
    }

    fn row(version: u64, offset_secs: i64) -> ItemRow {
        ItemRow {
            id: Uuid::nil(),
            kind: ItemKind::Host,
            version,
            updated_at: Utc::now() + Duration::seconds(offset_secs),
            deleted: false,
            local_only: false,
            blob: EncryptedBlob {
                nonce: vec![1],
                ciphertext: vec![2],
            },
        }
    }

    #[test]
    fn later_edit_wins_over_a_higher_version() {
        // The offline device counted to 9. The other device edited later, at 2.
        assert!(wins_over(&item(2, 100), &row(9, 0)));
        assert!(!wins_over(&item(9, 0), &row(2, 100)));
    }

    #[test]
    fn equal_time_higher_version_wins() {
        let incoming = item(3, 0);
        let mut local = row(2, 0);
        local.updated_at = incoming.updated_at;
        assert!(wins_over(&incoming, &local));
    }

    #[test]
    fn equal_version_later_timestamp_wins() {
        assert!(wins_over(&item(2, 10), &row(2, 0)));
        assert!(!wins_over(&item(2, 0), &row(2, 10)));
    }

    #[test]
    fn equal_version_and_time_keeps_local() {
        let incoming = item(2, 0);
        let mut local = row(2, 0);
        local.updated_at = incoming.updated_at;
        assert!(!wins_over(&incoming, &local));
    }
}
