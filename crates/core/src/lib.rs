//! Portable SSH/SFTP client core.
//!
//! Hard rules (see PROJECT.md):
//! - Never depend on Tauri
//! - No platform APIs — use `platform` traits
//! - `#![forbid(unsafe_code)]`
//! - Every public function returns [`Result`]

#![forbid(unsafe_code)]

pub mod agents;
pub mod alerts;
pub mod assist;
pub mod error;
mod hlc;
pub mod model;
pub mod ssh;
pub mod ssh_config;
pub mod sync;
pub mod terminal;
pub mod vault;

pub use error::{Error, Result};
