//! Self-hosted sync server for a Tailscale / LAN host.
//!
//! ```bash
//! tethra-sync-server          # wizard (first run) + live status TUI
//! tethra-sync-server setup    # reconfigure
//! tethra-sync-server serve    # headless (systemd)
//! ```

mod alerts;
mod assist;
mod config;
mod device_auth;
mod device_store;
mod mirror;
mod notify;
mod rate_limit;
mod redis_client;
mod server;
mod service;
mod sessions;
mod setup;
mod stores;
mod tui;
mod updates;
mod webpubsub;

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Parser, Subcommand};

use config::Config;
use server::Metrics;

#[derive(Parser, Debug)]
#[command(
    name = "tethra-sync-server",
    about = "Host Tethra vault sync over HTTP (Tailscale-friendly)",
    long_about = "First run opens a setup wizard, saves ~/.config/tethra-sync/config.toml, \
optionally installs a systemd user unit, then shows a live status screen.\n\n\
Use `serve` under systemd (no TUI). Flags override the config file when set.\n\n\
Set TETHRA_SYNC_REDIS_URL (rediss://…:6380 for Azure Cache for Redis) to keep \
sessions and sign-in rate limits in Redis. Leave it unset to keep both in memory.\n\n\
Set TETHRA_SYNC_DATABASE_URL (postgres://…?sslmode=require) to store the device \
verifier in Postgres. Leave it unset to keep device-auth.json."
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Directory that stores opaque sync rows.
    #[arg(long, env = "TETHRA_SYNC_DATA", global = true)]
    data_dir: Option<PathBuf>,

    /// Bind address (e.g. 0.0.0.0:8787).
    #[arg(long, env = "TETHRA_SYNC_LISTEN", global = true)]
    listen: Option<String>,

    /// Shared bearer token (clients send Authorization: Bearer base64(token)).
    #[arg(long, env = "TETHRA_SYNC_TOKEN", global = true)]
    token: Option<String>,

    /// Client URL hint for the TUI / paste block.
    #[arg(long, env = "TETHRA_SYNC_CLIENT_URL", global = true)]
    client_url: Option<String>,

    /// Allow first-device vault enroll when no verifier exists yet.
    #[arg(long, env = "TETHRA_SYNC_ALLOW_ENROLL", action = clap::ArgAction::SetTrue)]
    allow_enroll: bool,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Interactive setup wizard (writes config, optional systemd install).
    Setup,
    /// Run the HTTP server headlessly (for systemd / scripts).
    Serve,
    /// Write and enable the systemd user unit.
    InstallService,
    /// Disable and remove the systemd user unit (and updates timer if present).
    UninstallService,
    /// Install an hourly timer that runs `fetch-updates`.
    InstallUpdatesTimer,
    /// Disable and remove the updates timer.
    UninstallUpdatesTimer,
    /// Mirror desktop release assets so clients can self-update from this host.
    FetchUpdates {
        /// Release tag to mirror. Defaults to the latest published release.
        #[arg(long)]
        tag: Option<String>,
        /// GitHub repo holding the releases.
        #[arg(long, default_value = mirror::DEFAULT_REPO)]
        repo: String,
    },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::Setup) => {
            init_tracing_interactive();
            let config = setup::run_wizard()?;
            tui::run(
                apply_cli(config, &cli),
                optional_redis_url(),
                optional_database_url(),
            )
            .await?;
        }
        Some(Commands::Serve) => {
            init_tracing_headless();
            let config = resolve_config(&cli, true)?;
            let metrics = Arc::new(Metrics::default());
            server::serve_until_ctrl_c(
                config,
                metrics,
                optional_redis_url(),
                optional_database_url(),
            )
            .await?;
        }
        Some(Commands::InstallService) => {
            init_tracing_interactive();
            let config = resolve_config(&cli, true)?;
            service::install_with_options(true)?;
            println!("Installed and started user service `tethra-sync`.");
            println!("Tip: `loginctl enable-linger $USER` so it survives logout.");
            setup::print_client_block(&config);
        }
        Some(Commands::UninstallService) => {
            init_tracing_interactive();
            service::uninstall()?;
            println!("Removed user service `tethra-sync`.");
        }
        Some(Commands::InstallUpdatesTimer) => {
            init_tracing_interactive();
            let _ = resolve_config(&cli, false)?;
            service::install_updates_timer()?;
            println!("Installed and enabled user timer `tethra-updates.timer`.");
            println!("Check: systemctl --user status tethra-updates.timer");
        }
        Some(Commands::UninstallUpdatesTimer) => {
            init_tracing_interactive();
            service::uninstall_updates_timer()?;
            println!("Removed user timer `tethra-updates.timer`.");
        }
        Some(Commands::FetchUpdates { ref tag, ref repo }) => {
            init_tracing_interactive();
            let config = resolve_config(&cli, false)?;
            let version = mirror::sync_release(&config.data_dir, repo, tag.as_deref())?;
            println!("Published Tethra {version} for clients on this server.");
            println!("Clients pick it up from Tethra → Check for updates.");
        }
        None => {
            init_tracing_interactive();
            let config = match config::load_if_present()? {
                Some(cfg) => apply_cli(cfg, &cli),
                None => {
                    if !atty_stdout() {
                        return Err(
                            "no config found; run interactively once or pass --data-dir/--token \
                             or create ~/.config/tethra-sync/config.toml"
                                .into(),
                        );
                    }
                    apply_cli(setup::run_wizard()?, &cli)
                }
            };
            if config.token.is_empty() && !config.allow_enroll {
                return Err(
                    "token is empty; run `tethra-sync-server setup` or pass --allow-enroll".into(),
                );
            }
            tui::run(config, optional_redis_url(), optional_database_url()).await?;
        }
    }

    Ok(())
}

fn resolve_config(cli: &Cli, require_legacy_token: bool) -> Result<Config, String> {
    let base = config::load_if_present()?.unwrap_or_default();
    let config = apply_cli(base, cli);
    if require_legacy_token && config.token.is_empty() && !config.allow_enroll {
        return Err(
            "no token configured; run `tethra-sync-server setup`, set TETHRA_SYNC_TOKEN, \
             or pass --allow-enroll for vault-derived device auth"
                .into(),
        );
    }
    Ok(config)
}

/// Redis for sessions and rate limits. Blank counts as unset so a container
/// with an empty variable keeps today's in-memory behavior. The value is not
/// a clap argument: a flag would show up in the process list.
fn optional_redis_url() -> Option<String> {
    optional_env("TETHRA_SYNC_REDIS_URL")
}

/// Postgres for the device verifier. Blank keeps `device-auth.json`. Not a
/// clap argument, for the same reason as the Redis URL.
fn optional_database_url() -> Option<String> {
    optional_env("TETHRA_SYNC_DATABASE_URL")
}

fn optional_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn apply_cli(base: Config, cli: &Cli) -> Config {
    let listen = config::listen_from_env(cli.listen.clone());
    config::apply_overrides(
        base,
        cli.data_dir.clone(),
        listen,
        cli.token.clone(),
        cli.client_url.clone(),
        if cli.allow_enroll { Some(true) } else { None },
    )
}

fn init_tracing_headless() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "tethra_sync_server=info,tower_http=info".into()),
        )
        .init();
}

fn init_tracing_interactive() {
    // Keep logs quiet so the TUI / wizard stays readable; still honour RUST_LOG.
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "tethra_sync_server=warn,tower_http=warn".into());
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}

fn atty_stdout() -> bool {
    use std::io::IsTerminal;
    std::io::stdout().is_terminal()
}
