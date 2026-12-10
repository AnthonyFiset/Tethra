//! The clipboard as a terminal uses it.

/// Where a terminal copies text to and pastes it from. Every session reaches
/// the clipboard through the one its manager was made with, so a test can
/// hand in its own and leave the user's clipboard alone.
pub trait Clipboard: Send + Sync {
    /// The text on the clipboard, if it holds any.
    fn read(&self) -> Option<String>;
    /// Replaces what is on the clipboard. False when it could not be written.
    fn write(&self, text: &str) -> bool;
}
