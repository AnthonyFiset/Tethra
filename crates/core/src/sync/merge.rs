//! Field merge of two decrypted vault items that share a base snapshot.
//!
//! The server never does this. It only sees ciphertext. A field only one side
//! changed keeps that change. A field both sides changed keeps the later clock.
//! Arrays are one field.

use serde_json::{Map, Value};

/// Which plaintext to keep. `Merged` is a new document and must be re-encrypted.
#[derive(Debug, PartialEq, Eq)]
pub enum Keep {
    Local,
    Remote,
    Merged(Vec<u8>),
}

/// `remote_later` is the item clock, not a per-field clock.
pub fn choose_plaintext(
    base: Option<&[u8]>,
    local: &[u8],
    remote: &[u8],
    remote_later: bool,
) -> Keep {
    if local == remote {
        return Keep::Local;
    }
    let Some(base) = base else {
        return if remote_later {
            Keep::Remote
        } else {
            Keep::Local
        };
    };
    if local == base {
        // We have not edited since the sync. An older remote is a stale device.
        return if remote_later {
            Keep::Remote
        } else {
            Keep::Local
        };
    }
    if remote == base {
        return Keep::Local;
    }
    let (Ok(base_json), Ok(local_json), Ok(remote_json)) = (
        serde_json::from_slice::<Value>(base),
        serde_json::from_slice::<Value>(local),
        serde_json::from_slice::<Value>(remote),
    ) else {
        return if remote_later {
            Keep::Remote
        } else {
            Keep::Local
        };
    };
    let merged = merge_value(&base_json, &local_json, &remote_json, remote_later);
    if merged == local_json {
        Keep::Local
    } else if merged == remote_json {
        Keep::Remote
    } else {
        Keep::Merged(serde_json::to_vec(&merged).unwrap_or_else(|_| {
            if remote_later {
                remote.to_vec()
            } else {
                local.to_vec()
            }
        }))
    }
}

fn merge_value(base: &Value, local: &Value, remote: &Value, remote_later: bool) -> Value {
    match (base, local, remote) {
        (Value::Object(base), Value::Object(local), Value::Object(remote)) => {
            Value::Object(merge_object(base, local, remote, remote_later))
        }
        _ if local == remote => local.clone(),
        _ if local == base => remote.clone(),
        _ if remote == base => local.clone(),
        _ if remote_later => remote.clone(),
        _ => local.clone(),
    }
}

fn merge_object(
    base: &Map<String, Value>,
    local: &Map<String, Value>,
    remote: &Map<String, Value>,
    remote_later: bool,
) -> Map<String, Value> {
    let mut keys: Vec<&String> = base
        .keys()
        .chain(local.keys())
        .chain(remote.keys())
        .collect();
    keys.sort();
    keys.dedup();
    let mut out = Map::new();
    for key in keys {
        let chosen = merge_field(base.get(key), local.get(key), remote.get(key), remote_later);
        if let Some(value) = chosen {
            out.insert(key.clone(), value);
        }
    }
    out
}

fn merge_field(
    base: Option<&Value>,
    local: Option<&Value>,
    remote: Option<&Value>,
    remote_later: bool,
) -> Option<Value> {
    match (local, remote) {
        (None, None) => None,
        (Some(local), Some(remote)) if local == remote => Some(local.clone()),
        (Some(local), Some(remote)) => Some(merge_value(
            base.unwrap_or(&Value::Null),
            local,
            remote,
            remote_later,
        )),
        (Some(local), None) => {
            // Remote dropped the field. Keep it when this side is the one that wrote it.
            if base == Some(local) || (base.is_some() && remote_later) {
                None
            } else {
                Some(local.clone())
            }
        }
        (None, Some(remote)) => {
            if base == Some(remote) || (base.is_some() && !remote_later) {
                None
            } else {
                Some(remote.clone())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bytes(value: &Value) -> Vec<u8> {
        serde_json::to_vec(value).unwrap()
    }

    #[test]
    fn different_fields_both_survive() {
        let base = json!({"label": "one", "hostname": "192.0.2.10", "port": 22});
        let local = json!({"label": "from-a", "hostname": "192.0.2.10", "port": 22});
        let remote = json!({"label": "one", "hostname": "192.0.2.11", "port": 22});
        let Keep::Merged(raw) =
            choose_plaintext(Some(&bytes(&base)), &bytes(&local), &bytes(&remote), true)
        else {
            panic!("expected a merge");
        };
        let merged: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(merged["label"], "from-a");
        assert_eq!(merged["hostname"], "192.0.2.11");
        assert_eq!(merged["port"], 22);
    }

    #[test]
    fn the_same_field_keeps_the_later_clock() {
        let base = json!({"label": "one", "port": 22, "tags": ["a"]});
        let local = json!({"label": "local", "port": 2222, "tags": ["a", "b"]});
        let remote = json!({"label": "remote", "port": 22, "tags": ["a", "c"]});
        let Keep::Merged(raw) =
            choose_plaintext(Some(&bytes(&base)), &bytes(&local), &bytes(&remote), true)
        else {
            panic!("expected a merge");
        };
        let merged: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(merged["label"], "remote");
        assert_eq!(merged["port"], 2222);
        assert_eq!(merged["tags"], json!(["a", "c"]));
    }

    #[test]
    fn an_unchanged_side_is_taken_whole() {
        let base = json!({"label": "one"});
        let local = json!({"label": "one"});
        let remote = json!({"label": "remote"});
        assert_eq!(
            choose_plaintext(Some(&bytes(&base)), &bytes(&local), &bytes(&remote), true),
            Keep::Remote
        );
        assert_eq!(
            choose_plaintext(Some(&bytes(&base)), &bytes(&local), &bytes(&remote), false),
            Keep::Local
        );
    }

    #[test]
    fn without_a_base_the_later_item_wins_whole() {
        let local = json!({"label": "local", "port": 1});
        let remote = json!({"label": "remote", "port": 2});
        assert_eq!(
            choose_plaintext(None, &bytes(&local), &bytes(&remote), false),
            Keep::Local
        );
    }
}
