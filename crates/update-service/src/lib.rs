//! Update service for the `tethra-accounts` App Service.
//!
//! It caches the public GitHub Release `latest.json` and serves those bytes
//! unchanged, so minisign signatures and asset URLs pass through untouched.
//! `/download/<platform>` redirects to the asset URL already in that file.
//! Clients that already poll GitHub (including v0.6.0) are unaffected: this
//! process is an extra copy of the same manifest, and it answers 503 when it
//! has nothing safe to serve so a client can try GitHub itself.

mod config;
mod counts;
mod http;
mod manifest;
mod state;

pub use config::Config;
pub use http::router;
pub use state::AppState;

pub const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
