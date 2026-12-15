//! Turn a saved provider URL into the chat and model-list URLs Assist calls.
//!
//! Azure OpenAI is not `api.openai.com` with a different host. The portal
//! shows a resource endpoint (`https://RESOURCE.openai.azure.com/`) and a
//! separate deployment name. Chat is
//! `POST {endpoint}/openai/v1/chat/completions` with that name in `model`,
//! or the older
//! `POST {endpoint}/openai/deployments/{name}/chat/completions?api-version=…`.
//! A `{resource}` placeholder is refused: it is a hint for the form, not a URL.
//! The key belongs in the vault field, never in the URL.

use crate::{Error, Result};

/// Data-plane version for the deployments API. The `/openai/v1` path does not use it.
pub const AZURE_API_VERSION: &str = "2024-10-21";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatEndpoint {
    pub url: String,
    /// JSON `model` field. On Azure this is the deployment name.
    pub model: String,
    pub azure: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelList {
    /// Tried in order. A 404 falls through; the first other HTTP outcome stands.
    pub urls: Vec<String>,
    /// A 200 from `urls[0]` is the answer even when it lists nothing.
    /// The next URL is a model catalog, and those names are not deployments.
    pub empty_first_is_final: bool,
}

#[derive(Debug, Clone)]
struct BaseUrl {
    origin: String,
    path: String,
    query: Option<String>,
    azure: bool,
}

/// Whether `base_url` is an Azure OpenAI or Foundry data-plane host.
pub fn is_azure_base(base_url: &str) -> bool {
    parse_base(base_url).is_ok_and(|url| url.azure)
}

/// Chat Completions URL for `base_url` and `model` (the deployment name on Azure).
pub fn chat_endpoint(base_url: &str, model: &str) -> Result<ChatEndpoint> {
    let url = parse_base(base_url)?;
    let model = model.trim();
    if url.azure {
        let deployment = if !model.is_empty() {
            model.to_string()
        } else if let Some(name) = deployment_name(&url.path) {
            name.to_string()
        } else {
            return Err(Error::InvalidArgument(
                "Azure OpenAI needs the deployment name (the name you gave the model in the portal, not the resource name)".into(),
            ));
        };
        let chat = if deployment_name(&url.path).is_some() {
            format!(
                "{}/openai/deployments/{deployment}/chat/completions?{}",
                url.origin,
                api_version_query(url.query.as_deref())
            )
        } else {
            format!("{}/openai/v1/chat/completions", url.origin)
        };
        return Ok(ChatEndpoint {
            url: chat,
            model: deployment,
            azure: true,
        });
    }
    if model.is_empty() {
        return Err(Error::InvalidArgument("a model name is required".into()));
    }
    let path = url.path.trim_end_matches('/');
    let chat = if path.ends_with("/chat/completions") {
        format!("{}{path}", url.origin)
    } else if path.is_empty() {
        format!("{}/chat/completions", url.origin)
    } else {
        format!("{}{path}/chat/completions", url.origin)
    };
    Ok(ChatEndpoint {
        url: chat,
        model: model.to_string(),
        azure: false,
    })
}

/// Where Test asks which models or deployments exist.
pub fn model_list(base_url: &str, models_path: &str) -> Result<ModelList> {
    let url = parse_base(base_url)?;
    if url.azure {
        let version = api_version_query(None);
        return Ok(ModelList {
            urls: vec![
                format!("{}/openai/deployments?{version}", url.origin),
                format!("{}/openai/v1/models", url.origin),
            ],
            empty_first_is_final: true,
        });
    }
    Ok(ModelList {
        urls: vec![join_path(&url.origin, &url.path, models_path)],
        empty_first_is_final: false,
    })
}

fn api_version_query(existing: Option<&str>) -> String {
    if let Some(query) = existing {
        for pair in query.split('&') {
            let mut parts = pair.splitn(2, '=');
            let name = parts.next().unwrap_or("");
            let value = parts.next().unwrap_or("");
            if name.eq_ignore_ascii_case("api-version") && !value.is_empty() {
                return format!("api-version={value}");
            }
        }
    }
    format!("api-version={AZURE_API_VERSION}")
}

/// Deployment name in `/openai/deployments/{name}`, when the path has one.
fn deployment_name(path: &str) -> Option<&str> {
    const MARK: &str = "/openai/deployments/";
    let lower = path.to_ascii_lowercase();
    let at = lower.find(MARK)?;
    let rest = &path[at + MARK.len()..];
    let name = rest.split('/').next().unwrap_or("").trim();
    if name.is_empty() || name.eq_ignore_ascii_case("chat") {
        None
    } else {
        Some(name)
    }
}

fn join_path(origin: &str, base_path: &str, endpoint: &str) -> String {
    let base = base_path.trim_end_matches('/');
    if endpoint.starts_with('/') {
        if base.ends_with(endpoint) {
            format!("{origin}{base}")
        } else {
            format!("{origin}{base}{endpoint}")
        }
    } else if endpoint.is_empty() {
        format!("{origin}{base}")
    } else {
        format!("{origin}{base}/{endpoint}")
    }
}

fn parse_base(raw: &str) -> Result<BaseUrl> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(Error::InvalidArgument("base URL is required".into()));
    }
    if raw.contains('{') || raw.contains('}') {
        return Err(Error::InvalidArgument(
            "replace the {resource} placeholder with your Azure OpenAI resource name".into(),
        ));
    }
    let (scheme, rest) = if let Some(rest) = raw.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = raw.strip_prefix("http://") {
        ("http", rest)
    } else {
        return Err(Error::InvalidArgument(
            "provider URL must start with https:// or http://".into(),
        ));
    };
    if rest.is_empty() {
        return Err(Error::InvalidArgument(
            "provider URL is missing a host".into(),
        ));
    }
    let (authority_and_path, query) = match rest.split_once('?') {
        Some((left, right)) => (left, Some(right)),
        None => (rest, None),
    };
    if query.is_some_and(query_has_secret) {
        return Err(Error::InvalidArgument(
            "put the API key in the key field, not in the URL".into(),
        ));
    }
    let (authority, path) = match authority_and_path.find('/') {
        Some(at) => (&authority_and_path[..at], &authority_and_path[at..]),
        None => (authority_and_path, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(Error::InvalidArgument(
            "provider URL must be a host, without a username or password".into(),
        ));
    }
    let host = hostname(authority);
    if host.is_empty() {
        return Err(Error::InvalidArgument(
            "provider URL is missing a host".into(),
        ));
    }
    let azure = is_azure_host(host);
    Ok(BaseUrl {
        origin: format!("{scheme}://{authority}"),
        path: path.trim_end_matches('/').to_string(),
        query: query.map(str::to_string),
        azure,
    })
}

