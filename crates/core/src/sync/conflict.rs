//! Last-write-wins conflict resolution.
//!
//! `version` is a per-device edit counter. A laptop that kept editing while
//! offline can hold a higher counter than the change made later on another
//! machine, so the counter is only a tie-break. The later `updated_at` is the
//! edit that happened last.

use std::cmp::Ordering;

use crate::sync::types::SyncItem;
use crate::vault::{EncryptedBlob, ItemKind, ItemRow};

/// `Greater` when `incoming` is the later edit.
///
/// Clocks win when both sides have one. Otherwise the later `updated_at` wins,
/// and `version` only breaks a tie in the time.
fn order_against(incoming: &SyncItem, stored: &ItemRow) -> Ordering {
    match (&incoming.hlc, &stored.hlc) {
        (Some(incoming_clock), Some(stored_clock)) => incoming_clock.cmp_clock(stored_clock),
        _ => match incoming.updated_at.cmp(&stored.updated_at) {
            Ordering::Equal => incoming.version.cmp(&stored.version),
            other => other,
        },
    }
}

fn order_items(incoming: &SyncItem, stored: &SyncItem) -> Ordering {
    let stored_row = ItemRow {
        id: stored.id,
        kind: ItemKind::Host,
        version: stored.version,
        updated_at: stored.updated_at,
        deleted: stored.deleted,
        local_only: false,
        hlc: stored.hlc.clone(),
        previous: None,
        base: None,
        blob: EncryptedBlob {
            nonce: Vec::new(),
            ciphertext: Vec::new(),
        },
    };
    order_against(incoming, &stored_row)
}

/// Returns true when `incoming` should replace `local`.
pub fn wins_over(incoming: &SyncItem, local: &ItemRow) -> bool {
    debug_assert_eq!(incoming.id, local.id);
    order_against(incoming, local).is_gt()
}

/// Compare two sync items that share an id.
pub fn item_wins_over(incoming: &SyncItem, other: &SyncItem) -> bool {
    debug_assert_eq!(incoming.id, other.id);
    order_items(incoming, other).is_gt()
}

/// True when applying `incoming` would replace a later edit.
pub fn item_is_older(incoming: &SyncItem, stored: &SyncItem) -> bool {
    debug_assert_eq!(incoming.id, stored.id);
    order_items(incoming, stored).is_lt()
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    use super::*;
    use crate::vault::ItemKind;

    fn item(version: u64, offset_secs: i64) -> SyncItem {
        SyncItem {
            id: Uuid::nil(),
            kind: "host".into(),
            version,
            updated_at: Utc::now() + Duration::seconds(offset_secs),
            deleted: false,
            nonce: "bg==".into(),
            ciphertext: "Yw==".into(),
            hlc: None,
            previous: None,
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
            hlc: None,
            previous: None,
            base: None,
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
