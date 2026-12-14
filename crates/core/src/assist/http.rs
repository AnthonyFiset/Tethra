//! HTTP Assist providers (Anthropic, OpenAI, OpenAI-compatible).

use async_trait::async_trait;
use futures_util::StreamExt;
use serde_json::{Value, json};

use super::stream::SseParser;

use super::catalog::{self, AuthHeaderKind, ProviderPreset};
use super::{AssistProvider, default_model};
use crate::model::{ApiKey, AssistProviderKind};
use crate::{Error, Result};

fn apply_openai_auth(
    builder: reqwest::RequestBuilder,
    api_key: &str,
    auth: AuthHeaderKind,
) -> reqwest::RequestBuilder {
    if api_key.trim().is_empty() {
        return builder;
    }
    match auth {
        AuthHeaderKind::Bearer => builder.bearer_auth(api_key),
        AuthHeaderKind::ApiKey => builder.header("api-key", api_key),
    }
}

pub fn provider_from_api_key(key: &ApiKey) -> Result<Box<dyn AssistProvider>> {
    let api_key = key.api_key.expose().to_string();
    let saved_model = key.model.clone().filter(|m| !m.trim().is_empty());
    // Azure must not inherit the generic "gpt-4.1-mini" default: that string
    // is sent as the deployment name, and a guess hides a missing deployment.
    let model_for = |base_url: &str| -> String {
        if super::is_azure_base(base_url) {
            saved_model.clone().unwrap_or_default()
        } else {
            saved_model
                .clone()
                .unwrap_or_else(|| default_model(key.provider).to_string())
        }
    };
    Ok(match key.provider {
        AssistProviderKind::Anthropic => {
            if api_key.trim().is_empty() {
                return Err(Error::InvalidArgument("api key is empty".into()));
            }
            let base_url = key
                .base_url
                .clone()
                .unwrap_or_else(|| "https://api.anthropic.com".into());
            Box::new(AnthropicProvider {
                api_key,
                model: model_for(&base_url),
                base_url,
            })
        }
        AssistProviderKind::OpenAi => {
            if api_key.trim().is_empty() {
                return Err(Error::InvalidArgument("api key is empty".into()));
            }
            let base_url = key
                .base_url
                .clone()
                .unwrap_or_else(|| "https://api.openai.com/v1".into());
            let headers = catalog::headers_for_base_url(&base_url);
            let auth = catalog::auth_for_base_url(&base_url);
            Box::new(OpenAiCompatProvider {
                api_key,
                model: model_for(&base_url),
                base_url,
                headers,
                auth,
            })
        }
        AssistProviderKind::OpenAiCompat => {
            let base_url = key
                .base_url
                .clone()
                .filter(|u| !u.trim().is_empty())
                .ok_or_else(|| {
                    Error::InvalidArgument("base URL is required for OpenAI-compatible".into())
                })?;
            let base_url = base_url.trim_end_matches('/').to_string();
            let headers = catalog::headers_for_base_url(&base_url);
            let auth = catalog::auth_for_base_url(&base_url);
            Box::new(OpenAiCompatProvider {
                api_key,
                model: model_for(&base_url),
                base_url,
                headers,
                auth,
            })
        }
    })
}

/// Probe a provider: `GET …/models` (or Anthropic equivalent).
#[derive(Debug, Clone)]
pub struct TestProviderRequest {
    pub provider: AssistProviderKind,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub preset_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TestProviderResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub error: Option<String>,
}

pub async fn test_provider(request: TestProviderRequest) -> TestProviderResult {
    match test_provider_inner(request).await {
        Ok(models) => TestProviderResult {
            ok: true,
            models,
            error: None,
        },
        Err(err) => TestProviderResult {
            ok: false,
            models: Vec::new(),
            error: Some(err.to_string()),
        },
    }
}

