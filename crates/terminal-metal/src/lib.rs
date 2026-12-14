//! Native macOS Metal GPU + CoreText + AppKit terminal engine for Tethra.
//!
//! Architecture (inspired by Warp's native macOS stack):
//! - `vt`: Pure-Rust VT100/xterm terminal emulator powered by `alacritty_terminal`
//!   (24-bit TrueColor, 256-color, DEC 2026 synchronized output, alternate screen,
//!   bracketed paste, SGR mouse tracking, semantic word/line selection, scrollback,
//!   search, OSC 52). The shell's marks come from the app's output pump.
//! - `prefilter`: rewrites the few sequences that the emulator takes otherwise
//!   than xterm does, before it reads them.
//! - `resync`, `reconnect`: what becomes of the screen of a session that has
//!   lost its connection and gets another one.
//! - `theme`: the colors the UI sends: the ANSI colors, the cursor, highlights.
//! - `text_colors`: which color a character is drawn in, so that it can be read.
//! - `fonts` (macOS): JetBrains Mono, which comes with the crate, and the fonts
//!   of the system, with the cell they are drawn in.
//! - `key_repeat` (macOS): a key that is held repeats, in the whole app.
//! - `atlas` (macOS): CoreText + CoreGraphics Retina glyph rasterizer and
//!   dynamic texture atlas (grayscale text + BGRA color emoji + font fallback).
//! - `renderer` (macOS): Metal GPU instanced cell/glyph/box-drawing renderer
//!   targeting `CAMetalLayer` with dirty-driven vsync rendering.
//! - `view` (macOS): Native AppKit `TethraMetalTerminalView : NSView` subclass
//!   handling `CAMetalLayer` hosting, the macOS keyboard, mouse tracking &
//!   Option+drag selection, trackpad scroll, native `NSPasteboard` copy/paste,
//!   and native `NSMenu` context menus. Keys are read straight from key
//!   events: the view is not an `NSTextInputClient`, so there is no input
//!   method support and composed input (Chinese, Japanese, Korean, dead keys)
//!   does not reach the terminal.

pub mod clipboard;
pub mod geometry;
pub mod panic_guard;
pub mod paste;
pub mod prefilter;
mod reconnect;
pub mod resync;
pub mod text_colors;
pub mod theme;
pub mod vt;

#[cfg(target_os = "macos")]
mod atlas;
#[cfg(all(target_os = "macos", debug_assertions, feature = "dev-harness"))]
pub mod dev_harness;
#[cfg(target_os = "macos")]
mod fonts;
#[cfg(target_os = "macos")]
pub mod key_repeat;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
mod renderer;
#[cfg(target_os = "macos")]
mod signs;
#[cfg(target_os = "macos")]
mod view;

#[cfg(not(target_os = "macos"))]
mod stub;

pub use clipboard::{Clipboard, ClipboardNotice, OSC52_MAX_BYTES, Osc52Policy};
pub use geometry::TerminalRect;
pub use paste::{PasteOutcome, PasteReason};
pub use resync::PaneActivity;
pub use theme::NativePalette;
pub use vt::PaneFacts;

#[cfg(target_os = "macos")]
pub use macos::{
    NativeTerminalAction, NativeTerminalConfig, NativeTerminalEvent, NativeTerminalManager,
    is_available,
};
#[cfg(target_os = "macos")]
pub use view::SystemClipboard;

#[cfg(not(target_os = "macos"))]
pub use stub::{
    NativeTerminalAction, NativeTerminalConfig, NativeTerminalEvent, NativeTerminalManager,
    SystemClipboard, is_available,
};
