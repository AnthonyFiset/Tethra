//! Listens on `PORT`, or `WEBSITES_PORT` when `PORT` is unset (App Service).

use std::net::SocketAddr;
use std::sync::Arc;

use tethra_update_service::{AppState, Config, router};

#[tokio::main]
async fn main() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("tethra_update_service=info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("tethra-update-service: {error}");
            std::process::exit(1);
        }
    };
    let port = config.port;
    let state = AppState::from_config(&config);
    state.spawn_refresh();

    let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port))).await
    {
        Ok(listener) => listener,
        Err(_) => {
            eprintln!("tethra-update-service: could not listen");
            std::process::exit(1);
        }
    };
    tracing::info!(port, "listening");

    let server =
        axum::serve(listener, router(Arc::clone(&state))).with_graceful_shutdown(shutdown());
    if server.await.is_err() {
        eprintln!("tethra-update-service: server stopped");
        std::process::exit(1);
    }
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(unix)]
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
    #[cfg(not(unix))]
    ctrl_c.await;
}
