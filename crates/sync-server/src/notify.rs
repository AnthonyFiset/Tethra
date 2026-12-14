//! A metadata-only "vault changed" signal after a push.
//!
//! With Redis, the signal is a pub/sub message so other replicas can wake their
//! devices. Without Redis, an in-process broadcast does the same for the one
//! server. The bytes a device sees are the cursor and how many items were in
//! the push. Never a vault row.

use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::redis_client::{RedisConn, redact_secrets};

const CHANNEL: &str = "tethra:vault:changed";

/// What a device is told. Nothing else is serialized onto the event stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultChanged {
    pub cursor: String,
    pub item_count: u64,
}

#[derive(Serialize, Deserialize)]
struct BusMessage {
    cursor: String,
    item_count: u64,
    /// Which server published it, so that server does not deliver the echo twice.
    origin: String,
}

pub struct VaultHub {
    local: broadcast::Sender<VaultChanged>,
    redis: Option<RedisConn>,
    origin: String,
}

impl VaultHub {
    pub fn memory() -> Self {
        let (local, _) = broadcast::channel(32);
        Self {
            local,
            redis: None,
            origin: String::new(),
        }
    }

    /// `None` or blank is the in-process hub. A Redis URL that does not connect
    /// is an error, same as the session store.
    pub async fn open(redis_url: Option<&str>) -> Result<Self, String> {
        let Some(url) = redis_url.map(str::trim).filter(|url| !url.is_empty()) else {
            tracing::info!("vault changes: in-process");
            return Ok(Self::memory());
        };
        let redis = RedisConn::connect(url).await?;
        let (local, _) = broadcast::channel(32);
        let origin = new_origin();
        subscribe(url, origin.clone(), local.clone()).await?;
        tracing::info!(
            scheme = redis.scheme(),
            port = redis.port(),
            "vault changes: redis"
        );
        Ok(Self {
            local,
            redis: Some(redis),
            origin,
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<VaultChanged> {
        self.local.subscribe()
    }

    pub async fn publish(&self, event: VaultChanged) -> Result<(), String> {
        let _ = self.local.send(event.clone());
        let Some(redis) = &self.redis else {
            return Ok(());
        };
        let payload = serde_json::to_string(&BusMessage {
            cursor: event.cursor,
            item_count: event.item_count,
            origin: self.origin.clone(),
        })
        .map_err(|err| format!("vault change encode: {err}"))?;
        let mut conn = redis.manager();
        let _: i64 = redis::cmd("PUBLISH")
            .arg(CHANNEL)
            .arg(payload)
            .query_async(&mut conn)
            .await
            .map_err(|err| format!("vault change publish: {}", redact_secrets(&err.to_string())))?;
        Ok(())
    }
}

async fn subscribe(
    url: &str,
    origin: String,
    local: broadcast::Sender<VaultChanged>,
) -> Result<(), String> {
    let client = redis::Client::open(url)
        .map_err(|err| format!("redis url: {}", redact_secrets(&err.to_string())))?;
    let mut pubsub = tokio::time::timeout(Duration::from_secs(10), client.get_async_pubsub())
        .await
        .map_err(|_| "redis subscribe timed out".to_string())?
        .map_err(|err| format!("redis subscribe: {}", redact_secrets(&err.to_string())))?;
    pubsub
        .subscribe(CHANNEL)
        .await
        .map_err(|err| format!("redis subscribe: {}", redact_secrets(&err.to_string())))?;
    tokio::spawn(async move {
        let mut incoming = pubsub.on_message();
        while let Some(message) = incoming.next().await {
            let Ok(payload) = message.get_payload::<String>() else {
                continue;
            };
            let Ok(bus) = serde_json::from_str::<BusMessage>(&payload) else {
                continue;
            };
            if bus.origin == origin {
                continue;
            }
            let _ = local.send(VaultChanged {
                cursor: bus.cursor,
                item_count: bus.item_count,
            });
        }
    });
    Ok(())
}

fn new_origin() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn memory_publish_wakes_a_subscriber_once() {
        let hub = VaultHub::memory();
        let mut rx = hub.subscribe();
        hub.publish(VaultChanged {
            cursor: "4".into(),
            item_count: 1,
        })
        .await
        .unwrap();
        let event = rx.recv().await.unwrap();
        assert_eq!(event.cursor, "4");
        assert_eq!(event.item_count, 1);
        let shown = serde_json::to_string(&event).unwrap();
        assert_eq!(shown, r#"{"cursor":"4","item_count":1}"#);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), rx.recv())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn redis_publish_reaches_another_hub_once() {
        let Some(url) = crate::redis_client::test_redis_url() else {
            return;
        };
        let publisher = VaultHub::open(Some(&url)).await.unwrap();
        let peer = VaultHub::open(Some(&url)).await.unwrap();
        let mut peer_rx = peer.subscribe();
        let mut own_rx = publisher.subscribe();
        let event = VaultChanged {
            cursor: "9".into(),
            item_count: 2,
        };
        // The peer's subscription is a task. Give it a moment, then retry.
        let mut delivered = None;
        for _ in 0..10 {
            publisher.publish(event.clone()).await.unwrap();
            if let Ok(Ok(got)) =
                tokio::time::timeout(Duration::from_millis(200), peer_rx.recv()).await
            {
                delivered = Some(got);
                break;
            }
        }
        let delivered = delivered.expect("peer did not see the vault change");
        assert_eq!(delivered, event);
        while own_rx.try_recv().is_ok() {}
        publisher.publish(event.clone()).await.unwrap();
        assert_eq!(own_rx.recv().await.unwrap(), event);
        assert!(
            tokio::time::timeout(Duration::from_millis(400), own_rx.recv())
                .await
                .is_err(),
            "the publisher delivered its own redis echo"
        );
    }
}
