//! Self-update from GitHub Releases (`latest.json`).
//!
//! A compile-time `TETHRA_UPDATES_ENDPOINT`, https only, is tried first and
//! GitHub stays the fallback. When that variable is unset or empty, the
//! endpoint list is GitHub only, the same list v0.6.0 was built with.
//!
//! Payloads are minisign-verified by `tauri-plugin-updater` against
//! `plugins.updater.pubkey`. This module does not set a public key and does
//! not replace `download_and_install`.

use serde::Serialize;
use tauri::State;
use tauri_plugin_updater::UpdaterExt;
use ts_rs::TS;

use crate::AppState;

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct UpdateInfoDto {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

/// GitHub Releases manifest. v0.6.0 polls this URL and no other.
pub const GITHUB_LATEST_JSON: &str =
    "https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json";

/// Endpoints in the order the updater tries them.
///
/// `None`, empty, or the GitHub URL itself is GitHub only. Any other value is
/// tried first, then GitHub.
pub fn updater_endpoints(service: Option<&str>) -> Vec<String> {
    let service = service.map(str::trim).filter(|value| !value.is_empty());
    match service {
        Some(url) if url != GITHUB_LATEST_JSON => {
            vec![url.to_string(), GITHUB_LATEST_JSON.to_string()]
        }
        _ => vec![GITHUB_LATEST_JSON.to_string()],
    }
}

/// `None` means keep `tauri.conf.json`, which lists GitHub only.
/// An empty value and any endpoint that is not https are ignored.
pub fn endpoint_override(raw: Option<&str>) -> Option<Vec<String>> {
    let raw = raw.map(str::trim).filter(|value| !value.is_empty())?;
    if !raw.starts_with("https://") {
        return None;
    }
    Some(updater_endpoints(Some(raw)))
}

fn build_updater(app: &tauri::AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let mut builder = app.updater_builder();
    // Pubkey stays the one in tauri.conf.json. An https build-time URL is
    // inserted ahead of GitHub. Unset leaves the config list, which is GitHub.
    if let Some(urls) = endpoint_override(option_env!("TETHRA_UPDATES_ENDPOINT"))
        && let Ok(parsed) = urls
            .iter()
            .map(|url| url::Url::parse(url))
            .collect::<Result<Vec<_>, _>>()
    {
        builder = builder
            .endpoints(parsed)
            .map_err(|error| error.to_string())?;
    }
    builder.build().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_check(
    app: tauri::AppHandle,
    _state: State<'_, AppState>,
) -> Result<UpdateInfoDto, String> {
    let current_version = app.package_info().version.to_string();

    // Dev / `tauri dev` builds must not prompt to install a release.
    if cfg!(debug_assertions) {
        return Ok(UpdateInfoDto {
            available: false,
            current_version,
            version: None,
            notes: None,
            pub_date: None,
        });
    }

    let updater = build_updater(&app)?;

    match updater.check().await.map_err(|e| e.to_string())? {
        Some(update) => Ok(UpdateInfoDto {
            available: true,
            current_version,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
            pub_date: update.date.map(|d| d.to_string()),
        }),
        None => Ok(UpdateInfoDto {
            available: false,
            current_version,
            version: None,
            notes: None,
            pub_date: None,
        }),
    }
}

/// Download, install, and restart. Returns only on failure.
#[tauri::command]
pub async fn update_install(
    app: tauri::AppHandle,
    _state: State<'_, AppState>,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("updates are disabled in development builds".into());
    }

    let updater = build_updater(&app)?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "already up to date".to_string())?;

    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::{GITHUB_LATEST_JSON, endpoint_override, updater_endpoints};

    const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IERBRjBGRTY4MDU4RDRFRjIKUldUeVRvMEZhUDd3MmdvREZydThBUXhDaVJsTnZrMFFTcm92VGxhK3gxMWJDQ014S3hraHZQdUwK";

    #[test]
    fn unset_endpoint_is_github_only() {
        let github = vec![GITHUB_LATEST_JSON.to_string()];
        assert_eq!(updater_endpoints(None), github);
        assert_eq!(updater_endpoints(Some("")), github);
        assert_eq!(updater_endpoints(Some("  ")), github);
        assert_eq!(updater_endpoints(Some(GITHUB_LATEST_JSON)), github);
        let custom = updater_endpoints(Some(
            "  https://updates.example.com/updates/{{target}}/{{arch}}/{{current_version}}  ",
        ));
        assert_eq!(
            custom,
            vec![
                "https://updates.example.com/updates/{{target}}/{{arch}}/{{current_version}}"
                    .to_string(),
                GITHUB_LATEST_JSON.to_string(),
            ]
        );
        assert!(endpoint_override(None).is_none());
        assert!(endpoint_override(Some("  ")).is_none());
        assert!(endpoint_override(Some("http://updates.example.com/latest.json")).is_none());
        let over = endpoint_override(Some("https://updates.example.com/latest.json")).unwrap();
        assert_eq!(over[0], "https://updates.example.com/latest.json");
        assert_eq!(over[1], GITHUB_LATEST_JSON);
    }

    #[test]
    fn config_keeps_the_minisign_pubkey_and_the_github_fallback() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &config["plugins"]["updater"];
        assert_eq!(updater["pubkey"].as_str(), Some(PUBKEY));
        let endpoints: Vec<&str> = updater["endpoints"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        let expected = updater_endpoints(None);
        assert_eq!(endpoints, expected);
        assert_eq!(endpoints, vec![GITHUB_LATEST_JSON]);
        assert_eq!(config["bundle"]["createUpdaterArtifacts"], true);
    }
}
