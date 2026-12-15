//! Client for the sync server's built-in Assist proxy.
//!
//! The request has no system prompt and no message list. The server writes
//! those. Secrets are stripped here again before the bytes leave the device.

use std::time::Duration;

use futures_util::StreamExt;
use serde_json::json;

use super::AssistContext;
use super::AssistMode;
use super::stream::SseParser;
use crate::sync::HttpBackend;
use crate::{Error, Result};

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const STREAM_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuiltinProbe {
    Available,
    Unconfigured,
    Offline,
    Unauthorized,
    RateLimited { retry_after_secs: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuiltinFailure {
    NotSignedIn,
    Unconfigured,
    Offline,
    RateLimited { retry_after_secs: u64 },
    Upstream,
    Empty,
}

impl BuiltinFailure {
    /// Stable text the desktop shows and the UI tests parse.
    pub fn ipc_message(&self) -> String {
        match self {
            Self::NotSignedIn => "builtin:unauthorized".into(),
            Self::Unconfigured => "builtin:unconfigured".into(),
            Self::Offline => "builtin:offline".into(),
            Self::RateLimited { retry_after_secs } => {
                format!("builtin:rate_limited:{retry_after_secs}")
            }
            Self::Upstream => "builtin:upstream".into(),
            Self::Empty => "builtin:empty".into(),
        }
    }
}

/// JSON for `POST /v1/assist`. There is no `system` or `messages` field.
pub fn request_body(mode: AssistMode, prompt: &str, ctx: &AssistContext) -> Result<Vec<u8>> {
    let mode = match mode {
        AssistMode::Propose => "command",
        AssistMode::Explain => "explain",
        AssistMode::Fix => "fix",
    };
    let tail = if ctx.include_output {
        clean(&ctx.transcript_tail)
    } else {
        String::new()
    };
    let body = json!({
        "mode": mode,
        "prompt": clean(prompt),
        "context": {
            "shell": clean_opt(ctx.shell.as_deref()),
            "os": clean_opt(ctx.os.as_deref()),
            "cwd": clean_opt(ctx.cwd.as_deref()),
            "hostLabel": clean(&ctx.host_label),
            "isLocal": ctx.is_local,
            "includeOutput": ctx.include_output,
            "transcriptTail": tail,
            "lastCommand": clean_opt(ctx.last_command.as_deref()),
            "lastExitCode": ctx.last_exit_code,
            "selection": clean_opt(ctx.selection.as_deref()),
        }
    });
    serde_json::to_vec(&body).map_err(|error| Error::Sync(format!("assist body: {error}")))
}

fn clean(text: &str) -> String {
    super::redact_secrets(text)
}

fn clean_opt(text: Option<&str>) -> String {
    text.map(clean).unwrap_or_default()
}

pub async fn probe(http: &HttpBackend) -> BuiltinProbe {
    if !http.has_credential().await {
        return BuiltinProbe::Unauthorized;
    }
    let response = match http
        .open_authed("GET", "/v1/assist", None, PROBE_TIMEOUT)
        .await
    {
        Ok(response) => response,
        Err(_) => return BuiltinProbe::Offline,
    };
    classify_status(response.status().as_u16(), retry_after(&response))
}

pub async fn complete(
    http: &HttpBackend,
    mode: AssistMode,
    prompt: &str,
    ctx: &AssistContext,
    on_delta: &(dyn Fn(String) + Send + Sync),
) -> std::result::Result<String, BuiltinFailure> {
    if !http.has_credential().await {
        return Err(BuiltinFailure::NotSignedIn);
    }
    let body = request_body(mode, prompt, ctx).map_err(|_| BuiltinFailure::Upstream)?;
    let response = match http
        .open_authed("POST", "/v1/assist", Some(body), STREAM_TIMEOUT)
        .await
    {
        Ok(response) => response,
        Err(_) => return Err(BuiltinFailure::Offline),
    };
    let status = response.status().as_u16();
    if status == 401 {
        return Err(BuiltinFailure::NotSignedIn);
    }
    if status != 200 {
        return Err(failure_from_status(status, retry_after(&response)));
    }
    let mut parser = SseParser::new();
    let mut all = String::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            break;
        };
        let text = String::from_utf8_lossy(&chunk);
        for piece in parser.push(&text) {
            all.push_str(&piece);
            on_delta(piece);
        }
    }
    if let Some(piece) = parser.finish() {
        all.push_str(&piece);
        on_delta(piece);
    }
    if all.trim().is_empty() {
        return Err(BuiltinFailure::Empty);
    }
    Ok(all)
}

