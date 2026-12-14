//! tmux control mode (`tmux -CC`).
//!
//! The client tmux draws a screen for is the one host and project tabs use
//! today. Control mode is the other client: tmux sends each pane's own bytes,
//! and Tethra draws them. It is off until a session is opened with it.

mod parse;
mod session;

pub use parse::{Guard, Item, LINE_MAX, Notice, Parser, escape};
pub use session::{Outcome, PaneBox, Session};
