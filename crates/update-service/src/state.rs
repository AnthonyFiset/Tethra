//! In-memory cache of the upstream manifest bytes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use tokio::sync::{Mutex, RwLock};

use crate::MAX_MANIFEST_BYTES;
use crate::config::Config;
use crate::counts::Counts;
use crate::manifest::{Freshness, UpdateManifest, freshness, parse_manifest};

#[derive(Clone)]
pub struct Cached {
    pub raw: Vec<u8>,
    pub manifest: UpdateManifest,
    fetched_at: Instant,
}

pub struct AppState {
    client: reqwest::Client,
    manifest_url: String,
    ttl: Duration,
    grace: Duration,
    cache: RwLock<Option<Cached>>,
    refresh: Mutex<()>,
    counts: Counts,
    now: Arc<dyn Fn() -> Instant + Send + Sync>,
}

impl AppState {
    pub fn from_config(config: &Config) -> Arc<Self> {
        Self::with_clock(
            config.manifest_url.clone(),
            config.ttl,
            config.grace,
            Duration::from_secs(15),
            Arc::new(Instant::now),
        )
    }

    pub fn with_clock(
        manifest_url: impl Into<String>,
        ttl: Duration,
        grace: Duration,
        timeout: Duration,
        now: Arc<dyn Fn() -> Instant + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            client: http_client(timeout),
            manifest_url: manifest_url.into(),
            ttl,
            grace,
            cache: RwLock::new(None),
            refresh: Mutex::new(()),
            counts: Counts::default(),
            now,
        })
    }

    pub fn counts(&self) -> &Counts {
        &self.counts
    }

    /// Background refresh. The first tick runs immediately so a healthy start
    /// has a manifest before the first client, without refusing to boot when
    /// GitHub is down.
    pub fn spawn_refresh(self: &Arc<Self>) {
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let period = state.ttl.max(Duration::from_secs(1));
            let mut tick = tokio::time::interval(period);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                state.refresh_locked().await;
            }
        });
    }

    /// The cached manifest bytes, refreshing when the copy is not fresh.
    ///
    /// `Err` means the caller should answer 503. A 200 with a body that is not
    /// the updater manifest would stop the desktop client from trying GitHub.
    pub async fn manifest_body(&self) -> Option<Cached> {
        if self.is(Freshness::Fresh).await {
            return self.current().await;
        }
        let _guard = self.refresh.lock().await;
        if self.is(Freshness::Fresh).await {
            return self.current().await;
        }
        if self.fetch_once().await {
            return self.current().await;
        }
        if self.is(Freshness::Stale).await {
            return self.current().await;
        }
        None
    }

    async fn refresh_locked(&self) {
        let _guard = self.refresh.lock().await;
        let _ = self.fetch_once().await;
    }

    async fn is(&self, want: Freshness) -> bool {
        let cache = self.cache.read().await;
        self.classify(cache.as_ref()) == want
    }

    fn classify(&self, cached: Option<&Cached>) -> Freshness {
        freshness(
            cached.map(|cached| (self.now)().saturating_duration_since(cached.fetched_at)),
            self.ttl,
            self.grace,
        )
    }

    async fn current(&self) -> Option<Cached> {
        self.cache.read().await.clone()
    }

    async fn fetch_once(&self) -> bool {
        let response = match self.client.get(&self.manifest_url).send().await {
            Ok(response) => response,
            Err(_) => {
                tracing::warn!(reason = "transport", "manifest_refresh");
                return false;
            }
        };
        let status = response.status();
        if !status.is_success() {
            tracing::warn!(status = status.as_u16(), "manifest_refresh");
            return false;
        }
        let bytes = match read_limited(response).await {
            Ok(bytes) => bytes,
            Err(ReadFail::TooLarge) => {
                tracing::warn!(reason = "too-large", "manifest_refresh");
                return false;
            }
            Err(ReadFail::Transport) => {
                tracing::warn!(reason = "transport", "manifest_refresh");
                return false;
            }
        };
        let Some(manifest) = parse_manifest(&bytes) else {
            tracing::warn!(reason = "not-manifest", "manifest_refresh");
            return false;
        };
        *self.cache.write().await = Some(Cached {
            raw: bytes,
            manifest,
            fetched_at: (self.now)(),
        });
        true
    }
}

fn http_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(concat!("tethra-update-service/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("http client")
}

enum ReadFail {
    Transport,
    TooLarge,
}

async fn read_limited(response: reqwest::Response) -> Result<Vec<u8>, ReadFail> {
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ReadFail::Transport)?;
        if body.len().saturating_add(chunk.len()) > MAX_MANIFEST_BYTES {
            return Err(ReadFail::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
