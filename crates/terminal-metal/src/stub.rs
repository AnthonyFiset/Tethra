//! Non-macOS no-op stub so the workspace builds cleanly on Linux and Windows.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ssh_client_core::terminal::ShellMark;
use uuid::Uuid;

use crate::clipboard::{Clipboard, ClipboardNotice};
use crate::geometry::TerminalRect;
use crate::paste::{PasteOutcome, PasteReason};
use crate::theme::NativePalette;
use crate::vt::PaneFacts;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalConfig {
    /// A family of the system, or the font that comes with the engine. A name
    /// that cannot be used gives that one.
    pub font_family: String,
    /// A second family, for signs the first lacks. Empty for none.
    #[serde(default)]
    pub font_fallback: String,
    /// As CSS counts them: 400 is regular, 700 is bold.
    #[serde(default = "regular")]
    pub font_weight: u16,
    #[serde(default = "bold")]
    pub font_weight_bold: u16,
    pub font_size: f64,
    pub line_height: f64,
    pub cursor_style: String,
    pub cursor_blink: bool,
    pub scrollback: usize,
    pub copy_on_select: bool,
    #[serde(default = "enabled")]
    pub confirm_multiline_paste: bool,
    #[serde(default = "osc52_write")]
    pub osc52: String,
    /// The colors to draw in. Without them, or where they cannot be read, a
    /// terminal keeps those it has: the default theme's when it is new.
    #[serde(default)]
    pub palette: Option<NativePalette>,
}

fn regular() -> u16 {
    400
}

fn bold() -> u16 {
    700
}

fn enabled() -> bool {
    true
}

fn osc52_write() -> String {
    "write".into()
}

impl Default for NativeTerminalConfig {
    fn default() -> Self {
        Self {
            font_family: "JetBrains Mono".into(),
            font_fallback: String::new(),
            font_weight: regular(),
            font_weight_bold: bold(),
            font_size: 13.0,
            line_height: 1.0,
            cursor_style: "bar".into(),
            cursor_blink: true,
            scrollback: 10_000,
            copy_on_select: false,
            confirm_multiline_paste: true,
            osc52: osc52_write(),
            palette: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum NativeTerminalAction {
    Copy,
    Paste,
    Assist { selection: Option<String> },
    Clear,
    Find,
    SplitRight,
    SplitDown,
    CloseTab,
    ZoomDelta { delta: i32 },
    ZoomReset,
    SwitchTab { index: usize },
}

#[derive(Debug, Clone)]
pub enum NativeTerminalEvent {
    Input {
        session_id: Uuid,
        data: Vec<u8>,
    },
    Resize {
        session_id: Uuid,
        cols: u32,
        rows: u32,
    },
    UserActivity,
    Focused {
        session_id: Uuid,
    },
    Blurred {
        session_id: Uuid,
    },
    Cwd {
        session_id: Uuid,
        cwd: String,
    },
    GitBranch {
        session_id: Uuid,
        branch: String,
    },
    Clipboard {
        session_id: Uuid,
        notice: ClipboardNotice,
    },
    Action {
        session_id: Uuid,
        action: NativeTerminalAction,
    },
    RenderFault {
        session_id: Uuid,
    },
    AsksAboutPane {
        session_id: Uuid,
        connection: u64,
    },
    Disposed {
        session_id: Uuid,
    },
}

pub fn is_available() -> bool {
    false
}

/// There is no native terminal here to reach the clipboard from.
pub struct SystemClipboard;

impl Clipboard for SystemClipboard {
    fn read(&self) -> Option<String> {
        None
    }

    fn write(&self, _text: &str) -> bool {
        false
    }
}

pub struct NativeTerminalManager;

impl NativeTerminalManager {
    pub fn new<F>(_sink: F) -> Arc<Self>
    where
        F: Fn(NativeTerminalEvent) + Send + Sync + 'static,
    {
        Arc::new(Self)
    }

    pub fn with_clipboard<F>(_sink: F, _clipboard: Arc<dyn Clipboard>) -> Arc<Self>
    where
        F: Fn(NativeTerminalEvent) + Send + Sync + 'static,
    {
        Arc::new(Self)
    }

    pub fn create_session(
        &self,
        _session_id: Uuid,
        _cols: usize,
        _rows: usize,
        _config: NativeTerminalConfig,
    ) {
    }

    pub fn has_session(&self, _session_id: Uuid) -> bool {
        false
    }

    pub fn feed_output(&self, _session_id: Uuid, _bytes: &[u8]) -> bool {
        false
    }

    pub fn on_shell_mark(&self, _session_id: Uuid, _mark: &ShellMark) {}

    pub fn pane_is(&self, _session_id: Uuid, _connection: u64, _facts: PaneFacts) {}

    pub fn recover_at_prompt_boundary(&self, _session_id: Uuid) {}

    pub fn attach_to_window(
        &self,
        _session_id: Uuid,
        _ns_window_ptr: usize,
        _rect: TerminalRect,
        _visible: bool,
    ) -> Result<(u32, u32), String> {
        Err("native Metal terminal is only available on macOS".into())
    }

    pub fn set_frame(
        &self,
        _session_id: Uuid,
        _rect: TerminalRect,
        _visible: bool,
    ) -> Result<(u32, u32), String> {
        Err("native Metal terminal is only available on macOS".into())
    }

    pub fn set_visible(&self, _session_id: Uuid, _visible: bool) {}

    pub fn set_all_hidden(&self, _hidden: bool) {}

    pub fn focus(&self, _session_id: Uuid) {}

    pub fn update_config(&self, _config: NativeTerminalConfig) -> Result<(), String> {
        Ok(())
    }

    pub fn paste_text(
        &self,
        _session_id: Uuid,
        _text: &str,
        _confirmed: &[PasteReason],
    ) -> PasteOutcome {
        PasteOutcome::NoSession
    }

    pub fn set_multiplexed(&self, _session_id: Uuid, _multiplexed: bool) {}

    pub fn get_selection(&self, _session_id: Uuid) -> String {
        String::new()
    }

    pub fn copy_selection(&self, _session_id: Uuid) -> bool {
        false
    }

    pub fn clear(&self, _session_id: Uuid) {}

    pub fn reset(&self, _session_id: Uuid) {}

    pub fn search(
        &self,
        _session_id: Uuid,
        _query: &str,
        _case_sensitive: bool,
        _forward: bool,
    ) -> (usize, usize) {
        (0, 0)
    }

    pub fn clear_search(&self, _session_id: Uuid) {}

    pub fn recent_text(&self, _session_id: Uuid, _max_lines: usize) -> String {
        String::new()
    }

    pub fn dispose_session(&self, _session_id: Uuid) {}

    pub fn dispose_all(&self) {}
}
