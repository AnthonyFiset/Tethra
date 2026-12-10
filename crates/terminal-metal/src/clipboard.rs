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

/// The most text one OSC 52 request may put on the clipboard, and the most
/// clipboard text a program is given in answer to one.
pub const OSC52_MAX_BYTES: usize = 1024 * 1024;

/// What a program in the terminal may do with the clipboard through OSC 52.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Osc52Policy {
    /// Nothing.
    Off,
    /// Put text on it, but not read it.
    #[default]
    Write,
    /// Put text on it and read it.
    ReadWrite,
}

impl Osc52Policy {
    /// The policy a stored setting names. A value that is not one of the
    /// three names means `Write`: a setting that cannot be understood never
    /// opens the clipboard to reading.
    pub fn from_pref(pref: &str) -> Self {
        match pref {
            "off" => Self::Off,
            "readWrite" => Self::ReadWrite,
            _ => Self::Write,
        }
    }
}

/// What a program did with the clipboard through OSC 52, or tried to, for
/// the user to be told. It carries sizes and never the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardNotice {
    /// Text was put on the clipboard. `chars` counts UTF-16 units, the way
    /// the web view counts the length of a text.
    Written { chars: usize, bytes: usize },
    /// A write was refused: programs may not use the clipboard.
    WriteRefused { bytes: usize },
    /// A write was refused: it was larger than [`OSC52_MAX_BYTES`].
    WriteTooLarge { bytes: usize },
    /// The clipboard was read.
    Read { bytes: usize },
    /// A read was answered with nothing: the clipboard held more than
    /// [`OSC52_MAX_BYTES`].
    ReadTooLarge { bytes: usize },
    /// A read was refused. The program got no answer of any kind.
    ReadRefused,
}
