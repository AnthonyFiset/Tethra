//! HTTP routes. No request logger: the only lines a request produces are the
//! anonymous counters in [`crate::counts`].

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use crate::manifest::{
    asset_redirect, platform_key, valid_platform_key, valid_target_or_arch, valid_version,
};
use crate::state::{AppState, Cached};

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/latest.json", get(latest_json))
        .route(
            "/updates/{target}/{arch}/{current_version}",
            get(check_update),
        )
        .route("/download/{platform}", get(download))
        .with_state(state)
}

async fn healthz() -> &'static str {
    "ok\n"
}

async fn latest_json(State(state): State<Arc<AppState>>) -> Response {
    let Some(cached) = state.manifest_body().await else {
        return unavailable();
    };
    state
        .counts()
        .record("manifest", "", &cached.manifest.version);
    json_bytes(cached.raw)
}

async fn check_update(
    State(state): State<Arc<AppState>>,
    Path((target, arch, current_version)): Path<(String, String, String)>,
) -> Response {
    if !valid_target_or_arch(&target)
        || !valid_target_or_arch(&arch)
        || !valid_version(&current_version)
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(cached) = state.manifest_body().await else {
        return unavailable();
    };
    state
        .counts()
        .record("check", &platform_key(&target, &arch), &current_version);
    json_bytes(cached.raw)
}

async fn download(State(state): State<Arc<AppState>>, Path(platform): Path<String>) -> Response {
    if !valid_platform_key(&platform) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(cached) = state.manifest_body().await else {
        return unavailable();
    };
    let Some(location) = redirect_location(&cached, &platform) else {
        let known = cached.manifest.platforms.contains_key(&platform);
        return if known {
            StatusCode::BAD_GATEWAY.into_response()
        } else {
            StatusCode::NOT_FOUND.into_response()
        };
    };
    state
        .counts()
        .record("download", &platform, &cached.manifest.version);
    Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, location)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn redirect_location(cached: &Cached, platform: &str) -> Option<String> {
    let entry = cached.manifest.platforms.get(platform)?;
    asset_redirect(&entry.url)
}