async fn test_provider_inner(request: TestProviderRequest) -> Result<Vec<String>> {
    let preset = match request.preset_id.as_deref() {
        Some(id) => catalog::preset_by_id(id)?,
        None => None,
    };
    let requires_key = preset.as_ref().map(|p| p.requires_key).unwrap_or(true);
    let api_key = request.api_key.as_deref().unwrap_or("").trim().to_string();
    if requires_key && api_key.is_empty() {
        return Err(Error::InvalidArgument("api key is required".into()));
    }

    let base_url = request
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(|u| u.trim_end_matches('/').to_string())
        .or_else(|| {
            preset
                .as_ref()
                .map(|p| p.base_url.trim().trim_end_matches('/').to_string())
                .filter(|u| !u.is_empty())
        })
        .ok_or_else(|| Error::InvalidArgument("base URL is required".into()))?;

    let headers = preset
        .as_ref()
        .map(|p| p.headers.clone())
        .unwrap_or_else(|| catalog::headers_for_base_url(&base_url));
    let auth = preset
        .as_ref()
        .map(|p| p.auth_header)
        .unwrap_or_else(|| catalog::auth_for_base_url(&base_url));

    let models_path = preset
        .as_ref()
        .and_then(|p| p.models_endpoint.clone())
        .unwrap_or_else(|| match request.provider {
            AssistProviderKind::Anthropic => "/v1/models".into(),
            AssistProviderKind::OpenAi | AssistProviderKind::OpenAiCompat => "/models".into(),
        });
    let list = super::model_list(&base_url, &models_path)?;
    let client = reqwest::Client::new();
    let mut last_missing: Option<Error> = None;
    for (index, url) in list.urls.iter().enumerate() {
        match fetch_model_list(&client, url, request.provider, &api_key, auth, &headers).await? {
            ListBody::Names(models) => return Ok(with_default(models, &preset)),
            ListBody::Empty if list.empty_first_is_final && index == 0 => {
                return Ok(with_default(Vec::new(), &preset));
            }
            ListBody::Empty => continue,
            ListBody::Missing(err) => {
                last_missing = Some(err);
            }
        }
    }
    Err(last_missing.unwrap_or_else(|| {
        Error::Other("assist test failed: the provider listed no models".into())
    }))
}

enum ListBody {
    Names(Vec<String>),
    Empty,
    Missing(Error),
}

async fn fetch_model_list(
    client: &reqwest::Client,
    url: &str,
    provider: AssistProviderKind,
    api_key: &str,
    auth: AuthHeaderKind,
    headers: &[(String, String)],
) -> Result<ListBody> {
    let mut builder = client.get(url);
    match provider {
        AssistProviderKind::Anthropic => {
            builder = builder
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01");
        }
        AssistProviderKind::OpenAi | AssistProviderKind::OpenAiCompat => {
            builder = apply_openai_auth(builder, api_key, auth);
            for (name, value) in headers {
                builder = builder.header(name, value);
            }
        }
    }
    let response = builder.send().await.map_err(|err| {
        Error::Other(format!(
            "assist test failed: {}",
            scrub(&err.to_string(), api_key)
        ))
    })?;
    let status = response.status();
    let bytes = response.bytes().await.map_err(|err| {
        Error::Other(format!(
            "assist test failed: {}",
            scrub(&err.to_string(), api_key)
        ))
    })?;
    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if status.as_u16() == 404 {
        return Ok(ListBody::Missing(provider_failure(status, &value, api_key)));
    }
    if !status.is_success() {
        return Err(provider_failure(status, &value, api_key));
    }
    if value.is_null() {
        return Err(Error::Other(
            "assist test decode failed: response was not JSON".into(),
        ));
    }
    let models = names_from_model_list(&value);
    if models.is_empty() {
        Ok(ListBody::Empty)
    } else {
        Ok(ListBody::Names(models))
    }
}

fn with_default(mut models: Vec<String>, preset: &Option<ProviderPreset>) -> Vec<String> {
    if models.is_empty()
        && let Some(ProviderPreset {
            default_model: Some(model),
            ..
        }) = preset
    {
        models.push(model.clone());
    }
    models
}

/// Ids from an OpenAI-style `{data:[{id}]}` list or an Azure `{value:[{name}]}` list.
fn names_from_model_list(value: &Value) -> Vec<String> {
    let mut models = Vec::new();
    if let Some(data) = value.get("data").and_then(|v| v.as_array()) {
        for entry in data {
            if skip_failed(entry.get("status").and_then(|v| v.as_str())) {
                continue;
            }
            if let Some(name) = entry
                .get("id")
                .or_else(|| entry.get("name"))
                .and_then(|v| v.as_str())
                .filter(|name| !name.is_empty())
            {
                models.push(name.to_string());
            }
        }
    }
    if let Some(entries) = value.get("value").and_then(|v| v.as_array()) {
        for entry in entries {
            let status = entry
                .pointer("/properties/provisioningState")
                .and_then(|v| v.as_str());
            if skip_failed(status) {
                continue;
            }
            if let Some(name) = entry
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|name| !name.is_empty())
            {
                models.push(name.to_string());
            }
        }
    }
    models.sort();
    models.dedup();
    models
}