fn classify_status(status: u16, retry_after_secs: u64) -> BuiltinProbe {
    match status {
        200 => BuiltinProbe::Available,
        401 => BuiltinProbe::Unauthorized,
        429 => BuiltinProbe::RateLimited { retry_after_secs },
        503 => BuiltinProbe::Unconfigured,
        _ => BuiltinProbe::Offline,
    }
}

fn failure_from_status(status: u16, retry_after_secs: u64) -> BuiltinFailure {
    match status {
        401 => BuiltinFailure::NotSignedIn,
        429 => BuiltinFailure::RateLimited { retry_after_secs },
        503 => BuiltinFailure::Unconfigured,
        _ => BuiltinFailure::Upstream,
    }
}

fn retry_after(response: &reqwest::Response) -> u64 {
    response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_builtin_body_has_no_system_prompt_and_strips_secrets() {
        let ctx = AssistContext {
            cwd: Some("/home/me".into()),
            host_label: "laptop".into(),
            is_local: true,
            shell: Some("zsh".into()),
            os: Some("linux".into()),
            transcript_tail: "export API_KEY=sk-abcdefghijklmnopqrstuvwxyz".into(),
            include_output: true,
            last_command: None,
            last_exit_code: None,
            selection: None,
        };
        let bytes = request_body(AssistMode::Propose, "list the big files", &ctx).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(value.get("system").is_none());
        assert!(value.get("messages").is_none());
        assert_eq!(value["mode"], "command");
        assert_eq!(value["prompt"], "list the big files");
        let rendered = String::from_utf8(bytes).unwrap();
        assert!(
            !rendered.contains("sk-abcdefghijklmnopqrstuvwxyz"),
            "{rendered}"
        );
        assert!(rendered.contains("[redacted]"), "{rendered}");
    }

    #[test]
    fn output_the_user_did_not_ask_to_include_is_left_out() {
        let ctx = AssistContext {
            transcript_tail: "secret-looking output".into(),
            include_output: false,
            ..AssistContext::default()
        };
        let bytes = request_body(AssistMode::Explain, "what is this", &ctx).unwrap();
        let rendered = String::from_utf8(bytes).unwrap();
        assert!(!rendered.contains("secret-looking output"), "{rendered}");
    }

    fn legacy_backend(url: String) -> HttpBackend {
        HttpBackend::new(url, Some("shared-token".into()))
    }

    async fn serve(status: &str, extra_headers: &str, body: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let status = status.to_string();
        let extra_headers = extra_headers.to_string();
        let body = body.to_string();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(response.as_bytes()).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn a_missing_upstream_is_unconfigured_and_a_live_one_is_available() {
        let url = serve(
            "503 Service Unavailable",
            "Content-Type: application/json\r\n",
            r#"{"available":false}"#,
        )
        .await;
        let saw = probe(&legacy_backend(url)).await;
        assert_eq!(saw, BuiltinProbe::Unconfigured);

        let url = serve(
            "200 OK",
            "Content-Type: application/json\r\n",
            r#"{"available":true}"#,
        )
        .await;
        let saw = probe(&legacy_backend(url)).await;
        assert_eq!(saw, BuiltinProbe::Available);
    }

    #[tokio::test]
    async fn a_stream_is_assembled_and_a_limit_is_reported() {
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ls\"}}]}\n\ndata: [DONE]\n\n";
        let url = serve("200 OK", "Content-Type: text/event-stream\r\n", sse).await;
        let pieces = std::sync::Mutex::new(Vec::new());
        let text = complete(
            &legacy_backend(url),
            AssistMode::Propose,
            "list",
            &AssistContext::default(),
            &|piece| pieces.lock().unwrap().push(piece),
        )
        .await
        .unwrap();
        assert_eq!(text, "ls");
        assert_eq!(pieces.lock().unwrap().clone(), vec!["ls".to_string()]);

        let url = serve(
            "429 Too Many Requests",
            "Retry-After: 17\r\nContent-Type: application/json\r\n",
            r#"{"error":"rate_limited"}"#,
        )
        .await;
        let error = complete(
            &legacy_backend(url),
            AssistMode::Propose,
            "list",
            &AssistContext::default(),
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            BuiltinFailure::RateLimited {
                retry_after_secs: 17
            }
        );
        assert_eq!(error.ipc_message(), "builtin:rate_limited:17");
    }

    #[tokio::test]
    async fn an_unreachable_server_is_offline() {
        let http = legacy_backend("http://127.0.0.1:1".into());
        let saw = probe(&http).await;
        assert_eq!(saw, BuiltinProbe::Offline);
    }
}