fn json_bytes(body: Vec<u8>) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn unavailable() -> Response {
    StatusCode::SERVICE_UNAVAILABLE.into_response()
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU16, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use axum::Router;
    use axum::body::Body;
    use axum::extract::State;
    use axum::http::{Request, StatusCode, header};
    use axum::routing::get;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;
    use crate::counts::CountKey;

    const TTL: Duration = Duration::from_secs(60);
    const GRACE: Duration = Duration::from_secs(900);

    fn sample() -> Vec<u8> {
        br#"{"version":"0.6.0","notes":"","pub_date":"2026-12-14T05:26:53.631Z","platforms":{"darwin-aarch64":{"signature":"SIG_DARWIN","url":"https://github.com/AnthonyFiset/Tethra/releases/download/v0.6.0/Tethra_aarch64.app.tar.gz"},"windows-x86_64-nsis":{"signature":"SIG_WINDOWS","url":"https://github.com/AnthonyFiset/Tethra/releases/download/v0.6.0/Tethra_0.6.0_x64-setup.exe"}},"extra":true}"#.to_vec()
    }

    struct Origin {
        status: AtomicU16,
        body: Mutex<Vec<u8>>,
    }

    async fn spawn_origin(body: Vec<u8>) -> (String, Arc<Origin>) {
        let origin = Arc::new(Origin {
            status: AtomicU16::new(200),
            body: Mutex::new(body),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = Arc::clone(&origin);
        tokio::spawn(async move {
            let app = Router::new()
                .route(
                    "/latest.json",
                    get(|State(state): State<Arc<Origin>>| async move {
                        let status = StatusCode::from_u16(state.status.load(Ordering::Relaxed))
                            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                        let body = state
                            .body
                            .lock()
                            .unwrap_or_else(|poison| poison.into_inner())
                            .clone();
                        (status, body)
                    }),
                )
                .with_state(state);
            let _ = axum::serve(listener, app).await;
        });
        for _ in 0..50 {
            if tokio::net::TcpStream::connect(addr).await.is_ok() {
                return (format!("http://{addr}/latest.json"), origin);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("origin did not accept connections");
    }

    fn state_at(url: String, offset: Arc<std::sync::atomic::AtomicU64>) -> Arc<AppState> {
        let start = Instant::now();
        AppState::with_clock(
            url,
            TTL,
            GRACE,
            Duration::from_secs(2),
            Arc::new(move || start + Duration::from_secs(offset.load(Ordering::Relaxed))),
        )
    }

    async fn call(app: &Router, uri: &str) -> axum::http::Response<Body> {
        app.clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    async fn bytes(response: axum::http::Response<Body>) -> Vec<u8> {
        response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec()
    }

    #[tokio::test]
    async fn signatures_and_urls_pass_through_untouched() {
        let raw = sample();
        let (url, _) = spawn_origin(raw.clone()).await;
        let state = state_at(url, Arc::new(std::sync::atomic::AtomicU64::new(0)));
        let app = router(Arc::clone(&state));

        let response = call(&app, "/latest.json").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(bytes(response).await, raw);
        assert!(raw.windows(10).any(|window| window == b"SIG_DARWIN"));

        let response = call(&app, "/updates/darwin/aarch64/0.5.1").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(bytes(response).await, raw);

        let response = call(&app, "/download/darwin-aarch64").await;
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(
            response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok()),
            Some(
                "https://github.com/AnthonyFiset/Tethra/releases/download/v0.6.0/Tethra_aarch64.app.tar.gz"
            )
        );

        let snap = state.counts().snapshot();
        assert_eq!(
            snap[&CountKey {
                kind: "check",
                platform: "darwin-aarch64".into(),
                version: "0.5.1".into(),
            }],
            1
        );
        assert_eq!(
            snap[&CountKey {
                kind: "download",
                platform: "darwin-aarch64".into(),
                version: "0.6.0".into(),
            }],
            1
        );
    }

    #[tokio::test]
    async fn healthz_is_ok_and_a_missing_manifest_is_503() {
        let state = state_at(
            "http://127.0.0.1:1/latest.json".into(),
            Arc::new(std::sync::atomic::AtomicU64::new(0)),
        );
        let app = router(state);
        let health = call(&app, "/healthz").await;
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(bytes(health).await, b"ok\n");
        let missing = call(&app, "/latest.json").await;
        assert_eq!(missing.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn html_is_not_served_as_a_manifest() {
        let (url, _) = spawn_origin(b"<html>hello</html>".to_vec()).await;
        let state = state_at(url, Arc::new(std::sync::atomic::AtomicU64::new(0)));
        let app = router(Arc::clone(&state));
        let response = call(&app, "/latest.json").await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(state.counts().snapshot().is_empty());
    }

    #[tokio::test]
    async fn stale_copy_is_kept_until_grace_ends() {
        let raw = sample();
        let (url, origin) = spawn_origin(raw.clone()).await;
        let offset = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let state = state_at(url, Arc::clone(&offset));
        let app = router(state);

        let first = call(&app, "/latest.json").await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(bytes(first).await, raw);

        origin.status.store(500, Ordering::Relaxed);
        offset.store(61, Ordering::Relaxed);
        let stale = call(&app, "/latest.json").await;
        assert_eq!(stale.status(), StatusCode::OK);
        assert_eq!(bytes(stale).await, raw);

        offset.store(961, Ordering::Relaxed);
        let expired = call(&app, "/latest.json").await;
        assert_eq!(expired.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn download_rejects_unknown_and_non_github_targets() {
        let raw = br#"{"version":"0.6.0","platforms":{"linux-x86_64":{"signature":"SIG","url":"https://evil.example/Tethra.AppImage"}}}"#;
        let (url, _) = spawn_origin(raw.to_vec()).await;
        let state = state_at(url, Arc::new(std::sync::atomic::AtomicU64::new(0)));
        let app = router(Arc::clone(&state));

        assert_eq!(
            call(&app, "/download/linux-x86_64").await.status(),
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(
            call(&app, "/download/darwin-aarch64").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            call(&app, "/download/..").await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(&app, "/updates/darwin/aarch64/not%20a%20version")
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert!(state.counts().snapshot().is_empty());
    }
}