fn skip_failed(status: Option<&str>) -> bool {
    matches!(
        status.map(str::to_ascii_lowercase).as_deref(),
        Some("failed" | "canceled" | "cancelled")
    )
}

fn provider_failure(status: reqwest::StatusCode, value: &Value, secret: &str) -> Error {
    let code = value
        .pointer("/error/code")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let message = value
        .pointer("/error/message")
        .and_then(|v| v.as_str())
        .or_else(|| value.pointer("/error").and_then(|v| v.as_str()))
        .unwrap_or("provider error");
    let text = if code.is_empty() {
        format!("assist HTTP {status}: {message}")
    } else {
        format!("assist HTTP {status}: {code}: {message}")
    };
    Error::Other(clip(scrub(&text, secret)))
}

/// The key must not ride along in an error the UI will show.
fn scrub(text: &str, secret: &str) -> String {
    let secret = secret.trim();
    let mut out = if secret.len() >= 4 {
        text.replace(secret, "[redacted]")
    } else {
        text.to_string()
    };
    // A query that still carries a key, from a URL the HTTP client echoed.
    if let Some(start) = out.to_ascii_lowercase().find("api-key=") {
        let value_at = start + "api-key=".len();
        let end = out[value_at..]
            .find(|c: char| c == '&' || c.is_whitespace() || c == '"' || c == '\'')
            .map(|n| value_at + n)
            .unwrap_or(out.len());
        out.replace_range(value_at..end, "[redacted]");
    }
    out
}

fn clip(text: String) -> String {
    let mut chars = text.chars();
    let clipped: String = chars.by_ref().take(300).collect();
    if chars.next().is_some() {
        format!("{clipped}…")
    } else {
        clipped
    }
}

struct AnthropicProvider {
    api_key: String,
    model: String,
    base_url: String,
}

struct OpenAiCompatProvider {
    api_key: String,
    model: String,
    base_url: String,
    headers: Vec<(String, String)>,
    auth: AuthHeaderKind,
}

#[async_trait]
impl AssistProvider for AnthropicProvider {
    async fn complete(&self, system: &str, user: &str) -> Result<String> {
        let url = format!("{}/v1/messages", self.base_url.trim_end_matches('/'));
        let body = json!({
            "model": self.model,
            "max_tokens": 512,
            "system": system,
            "messages": [{ "role": "user", "content": user }],
        });
        let client = reqwest::Client::new();
        let response = client
            .post(url)
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|err| {
                Error::Other(format!(
                    "assist request failed: {}",
                    scrub(&err.to_string(), &self.api_key)
                ))
            })?;
        let status = response.status();
        let value: Value = response.json().await.map_err(|err| {
            Error::Other(format!(
                "assist response decode failed: {}",
                scrub(&err.to_string(), &self.api_key)
            ))
        })?;
        if !status.is_success() {
            return Err(provider_failure(status, &value, &self.api_key));
        }
        extract_anthropic_text(&value)
            .ok_or_else(|| Error::Other("assist response missing text".into()))
    }
}