fn query_has_secret(query: &str) -> bool {
    query.split('&').any(|pair| {
        let name = pair.split('=').next().unwrap_or("");
        matches!(
            name.to_ascii_lowercase().as_str(),
            "api-key" | "api_key" | "apikey" | "key" | "subscription-key" | "access_token"
        )
    })
}

fn hostname(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        return rest.split(']').next().unwrap_or("");
    }
    authority.split(':').next().unwrap_or("")
}

fn is_azure_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host.ends_with(".openai.azure.com")
        || host.ends_with(".cognitiveservices.azure.com")
        || host.ends_with(".services.ai.azure.com")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openai_chat_stays_on_the_v1_path() {
        let chat = chat_endpoint("https://api.openai.com/v1", "gpt-4.1-mini").unwrap();
        assert_eq!(chat.url, "https://api.openai.com/v1/chat/completions");
        assert_eq!(chat.model, "gpt-4.1-mini");
        assert!(!chat.azure);
    }

    #[test]
    fn a_full_chat_url_is_not_doubled() {
        let chat = chat_endpoint("http://127.0.0.1:11434/v1/chat/completions", "llama3.2").unwrap();
        assert_eq!(chat.url, "http://127.0.0.1:11434/v1/chat/completions");
    }

    #[test]
    fn portal_endpoint_plus_deployment_uses_the_v1_api() {
        let chat = chat_endpoint("https://contoso.openai.azure.com/", "gpt-4.1-mini").unwrap();
        assert_eq!(
            chat.url,
            "https://contoso.openai.azure.com/openai/v1/chat/completions"
        );
        assert_eq!(chat.model, "gpt-4.1-mini");
        assert!(chat.azure);
        assert!(is_azure_base("https://contoso.cognitiveservices.azure.com"));
        assert!(is_azure_base(
            "https://contoso.services.ai.azure.com/openai/v1"
        ));
    }

    #[test]
    fn a_v1_base_is_not_given_a_second_openai_prefix() {
        let chat =
            chat_endpoint("https://contoso.openai.azure.com/openai/v1/", "deploy-a").unwrap();
        assert_eq!(
            chat.url,
            "https://contoso.openai.azure.com/openai/v1/chat/completions"
        );
        assert_eq!(chat.model, "deploy-a");
    }

    #[test]
    fn a_classic_deployment_url_keeps_its_api_version() {
        let chat = chat_endpoint(
            "https://contoso.openai.azure.com/openai/deployments/old-name/chat/completions?api-version=2024-02-01",
            "gpt-4.1-mini",
        )
        .unwrap();
        assert_eq!(
            chat.url,
            "https://contoso.openai.azure.com/openai/deployments/gpt-4.1-mini/chat/completions?api-version=2024-02-01"
        );
        let from_path = chat_endpoint(
            "https://contoso.openai.azure.com/openai/deployments/gpt-4.1-mini",
            "",
        )
        .unwrap();
        assert!(
            from_path
                .url
                .contains("/deployments/gpt-4.1-mini/chat/completions?")
        );
        assert!(from_path.url.contains("api-version=2024-10-21"));
    }

    #[test]
    fn azure_without_a_deployment_name_is_refused() {
        let err = chat_endpoint("https://contoso.openai.azure.com", "").unwrap_err();
        assert!(err.to_string().contains("deployment name"), "{err}");
    }

    #[test]
    fn a_placeholder_or_a_key_in_the_url_is_refused() {
        let placeholder = chat_endpoint(
            "https://{resource}.openai.azure.com/openai/v1",
            "gpt-4.1-mini",
        )
        .unwrap_err();
        assert!(
            placeholder.to_string().contains("placeholder"),
            "{placeholder}"
        );
        let keyed = chat_endpoint(
            "https://contoso.openai.azure.com/?api-key=secret-value",
            "gpt-4.1-mini",
        )
        .unwrap_err();
        assert!(keyed.to_string().contains("key field"), "{keyed}");
        assert!(!keyed.to_string().contains("secret-value"));
    }

    #[test]
    fn azure_test_lists_deployments_before_the_model_catalog() {
        let list = model_list("https://contoso.openai.azure.com", "/models").unwrap();
        assert_eq!(
            list.urls,
            vec![
                "https://contoso.openai.azure.com/openai/deployments?api-version=2024-10-21"
                    .to_string(),
                "https://contoso.openai.azure.com/openai/v1/models".to_string(),
            ]
        );
        assert!(list.empty_first_is_final);
        let openai = model_list("https://api.openai.com/v1", "/models").unwrap();
        assert_eq!(
            openai.urls,
            vec!["https://api.openai.com/v1/models".to_string()]
        );
        let anthropic = model_list("https://api.anthropic.com", "/v1/models").unwrap();
        assert_eq!(
            anthropic.urls,
            vec!["https://api.anthropic.com/v1/models".to_string()]
        );
    }
}
