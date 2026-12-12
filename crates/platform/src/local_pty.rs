//! Platform-neutral local terminal capability.

use std::path::PathBuf;

use bytes::Bytes;
use tokio::sync::{mpsc, oneshot};

use crate::Result;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
    pub pixel_width: u16,
    pub pixel_height: u16,
}

impl PtySize {
    pub fn new(cols: u32, rows: u32) -> Self {
        Self {
            cols: cols.clamp(1, u16::MAX as u32) as u16,
            rows: rows.clamp(1, u16::MAX as u32) as u16,
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

/// Why the output of a terminal ended, on this machine or on a host.
///
/// It is known only after the output has ended, so it arrives on a channel of
/// its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyEnd {
    /// The program in the terminal ended.
    Exited {
        /// Its exit status. `None` when a signal ended it, or when nobody said
        /// how it ended.
        status: Option<u32>,
        /// The signal that ended it, without `SIG`: `KILL`, `HUP`.
        signal: Option<String>,
        /// Whether the tmux session the terminal showed is still there: `true`
        /// after a detach, `false` after an exit. `None` when the terminal
        /// showed none, and when the host could not be asked.
        mux_alive: Option<bool>,
    },
    /// The connection to the host went away. Nothing is known of the program.
    Lost,
    /// The app closed the terminal.
    Closed,
}

pub trait LocalPty: Send + Sync {
    fn is_available(&self) -> bool;
    fn default_shell(&self) -> Option<ShellSpec>;
    fn spawn(
        &self,
        spec: ShellSpec,
        size: PtySize,
    ) -> Result<(Box<dyn LocalPtySession>, mpsc::Receiver<Bytes>)>;
}

pub trait LocalPtySession: Send {
    fn write(&mut self, data: &[u8]) -> Result<()>;
    fn resize(&mut self, size: PtySize) -> Result<()>;
    fn close(self: Box<Self>) -> Result<()>;

    /// Whether the shell is still there. Where the platform cannot tell, it is.
    fn is_open(&self) -> bool {
        true
    }

    /// Why the session ended: sent once, when the shell has ended or the app
    /// has closed it. `None` after the first call, and where the platform
    /// cannot tell.
    fn take_end(&mut self) -> Option<oneshot::Receiver<PtyEnd>> {
        None
    }
}