#[async_trait]
impl AssistProvider for OpenAiCompatProvider {
    async fn complete(&self, system: &str, user: &str) -> Result<String> {
        let chat = super::chat_endpoint(&self.base_url, &self.model)?;
        let body = json!({
            "model": chat.model,
            "temperature": 0,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user },
            ],
        });
        let client = reqwest::Client::new();
        let mut builder = client
            .post(&chat.url)
            .header("content-type", "application/json")
            .json(&body);
        let auth = if chat.azure {
            AuthHeaderKind::ApiKey
        } else {
            self.auth
        };
        builder = apply_openai_auth(builder, &self.api_key, auth);
        for (name, value) in &self.headers {
            builder = builder.header(name, value);
        }
        let response = builder.send().await.map_err(|err| {
            Error::Other(format!(
                "assist request failed: {}",
                scrub(&err.to_string(), &self.api_key)
            ))
        })?;
        let status = response.status();
        let value: Value = response.json().await.map_err(|err| {
            Error::Other(format!(
                "assist response decode failed: {}",
                scrub(&err.to_string(), &self.api_key)
            ))
        })?;
        if !status.is_success() {
            return Err(provider_failure(status, &value, &self.api_key));
        }
        extract_openai_text(&value)
            .ok_or_else(|| Error::Other("assist response missing text".into()))
    }

    async fn complete_stream(
        &self,
        system: &str,
        user: &str,
        on_delta: &(dyn Fn(String) + Send + Sync),
    ) -> Result<String> {
        let chat = super::chat_endpoint(&self.base_url, &self.model)?;
        let body = json!({
            "model": chat.model,
            "temperature": 0,
            "stream": true,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user },
            ],
        });
        let client = reqwest::Client::new();
        let mut builder = client
            .post(&chat.url)
            .header("content-type", "application/json")
            .json(&body);
        let auth = if chat.azure {
            AuthHeaderKind::ApiKey
        } else {
            self.auth
        };
        builder = apply_openai_auth(builder, &self.api_key, auth);
        for (name, value) in &self.headers {
            builder = builder.header(name, value);
        }
        let response = builder.send().await.map_err(|err| {
            Error::Other(format!(
                "assist request failed: {}",
                scrub(&err.to_string(), &self.api_key)
            ))
        })?;
        let status = response.status();
        if !status.is_success() {
            let bytes = response.bytes().await.map_err(|err| {
                Error::Other(format!(
                    "assist response decode failed: {}",
                    scrub(&err.to_string(), &self.api_key)
                ))
            })?;
            let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            return Err(provider_failure(status, &value, &self.api_key));
        }
        let mut parser = SseParser::new();
        let mut all = String::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|err| {
                Error::Other(format!(
                    "assist response failed: {}",
                    scrub(&err.to_string(), &self.api_key)
                ))
            })?;
            let text = String::from_utf8_lossy(&chunk);
            for delta in parser.push(&text) {
                all.push_str(&delta);
                on_delta(delta);
            }
        }
        if let Some(tail) = parser.finish() {
            all.push_str(&tail);
            on_delta(tail);
        }
        if all.trim().is_empty() {
            return Err(Error::Other("assist response missing text".into()));
        }
        Ok(all)
    }
}

fn extract_anthropic_text(value: &Value) -> Option<String> {
    let blocks = value.get("content")?.as_array()?;
    let mut out = String::new();
    for block in blocks {
        if block.get("type").and_then(|t| t.as_str()) == Some("text")
            && let Some(text) = block.get("text").and_then(|t| t.as_str())
        {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(text);
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

fn extract_openai_text(value: &Value) -> Option<String> {
    let content = value
        .pointer("/choices/0/message/content")
        .or_else(|| value.pointer("/choices/0/delta/content"))?;
    text_parts(content)
}

/// A string, or the list of text parts some OpenAI-compatible APIs return.
fn text_parts(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        let text = text.to_string();
        return if text.is_empty() { None } else { Some(text) };
    }
    let parts = content.as_array()?;
    let mut out = String::new();
    for part in parts {
        let text = part
            .as_str()
            .or_else(|| part.get("text").and_then(|v| v.as_str()));
        if let Some(text) = text {
            out.push_str(text);
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openai_text_reads_a_string_or_a_list_of_parts() {
        let string = json!({"choices": [{"message": {"content": "ls -la"}}]});
        assert_eq!(extract_openai_text(&string).as_deref(), Some("ls -la"));
        let parts = json!({
            "choices": [{
                "message": {
                    "content": [
                        {"type": "text", "text": "du -ah "},
                        {"type": "text", "text": "| sort -h | tail -n 10"}
                    ]
                }
            }]
        });
        assert_eq!(
            extract_openai_text(&parts).as_deref(),
            Some("du -ah | sort -h | tail -n 10")
        );
        let empty = json!({"choices": [{"message": {"content": ""}}]});
        assert_eq!(extract_openai_text(&empty), None);
    }

    #[test]
    fn deployment_names_come_from_either_list_shape() {
        let data = json!({
            "data": [
                {"id": "gpt-4.1-mini", "status": "succeeded", "model": "gpt-4.1-mini"},
                {"id": "broken", "status": "failed"}
            ]
        });
        assert_eq!(
            names_from_model_list(&data),
            vec!["gpt-4.1-mini".to_string()]
        );
        let value = json!({
            "value": [
                {"name": "deploy-a", "properties": {"provisioningState": "Succeeded"}}
            ]
        });
        assert_eq!(names_from_model_list(&value), vec!["deploy-a".to_string()]);
    }

    #[test]
    fn errors_do_not_keep_the_api_key() {
        let secret = "sk-test-key-value";
        let text = scrub(
            "assist request failed: https://contoso.openai.azure.com/?api-key=sk-test-key-value",
            secret,
        );
        assert!(!text.contains(secret), "{text}");
        assert!(text.contains("[redacted]"), "{text}");
    }
}
