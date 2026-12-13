//! Pure-Rust VT100/xterm terminal emulator powered by `alacritty_terminal`.
//!
//! Responsibilities:
//! - Parse raw PTY byte streams directly in Rust (zero JSON/base64/DOM hops).
//! - Atomic `DEC 2026` synchronized output framing (what comes between
//!   `CSI ? 2026 h` and `CSI ? 2026 l` is held back and shown in one go, with a
//!   150ms safety deadline, so coding agents like Claude Code and Codex paint
//!   with zero flicker or tearing).
//! - Take the working directory, the git branch and the prompt boundaries from
//!   the shell's marks, which the output pump reads and verifies. The engine
//!   reads no marks from the output itself.
//! - Decide what an OSC 52 clipboard request does: a write within the size
//!   cap is handed out to be put on the clipboard, a read is handed out to be
//!   answered only where the policy allows reading, and what is refused gets
//!   no reply.
//! - Answer terminal queries (`CSI 6 n`, `OSC 10/11`, `DA1/DA2`) cleanly so
//!   coding agents detect truecolor & dark theme immediately.
//! - Manage selection, scrollback, in-buffer search, bracketed paste formatting,
//!   and prompt-boundary recovery.
//! - Produce lock-free `RenderSnapshot` frames for the Metal GPU renderer.

use std::time::{Duration, Instant, SystemTime};

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::color::Colors;
use alacritty_terminal::term::{ClipboardType, Config as TermConfig, Osc52, TermMode};
use alacritty_terminal::vte::ansi::{Color, CursorShape, Handler, Processor, Rgb};
use parking_lot::Mutex;
use ssh_client_core::terminal::ShellMark;

use crate::clipboard::{ClipboardNotice, OSC52_MAX_BYTES, Osc52Policy};
use crate::geometry::{MAX_GRID_COLS, MAX_GRID_ROWS};
use crate::paste::{
    PasteDecision, PasteReason, PasteTarget, PasteText, count_lines, decide_paste, encode_paste,
    sanitize_paste,
};
use crate::prefilter::{Prefilter, SOFT_RESET};
pub use crate::reconnect::PaneFacts;
use crate::reconnect::{Held, Reconnecting, Step, screen_of, text_of};
use crate::resync::{PaneActivity, ResyncInput, ResyncPlan, divider_text, plan_resync};
use crate::text_colors::{BACKGROUND_INK, DEFAULT_INK, Glyph, Rgb8, TextColors, is_shape};
use crate::theme::{BACKGROUND, CURSOR, FOREGROUND, NUMBERED, Rgba, TerminalPalette};

/// How long a DEC 2026 frame that has not ended is held back.
const SYNC_UPDATE_TIMEOUT: Duration = Duration::from_millis(150);
/// The mark that begins one, in the only form the parser gets.
const FRAME_START: &[u8] = b"\x1b[?2026h";
const DEFAULT_SCROLLBACK: usize = 10_000;

/// How many lines more than it is to keep the history has room for while the
/// parser takes a step. A history that cannot get longer does not tell how many
/// have come. The core gets new rows by the thousand, so fewer would take as
/// much memory.
const SPARE_HISTORY: usize = 1_000;

/// Visual cursor style matching Tethra's prefs (`block` | `bar` | `underline`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorStylePref {
    Block,
    Bar,
    Underline,
}

impl CursorStylePref {
    pub fn from_str_pref(s: &str) -> Self {
        match s {
            "bar" | "beam" => Self::Bar,
            "underline" => Self::Underline,
            _ => Self::Block,
        }
    }
}

/// Grid dimensions passed to `alacritty_terminal::Term`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GridSize {
    pub cols: usize,
    pub rows: usize,
}

impl GridSize {
    /// Every size the engine is given goes through here, whether it comes
    /// from a frame or from the size a session was opened with, so this is
    /// where a grid is bounded: no caller can ask for more cells than the
    /// largest grid has.
    pub fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols: cols.clamp(2, MAX_GRID_COLS),
            rows: rows.clamp(1, MAX_GRID_ROWS),
        }
    }
}

impl Dimensions for GridSize {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

/// What came of a step of the VT engine, such as feeding it PTY bytes: what
/// programs asked for, and whether the screen is another one.
///
/// Every step that lets the parser read on hands out all that the parser
/// came across. Nothing stays behind for the next one, which can be a long
/// time off while a program waits for its reply.
#[derive(Debug, Default)]
pub struct VtFeedOutcome {
    pub dirty: bool,
    pub pty_writes: Vec<Vec<u8>>,
    /// Text a program put on the clipboard through OSC 52, and may.
    pub clipboard_store: Option<String>,
    /// A read of the clipboard that a program is allowed and is still owed.
    pub clipboard_read: Option<ClipboardRead>,
    /// Clipboard requests that were refused, one of a kind at most.
    pub clipboard_notices: Vec<ClipboardNotice>,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    pub title: Option<String>,
    pub bell: bool,
    /// The session has its connection back, and somebody has to find out what
    /// its pane is doing and tell [`TerminalEngine::pane_is`]. The number is
    /// that of the connection.
    pub asks_about_pane: Option<u64>,
}

impl VtFeedOutcome {
    /// What came of this step and of the one after it.
    fn and(mut self, later: Self) -> Self {
        if self.clipboard_read.is_none() {
            let before = self.pty_writes.len();
            self.clipboard_read = later.clipboard_read.map(|read| ClipboardRead {
                after: before + read.after,
                // A copy from the step before comes first as well.
                copied_before: read.copied_before.or_else(|| self.clipboard_store.take()),
                ..read
            });
        }
        self.pty_writes.extend(later.pty_writes);
        self.clipboard_notices.extend(later.clipboard_notices);
        Self {
            dirty: self.dirty || later.dirty,
            clipboard_store: later.clipboard_store.or(self.clipboard_store),
            cwd: later.cwd.or(self.cwd),
            git_branch: later.git_branch.or(self.git_branch),
            title: later.title.or(self.title),
            bell: self.bell || later.bell,
            asks_about_pane: later.asks_about_pane.or(self.asks_about_pane),
            ..self
        }
    }
}

/// Turns clipboard text into the reply to the OSC 52 request that asked for it.
type ClipboardReply = std::sync::Arc<dyn Fn(&str) -> String + Sync + Send>;

/// A read of the clipboard through OSC 52 that the policy allows. The
/// clipboard is not the engine's to read: whoever holds it makes the reply.
#[derive(Clone)]
pub struct ClipboardRead {
    /// How many of the replies it comes with were asked for before it.
    pub after: usize,
    /// What the program put on the clipboard before it asked, in the same
    /// output. The answer is made after it is there.
    pub copied_before: Option<String>,
    /// The prompt count when the request was collected. Once
    /// [`TerminalEngine::prompt_epoch`] has moved on, the program that asked
    /// is gone and the reply would be typed at a prompt.
    pub prompt_epoch: u64,
    reply: ClipboardReply,
}

impl ClipboardRead {
    /// The bytes that answer the request with `text`.
    pub fn reply(&self, text: &str) -> Vec<u8> {
        (self.reply)(text).into_bytes()
    }
}

impl std::fmt::Debug for ClipboardRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipboardRead")
            .field("after", &self.after)
            .field(
                "copied_before",
                &self.copied_before.as_ref().map(String::len),
            )
            .field("prompt_epoch", &self.prompt_epoch)
            .finish_non_exhaustive()
    }
}

/// Shared event collector hooked into `alacritty_terminal::Term`.
#[derive(Clone, Default)]
struct ProxyState {
    /// What programs are told because they asked.
    replies: Vec<Vec<u8>>,
    color_questions: Vec<ColorQuestion>,
    osc52: Osc52Policy,
    clipboard_store: Option<String>,
    /// The first allowed read of this feed.
    clipboard_read: Option<OwedRead>,
    clipboard_notices: Vec<ClipboardNotice>,
    title: Option<String>,
    bell: bool,
}

/// A question about a color that is not answered yet. Only the terminal knows
/// its colors, and it is busy while it passes the question on.
#[derive(Clone)]
struct ColorQuestion {
    /// Its place in the replies, which is kept for it.
    reply: usize,
    /// The number of the color.
    index: usize,
    as_bytes: std::sync::Arc<dyn Fn(Rgb) -> String + Sync + Send>,
}

#[derive(Clone)]
struct OwedRead {
    /// How many replies were queued before it.
    after: usize,
    /// The copy that was asked for before it.
    copied_before: Option<String>,
    reply: ClipboardReply,
}

impl ProxyState {
    /// Answers the questions about colors that are still open with the colors
    /// as they are now: what a program set one to, else that of the theme.
    fn answer_colors(&mut self, set: &Colors, theme: &[Rgb8; NUMBERED]) {
        for question in self.color_questions.drain(..) {
            let [r, g, b] = color_in(set, theme, question.index.min(CURSOR));
            if let Some(reply) = self.replies.get_mut(question.reply) {
                *reply = (question.as_bytes)(Rgb { r, g, b }).into_bytes();
            }
        }
    }

    /// Keeps one notice of each kind for a feed: a program can repeat a
    /// request as often as it likes.
    fn note(&mut self, notice: ClipboardNotice) {
        let kind = std::mem::discriminant(&notice);
        if !self
            .clipboard_notices
            .iter()
            .any(|kept| std::mem::discriminant(kept) == kind)
        {
            self.clipboard_notices.push(notice);
        }
    }

    /// A program asks to put `text` on the clipboard.
    fn clipboard_write(&mut self, target: ClipboardType, text: String) {
        // A Mac has one clipboard and no primary selection: a write to the
        // selection is not a write to the clipboard. An empty write would
        // only clear what the user has copied.
        if !matches!(target, ClipboardType::Clipboard) || text.is_empty() {
            return;
        }
        if self.osc52 == Osc52Policy::Off || text.len() > OSC52_MAX_BYTES {
            self.turn_away_copy(text.len());
        } else {
            self.clipboard_store = Some(text);
        }
    }

    /// A text of `bytes` does not go on the clipboard.
    fn turn_away_copy(&mut self, bytes: usize) {
        self.note(if self.osc52 == Osc52Policy::Off {
            ClipboardNotice::WriteRefused { bytes }
        } else {
            ClipboardNotice::WriteTooLarge { bytes }
        });
    }

    /// A program asks for what is on the clipboard.
    fn clipboard_read(&mut self, reply: ClipboardReply) {
        if self.osc52 != Osc52Policy::ReadWrite {
            // No reply of any kind. Even an empty one is input for whatever
            // reads the PTY, and tells a program that the terminal answers.
            self.note(ClipboardNotice::ReadRefused);
        } else if self.clipboard_read.is_none() {
            // One reply for a feed: each can be as large as the clipboard.
            self.clipboard_read = Some(OwedRead {
                after: self.replies.len(),
                copied_before: self.clipboard_store.take(),
                reply,
            });
        }
    }
}

#[derive(Clone, Default)]
struct TethraEventProxy {
    inner: std::sync::Arc<Mutex<ProxyState>>,
}

impl EventListener for TethraEventProxy {
    fn send_event(&self, event: Event) {
        let mut st = self.inner.lock();
        match event {
            Event::PtyWrite(text) => {
                st.replies.push(text.into_bytes());
            }
            Event::ClipboardStore(target, text) => st.clipboard_write(target, text),
            Event::ClipboardLoad(_, reply) => st.clipboard_read(reply),
            Event::Title(title) => {
                st.title = Some(title);
            }
            Event::ResetTitle => {
                st.title = Some(String::new());
            }
            Event::Bell => {
                st.bell = true;
            }
            Event::ColorRequest(index, as_bytes) => {
                let reply = st.replies.len();
                st.replies.push(Vec::new());
                st.color_questions.push(ColorQuestion {
                    reply,
                    index,
                    as_bytes,
                });
            }
            _ => {}
        }
    }
}

/// One resolved search match in absolute grid coordinates (`Line` in alacritty
/// grid coordinates: negative = scrollback, `0..rows` = active viewport).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchMatch {
    pub line: i32,
    pub start_col: usize,
    pub end_col: usize, // exclusive
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SearchStatus {
    pub active_index: usize,
    pub total: usize,
}

/// The line under the text of a cell.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Underline {
    #[default]
    None,
    Single,
    Double,
    Curly,
    Dotted,
    Dashed,
}

impl Underline {
    fn of(flags: Flags) -> Self {
        [
            (Flags::UNDERLINE, Self::Single),
            (Flags::DOUBLE_UNDERLINE, Self::Double),
            (Flags::UNDERCURL, Self::Curly),
            (Flags::DOTTED_UNDERLINE, Self::Dotted),
            (Flags::DASHED_UNDERLINE, Self::Dashed),
        ]
        .into_iter()
        .find_map(|(flag, style)| flags.contains(flag).then_some(style))
        .unwrap_or_default()
    }
}

/// Flat cell record in a `RenderSnapshot`.
#[derive(Debug, Clone)]
pub struct RenderCell {
    pub col: u16,
    pub row: u16,
    pub ch: char,
    pub zerowidth: Option<Vec<char>>,
    pub fg: Rgba,
    pub bg: Rgba,
    pub bold: bool,
    pub italic: bool,
    pub underline: Underline,
    /// The color a program gave the underline. None: that of the text.
    pub underline_color: Option<Rgb8>,
    pub strikeout: bool,
    pub wide: bool,
    pub wide_spacer: bool,
    pub selected: bool,
    pub search_match: bool,
    pub search_active: bool,
}

/// Resolved cursor descriptor for rendering.
#[derive(Debug, Clone, Copy)]
pub struct RenderCursor {
    pub col: u16,
    pub row: u16,
    pub shape: CursorStylePref,
    pub visible: bool,
    /// It stands on a character of two columns and covers both.
    pub wide: bool,
}

/// Lock-free snapshot handed to the Metal GPU renderer.
#[derive(Debug, Clone)]
pub struct RenderSnapshot {
    pub cols: usize,
    pub rows: usize,
    pub background: Rgba,
    pub cursor_color: Rgba,
    pub cursor_text: Rgba,
    pub selection_bg: Rgba,
    pub search_match_bg: Rgba,
    pub search_active_bg: Rgba,
    pub scrollbar_thumb: Rgba,
    pub cells: Vec<RenderCell>,
    pub cursor: RenderCursor,
    pub display_offset: usize,
    pub history_size: usize,
    pub focused: bool,
    pub alt_screen: bool,
}

/// How far the history goes back and how far up in it the view is, in lines.
#[derive(Clone, Copy, Default)]
struct View {
    history: usize,
    offset: usize,
}

/// Complete per-session VT state machine.
pub struct TerminalEngine {
    term: Term<TethraEventProxy>,
    /// How many lines the history keeps.
    most_history: usize,
    processor: Processor,
    proxy: TethraEventProxy,
    prefilter: Prefilter,
    palette: TerminalPalette,
    /// The colors of `palette` by the numbers programs know them under.
    numbered: [Rgb8; NUMBERED],
    text_colors: TextColors,
    cursor_pref: CursorStylePref,
    /// When the DEC 2026 frame began that the parser is holding back.
    frame_since: Option<Instant>,
    /// While the alternate screen is there, how the main one was looked at when
    /// it went. See [`TerminalEngine::keeping_the_view`].
    main_view: View,
    /// Active search state.
    search_query: String,
    search_case_sensitive: bool,
    search_matches: Vec<SearchMatch>,
    search_active: Option<usize>,
    /// The shell's directory and git branch as its last marks said. An empty
    /// branch: the directory is in no repository.
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    /// A prompt has begun and nothing has asked for bracketed paste since.
    /// See [`TerminalEngine::paste_target`].
    paste_mode_unvouched: bool,
    /// The session runs inside a terminal multiplexer.
    multiplexed: bool,
    /// How many prompt boundaries the terminal has been told of.
    prompt_epoch: u64,
    /// The session has its connection back, and what it sends is held.
    reconnecting: Option<Box<Reconnecting>>,
    /// How many times the session has got another connection.
    connection: u64,
    /// Until then tmux may draw the screen of a new connection once more. It
    /// does so when it has the answers to what it asked the terminal.
    draws_again_until: Option<Instant>,
    /// Since when the session has had the shell it has.
    shell_since: SystemTime,
    /// What the shell said last that it does, or the host for it.
    activity: PaneActivity,
    /// The command that runs, if the shell said which.
    command: String,
    /// It draws in frames, as full-screen programs do.
    draws_frames: bool,
}

/// What a paste would do, before anything is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PastePlan {
    /// Write these bytes.
    Send(Vec<u8>),
    /// Ask the user first, for these reasons. The text and its lines are
    /// those that would be written.
    Confirm {
        text: String,
        lines: usize,
        removed: usize,
        reasons: Vec<PasteReason>,
    },
    /// Nothing is left to write.
    Empty,
    /// The text is larger than a paste may be.
    TooLarge { bytes: usize },
}

impl TerminalEngine {
    pub fn new(cols: usize, rows: usize, scrollback: usize) -> Self {
        let proxy = TethraEventProxy::default();
        let most_history = scrollback.clamp(500, 100_000);
        let config = TermConfig {
            scrolling_history: most_history + SPARE_HISTORY,
            // Every OSC 52 request comes through to the event proxy, which
            // holds the policy: a refusal has to be seen to be told.
            osc52: Osc52::CopyPaste,
            ..TermConfig::default()
        };
        let size = GridSize::new(cols, rows);
        let term = Term::new(config, &size, proxy.clone());
        let palette = TerminalPalette::default();
        Self {
            term,
            most_history,
            processor: Processor::new(),
            proxy,
            prefilter: Prefilter::default(),
            numbered: palette.numbered(),
            text_colors: TextColors::new(&palette),
            palette,
            cursor_pref: CursorStylePref::Bar,
            frame_since: None,
            main_view: View::default(),
            search_query: String::new(),
            search_case_sensitive: false,
            search_matches: Vec::new(),
            search_active: None,
            cwd: None,
            git_branch: None,
            paste_mode_unvouched: false,
            multiplexed: false,
            prompt_epoch: 0,
            reconnecting: None,
            connection: 0,
            draws_again_until: None,
            shell_since: SystemTime::now(),
            activity: PaneActivity::Unknown,
            command: String::new(),
            draws_frames: false,
        }
    }

    /// Sets what programs may do with the clipboard through OSC 52. A new
    /// engine lets them write and not read.
    pub fn set_osc52_policy(&mut self, policy: Osc52Policy) {
        self.proxy.inner.lock().osc52 = policy;
    }

    pub fn osc52_policy(&self) -> Osc52Policy {
        self.proxy.inner.lock().osc52
    }

    /// Counts the prompt boundaries the terminal has been told of. A reply
    /// owed to a program is not made once this has moved on.
    pub fn prompt_epoch(&self) -> u64 {
        self.prompt_epoch
    }

    pub fn with_defaults(cols: usize, rows: usize) -> Self {
        Self::new(cols, rows, DEFAULT_SCROLLBACK)
    }

    pub fn set_cursor_style(&mut self, style: CursorStylePref) {
        self.cursor_pref = style;
    }

    /// Draws in `palette` from here on. The colors that programs set go with
    /// the palette they were set in, as they do in xterm.js.
    pub fn set_palette(&mut self, palette: TerminalPalette) {
        if palette == self.palette {
            return;
        }
        for index in 0..NUMBERED {
            self.term.reset_color(index);
        }
        self.numbered = palette.numbered();
        self.text_colors = TextColors::new(&palette);
        self.palette = palette;
    }

    /// The color of this number, one of `NUMBERED`: what a program set it to,
    /// else the theme's.
    fn color(&self, index: usize) -> Rgb8 {
        color_in(self.term.colors(), &self.numbered, index)
    }

    pub fn cols(&self) -> usize {
        self.term.columns()
    }

    pub fn rows(&self) -> usize {
        self.term.screen_lines()
    }

    pub fn mode(&self) -> TermMode {
        *self.term.mode()
    }

    pub fn in_alt_screen(&self) -> bool {
        self.term.mode().contains(TermMode::ALT_SCREEN)
    }

    pub fn mouse_mode_active(&self) -> bool {
        self.term.mode().intersects(TermMode::MOUSE_MODE)
    }

    pub fn bracketed_paste_active(&self) -> bool {
        self.term.mode().contains(TermMode::BRACKETED_PASTE)
    }

    pub fn app_cursor_active(&self) -> bool {
        self.term.mode().contains(TermMode::APP_CURSOR)
    }

    /// Feed raw PTY bytes directly into the VT state machine.
    pub fn feed(&mut self, bytes: &[u8]) -> VtFeedOutcome {
        if bytes.is_empty() {
            return VtFeedOutcome::default();
        }
        if let Some(reconnecting) = &mut self.reconnecting {
            reconnecting.output(bytes, Instant::now());
            return self.go_on_reconnecting();
        }
        self.show(bytes)
    }

    fn show(&mut self, bytes: &[u8]) -> VtFeedOutcome {
        self.draws_again_until = self.draws_again_until.filter(|end| Instant::now() < *end);
        let selected = self.draws_again_until.and_then(|_| self.what_is_selected());
        let late = self.release_late_frame();
        let filtered = self.prefilter.rewrite(bytes);
        if filtered.asked_for_bracketed_paste {
            self.paste_mode_unvouched = false;
        }
        self.draws_frames |= filtered.began_a_frame;
        if let Some(size) = filtered.oversized_copy {
            self.proxy.inner.lock().turn_away_copy(size);
        }
        let shown = self.parse(&filtered.bytes);
        if let Some(selected) = selected {
            self.select_again(selected);
        }
        self.outcome(late || shown)
    }

    /// Gives `bytes` to the parser. True when something came of them, or of
    /// what it was holding back: it holds back a frame until the end of it.
    fn parse(&mut self, bytes: &[u8]) -> bool {
        let before = self.held_back();
        let (proxy, theme) = (self.proxy.clone(), self.numbered);
        self.keeping_the_view(|processor, term| {
            // A program can ask for a color and set it in one go. It is told
            // the one it had when it asked.
            let mut rest = bytes;
            // The question mark can be the last of the read before.
            let ended = bytes.first().filter(|byte| ENDS_COMMAND.contains(byte));
            let mut end = ended.map(|_| 1).or_else(|| end_of_question(rest));
            while let Some(at) = end {
                let (asked, behind) = rest.split_at(at);
                processor.advance(term, asked);
                proxy.inner.lock().answer_colors(term.colors(), &theme);
                rest = behind;
                end = end_of_question(rest);
            }
            processor.advance(term, rest);
        });
        let after = self.held_back();
        let shown = match (before, after) {
            (_, None) => !bytes.is_empty(),
            // A frame has begun. Was there anything before it?
            (None, Some(held)) => bytes.len() > held + FRAME_START.len(),
            // One was open and one is. Is it still the same?
            (Some(before), Some(held)) => held < before + bytes.len(),
        };
        if after.is_none() {
            self.frame_since = None;
        } else if before.is_none() || shown {
            self.frame_since = Some(Instant::now());
        }
        shown
    }

    /// How many bytes of a frame the parser is holding back, if one is open.
    fn held_back(&self) -> Option<usize> {
        self.processor
            .sync_timeout()
            .sync_timeout()
            .map(|_| self.processor.sync_bytes_count())
    }

    /// Lets go of the frame that is open. False when there is none.
    fn release_frame(&mut self) -> bool {
        self.frame_since = None;
        let open = self.held_back().is_some();
        if open {
            self.keeping_the_view(Processor::stop_sync);
        }
        open
    }

    /// Lets the parser do `step`. A view that is scrolled up shows the same text
    /// afterwards, and what is selected in the history is the same text.
    ///
    /// alacritty moves such a view up with every line that scrolls. That is
    /// right for one that goes into the history. But when a program scrolls only
    /// a part of the screen that begins below the first row, no line does, and
    /// the view would creep up and in the end beyond the first line there is.
    ///
    /// A program can do so and go to the alternate screen in one step. That one
    /// has no history and hides the other, so the view is put back once the
    /// program has left it.
    ///
    /// It moves what is selected along when lines scroll down from the first
    /// row as well, and the history stays as it is then. Whoever copied got
    /// other text than they had selected.
    ///
    /// If more lines have come than the history has room for, nobody knows how
    /// many, and both go where alacritty moves them.
    fn keeping_the_view(&mut self, step: impl FnOnce(&mut Processor, &mut Term<TethraEventProxy>)) {
        let before = if self.in_alt_screen() {
            self.main_view
        } else {
            self.view()
        };
        let in_the_history = |selected: &Selection| !selected.intersects_range(Line(0)..);
        let selected = self.term.selection.clone().filter(in_the_history);
        step(&mut self.processor, &mut self.term);
        if self.in_alt_screen() {
            self.main_view = before;
            return;
        }
        let View { history, offset } = self.view();
        if history < self.most_history + SPARE_HISTORY {
            // It gets shorter too: a window that grows under the alternate
            // screen takes lines back out of it.
            let stays = (before.offset + history).saturating_sub(before.history);
            if offset > stays {
                let back = i32::try_from(offset - stays).unwrap_or(i32::MAX);
                self.term.scroll_display(Scroll::Delta(-back));
            }
            // None: what was selected is gone.
            if self.term.selection.is_some()
                && let Some(selected) = selected
            {
                let screen = Line(0)..Line(self.rows() as i32);
                let come = history as i32 - before.history as i32;
                self.term.selection = selected.rotate(&self.term, &screen, come);
            }
        }
        self.forget_the_oldest_lines();
    }

    /// Cuts the history down to what it is to keep.
    fn forget_the_oldest_lines(&mut self) {
        let grid = self.term.grid_mut();
        if grid.history_size() > self.most_history {
            grid.update_history(self.most_history);
            grid.update_history(self.most_history + SPARE_HISTORY);
        }
    }

    fn view(&self) -> View {
        let grid = self.term.grid();
        View {
            history: grid.history_size(),
            offset: grid.display_offset(),
        }
    }

    /// Lets go of a frame that has been open for too long.
    ///
    /// The parser has a deadline of its own and does nothing about it. It also
    /// starts that one anew whenever a frame is begun inside a frame, so that
    /// a program which begins many and ends none would never be seen.
    fn release_late_frame(&mut self) -> bool {
        self.frame_deadline()
            .is_some_and(|deadline| deadline <= Instant::now())
            && self.release_frame()
    }

    /// When [`Self::flush_stale_sync`] has to be called, if a frame is open or
    /// the output is held.
    pub fn deadline(&self) -> Option<Instant> {
        match &self.reconnecting {
            Some(reconnecting) => reconnecting.deadline(),
            None => self.frame_deadline(),
        }
    }

    fn frame_deadline(&self) -> Option<Instant> {
        self.frame_since.map(|since| since + SYNC_UPDATE_TIMEOUT)
    }

    /// Puts into `outcome` what the parser came across since the last time:
    /// replies, requests to the clipboard, a title, a bell.
    fn hand_out(&mut self, outcome: &mut VtFeedOutcome) {
        let mut st = self.proxy.inner.lock();
        st.answer_colors(self.term.colors(), &self.numbered);
        outcome.pty_writes = std::mem::take(&mut st.replies);
        outcome.clipboard_store = st.clipboard_store.take();
        outcome.clipboard_notices = std::mem::take(&mut st.clipboard_notices);
        outcome.clipboard_read = st.clipboard_read.take().map(|read| ClipboardRead {
            after: read.after.min(outcome.pty_writes.len()),
            copied_before: read.copied_before,
            prompt_epoch: self.prompt_epoch,
            reply: read.reply,
        });
        outcome.title = st.title.take();
        outcome.bell = std::mem::take(&mut st.bell);
    }

    /// What came of a step. `dirty`: the screen is another one.
    fn outcome(&mut self, dirty: bool) -> VtFeedOutcome {
        let mut outcome = VtFeedOutcome {
            dirty,
            ..VtFeedOutcome::default()
        };
        self.hand_out(&mut outcome);
        if dirty && !self.search_query.is_empty() {
            self.recompute_search();
        }
        outcome
    }

    /// Lets go of a DEC 2026 frame whose time is up, or of output that has been
    /// held for long enough.
    #[must_use = "programs wait for the replies in it"]
    pub fn flush_stale_sync(&mut self) -> VtFeedOutcome {
        if self.reconnecting.is_some() {
            return self.go_on_reconnecting();
        }
        let late = self.release_late_frame();
        self.outcome(late)
    }

    /// Takes in what one of the shell's marks says. Every byte up to the end
    /// of the mark has been fed, and none after it.
    #[must_use = "what a program copied is in it"]
    pub fn on_shell_mark(&mut self, mark: &ShellMark) -> VtFeedOutcome {
        if let Some(reconnecting) = &mut self.reconnecting {
            reconnecting.mark(mark.clone(), Instant::now());
            return self.go_on_reconnecting();
        }
        self.take_in(mark)
    }

    fn take_in(&mut self, mark: &ShellMark) -> VtFeedOutcome {
        match mark {
            ShellMark::OutputStart { command } => {
                self.activity = PaneActivity::Running;
                let text = command.as_ref().map(|command| command.text.trim());
                self.command = text.unwrap_or_default().into();
                self.draws_frames = false;
            }
            ShellMark::PromptStart { .. }
            | ShellMark::CommandStart { .. }
            | ShellMark::CommandEnd { .. } => {
                self.activity = PaneActivity::Prompt;
                self.command.clear();
                self.draws_frames = false;
            }
            _ => {}
        }
        match mark {
            // A command ended or a prompt starts: whatever a program left
            // behind is over.
            ShellMark::CommandEnd { .. } | ShellMark::PromptStart { .. } => {
                self.recover_at_prompt_boundary()
            }
            ShellMark::Cwd { path, .. } => {
                self.cwd = Some(path.clone());
                VtFeedOutcome {
                    cwd: Some(path.clone()),
                    ..VtFeedOutcome::default()
                }
            }
            ShellMark::Branch { name, .. } => {
                let branch = name.clone().unwrap_or_default();
                self.git_branch = Some(branch.clone());
                VtFeedOutcome {
                    git_branch: Some(branch),
                    ..VtFeedOutcome::default()
                }
            }
            ShellMark::CommandStart { .. }
            | ShellMark::OutputStart { .. }
            | ShellMark::LineReport { .. } => VtFeedOutcome::default(),
        }
    }

    /// Recover cleanly at an OSC 133;D/A shell prompt boundary if a coding
    /// agent exited without closing DEC 2026 sync or leaving alt screen.
    ///
    /// A prompt also ends what the program before it said about pastes: if
    /// bracketed paste is on, or comes on later without being asked for
    /// again, it was that program's output that switched it on, and the shell
    /// now reading may not know the mode at all.
    ///
    /// What a frame held back until now gets no reply: the program that asked
    /// is gone, and the reply would be typed at the prompt. The frame is let
    /// go of all the same, so that the screen is not left behind and nothing
    /// in it (a mode, a request to read the clipboard) takes effect once the
    /// prompt has begun.
    #[must_use = "what a program copied is in it"]
    pub fn recover_at_prompt_boundary(&mut self) -> VtFeedOutcome {
        let mut changed = self.release_frame();
        self.prefilter.end_redraw();
        if self.in_alt_screen() {
            self.keeping_the_view(|processor, term| {
                processor.advance(term, b"\x1b[?1049l\x1b[?25h");
            });
            changed = true;
        }
        self.forget_the_program(changed)
    }

    /// Whoever wrote to the terminal so far is gone: what it asked and is not
    /// answered yet gets no reply. `changed`: the screen is another one.
    fn forget_the_program(&mut self, changed: bool) -> VtFeedOutcome {
        // Whatever the mode is now: only a request read after this prompt
        // began gives the trust back.
        self.paste_mode_unvouched = true;
        self.prompt_epoch = self.prompt_epoch.wrapping_add(1);
        let mut outcome = self.outcome(changed);
        outcome.pty_writes.clear();
        // What was copied before a read that is not answered is still copied.
        let unanswered = outcome.clipboard_read.take();
        if outcome.clipboard_store.is_none() {
            outcome.clipboard_store = unanswered.and_then(|read| read.copied_before);
        }
        outcome
    }

    pub fn resize(&mut self, cols: usize, rows: usize) -> bool {
        let next = GridSize::new(cols, rows);
        if next.cols == self.term.columns() && next.rows == self.term.screen_lines() {
            return false;
        }
        self.term.resize(next);
        if let Some(reconnecting) = &mut self.reconnecting {
            reconnecting.resized(next, Instant::now());
        }
        self.forget_the_oldest_lines();
        if !self.search_query.is_empty() {
            self.recompute_search();
        }
        true
    }

    pub fn scroll_display(&mut self, delta: i32) {
        if delta != 0 {
            self.term.scroll_display(Scroll::Delta(delta));
        }
    }

    pub fn scroll_to_bottom(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
    }

    #[must_use = "programs wait for the replies in it"]
    pub fn clear_scrollback(&mut self) -> VtFeedOutcome {
        self.release_frame();
        if !self.in_alt_screen() {
            let cur_row = self.term.grid().cursor.point.line.0;
            let cur_col = self.term.grid().cursor.point.column.0;
            // Reset any TUI scroll region, scroll lines above the prompt row off
            // into history so the active prompt row lands cleanly at row 0,
            // wipe scrollback + rows below row 0, and restore cursor column.
            let mut seq = String::from("\x1b[r");
            if cur_row > 0 {
                seq.push_str(&format!("\x1b[{cur_row}S"));
            }
            seq.push_str("\x1b[2;1H\x1b[J\x1b[3J");
            seq.push_str(&format!("\x1b[1;{}H", cur_col + 1));
            self.processor.advance(&mut self.term, seq.as_bytes());
        } else {
            self.processor.advance(&mut self.term, b"\x1b[3J");
        }
        self.term.selection = None;
        self.search_active = None;
        self.outcome(true)
    }

    #[must_use = "programs wait for the replies in it"]
    pub fn reset(&mut self) -> VtFeedOutcome {
        self.release_frame();
        self.prefilter = Prefilter::default();
        self.processor.advance(&mut self.term, b"\x1bc");
        // The colors a program has set are not among what that puts back.
        let colors = b"\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07";
        self.processor.advance(&mut self.term, colors);
        self.paste_mode_unvouched = false;
        self.term.selection = None;
        self.search_active = None;
        self.outcome(true)
    }

    // ── A connection made anew ──────────────────────────────────────────────

    /// The session has another connection from here on, in the place of the one
    /// it had. tmux draws the whole screen for it, whose rows are the ones that
    /// stand here already, or those and some more. So what comes is held until
    /// that can be told: see [`crate::reconnect`].
    ///
    /// `told`: the size the host knows. `time`: now, as the user reads a clock.
    ///
    /// A host that draws nothing is waited for as well, which is why this is
    /// not for the first connection of a terminal.
    #[must_use = "what a program copied is in it"]
    pub fn begin_connection(&mut self, told: GridSize, time: String) -> VtFeedOutcome {
        // The connection before this one may have drawn its screen already, and
        // gone on with output that is nowhere else. Its programs hear nothing.
        let held = match self.reconnecting.take() {
            Some(held) if held.can_be_shown() => VtFeedOutcome {
                pty_writes: Vec::new(),
                clipboard_read: None,
                asks_about_pane: None,
                ..self.resync(*held)
            },
            _ => VtFeedOutcome::default(),
        };
        // What the old one left half sent has no end any more.
        let shown = self.release_frame();
        self.processor = Processor::new();
        self.prefilter = Prefilter::default();
        self.connection += 1;
        let misfit = told.cols != self.cols() || told.rows != self.rows();
        self.reconnecting = Some(Box::new(Reconnecting::new(told, misfit, time)));
        held.and(self.forget_the_program(shown))
    }

    /// What the app has found out, after [`VtFeedOutcome::asks_about_pane`] for
    /// `connection`. An answer may be so late that there is another one by then,
    /// of which it says nothing.
    #[must_use = "programs wait for the replies in it"]
    pub fn pane_is(&mut self, connection: u64, facts: PaneFacts) -> VtFeedOutcome {
        let about_this_one = connection == self.connection;
        let Some(reconnecting) = self.reconnecting.as_mut().filter(|_| about_this_one) else {
            return VtFeedOutcome::default();
        };
        reconnecting.answer(facts);
        self.go_on_reconnecting()
    }

    fn go_on_reconnecting(&mut self) -> VtFeedOutcome {
        let Some(mut reconnecting) = self.reconnecting.take() else {
            return VtFeedOutcome::default();
        };
        match reconnecting.next(Instant::now()) {
            step @ (Step::Wait | Step::Ask) => {
                self.reconnecting = Some(reconnecting);
                VtFeedOutcome {
                    asks_about_pane: (step == Step::Ask).then_some(self.connection),
                    ..VtFeedOutcome::default()
                }
            }
            Step::Forget => VtFeedOutcome::default(),
            Step::HandOn => self.show_held(*reconnecting),
            Step::Compare => self.resync(*reconnecting),
        }
    }

    /// What the pane was doing before its connection was lost, where its host
    /// says that it does `is` now.
    fn activity_before(&self, is: PaneActivity) -> PaneActivity {
        let picture = self.in_alt_screen() || runs_a_screen_program(&self.command);
        let full_screen = picture
            || runs_an_agent(&self.command)
            || self.draws_frames
            || self.mouse_mode_active()
            || self.activity == PaneActivity::Tui;
        // Where it has ended meanwhile, the picture of a pager goes with it. An
        // agent writes below the prompt like any other command, and a frame or
        // the mouse left on tells nothing about the rows: those are output, and
        // output stays.
        if full_screen && (picture || is != PaneActivity::Prompt) {
            return PaneActivity::Tui;
        }
        match self.activity {
            PaneActivity::Tui => PaneActivity::Running,
            other => other,
        }
    }

    /// Puts the new screen in the place of the old one.
    fn resync(&mut self, mut reconnecting: Reconnecting) -> VtFeedOutcome {
        let facts = reconnecting.facts;
        let shell_age = self.shell_since.elapsed().unwrap_or_default();
        let new_shell = facts.no_tmux
            || facts
                .session_age
                .is_some_and(|age| age.saturating_add(SHELL_AGE_SLACK) < shell_age);
        let was = self.activity_before(facts.activity);
        if self.in_alt_screen() {
            self.write(b"\x1b[?1049l");
        }
        let plan = plan_resync(&ResyncInput {
            before: &screen_of(&self.term, 0),
            now: &reconnecting.screen(),
            was,
            // Nobody was there to say it. A program that had the whole screen
            // has drawn it, and one that it has no longer is seen next time.
            is: if facts.lost { was } else { facts.activity },
            new_shell,
            undrawn: facts.no_tmux && !reconnecting.wipes(),
            resized: reconnecting.misfit || reconnecting.rows() != self.rows(),
        });

        let selected = self.what_is_selected();
        self.make_room(&plan, &reconnecting.time);
        if new_shell {
            self.shell_since = SystemTime::now();
        }
        if new_shell || facts.activity != PaneActivity::Unknown {
            self.activity = facts.activity;
            self.draws_frames = false;
            if facts.activity != was {
                self.command.clear();
            }
        }
        // The place is empty. tmux clears it all the same before it draws.
        self.prefilter.clears_in_place = usize::from(!facts.no_tmux);
        let outcome = self.show_held(reconnecting);
        self.prefilter.clears_in_place = 0;

        if let Some(selected) = selected {
            self.select_again(selected);
        }
        self.draws_again_until = Some(Instant::now() + DRAWS_AGAIN);
        outcome
    }

    fn what_is_selected(&mut self) -> Option<Selected> {
        Some(Selected {
            text: self.selected_text()?,
            selection: self.term.selection.clone()?,
            history: self.view().history,
        })
    }

    /// Selects the same text as before, where it still stands after its rows
    /// were drawn anew. Elsewhere nothing is selected.
    fn select_again(&mut self, before: Selected) {
        let text = Some(before.text);
        if self.selected_text() == text {
            return;
        }
        let come = self.view().history as i32 - before.history as i32;
        let screen = Line(0)..Line(self.rows() as i32);
        self.term.selection = before.selection.rotate(&self.term, &screen, come);
        if self.selected_text() != text {
            self.term.selection = None;
        }
    }

    /// Takes the old screen out of the way of the new one, and with it what the
    /// old connection had switched on.
    fn make_room(&mut self, plan: &ResyncPlan, time: &str) {
        let bottom = self.rows();
        let mut room = b"\x1b[?1000;1002;1003;1005;1006l".to_vec();
        room.extend_from_slice(SOFT_RESET);
        // Line feeds, and no scroll sequence: they fill the scrollback.
        room.extend_from_slice(format!("\x1b[{bottom}H").as_bytes());
        room.extend(std::iter::repeat_n(b'\n', plan.scroll));
        if let Some(divider) = plan.divider {
            let text = divider_text(divider, self.cols(), time);
            let row = plan.row.unwrap_or(0) + 1;
            room.extend_from_slice(format!("\x1b[{row}H\x1b[2m{text}\x1b[m\x1b[K").as_bytes());
        }
        room.extend_from_slice(
            match plan {
                // The shell goes on below the line.
                ResyncPlan { row: Some(_), .. } => b"\r\n".to_vec(),
                // The line leaves with the old screen.
                ResyncPlan {
                    divider: Some(_), ..
                } => format!("\x1b[{bottom}H\n\x1b[H\x1b[J").into_bytes(),
                // The rows that stay are drawn anew. Nothing is left for tmux to
                // clear, which would push it up into the scrollback.
                _ => b"\x1b[H\x1b[J".to_vec(),
            }
            .as_slice(),
        );
        self.write(&room);
    }

    /// Writes what the terminal itself has to say.
    fn write(&mut self, bytes: &[u8]) {
        self.keeping_the_view(|processor, term| processor.advance(term, bytes));
    }

    /// Shows what was held as if it came now.
    fn show_held(&mut self, reconnecting: Reconnecting) -> VtFeedOutcome {
        let (misfits, rest) = reconnecting.into_held();
        let mut outcome = VtFeedOutcome {
            dirty: true,
            ..VtFeedOutcome::default()
        };
        // What was drawn for another size is drawn where it leaves no trace. What
        // it switched on and asked for counts all the same.
        if !misfits.is_empty() {
            let mut marks = Vec::new();
            self.write(b"\x1b[?1049h");
            for held in misfits {
                match held {
                    Held::Output(bytes) => outcome = outcome.and(self.show(&bytes)),
                    Held::Mark(mark) => marks.push(mark),
                    Held::Resized => {}
                }
            }
            self.release_frame();
            self.processor = Processor::new();
            let clears = self.prefilter.clears_in_place;
            self.prefilter = Prefilter::clearing_in_place(clears);
            self.write(b"\x1b[?1049l");
            for mark in marks {
                outcome = outcome.and(self.take_in(&mark));
            }
        }
        for held in rest {
            match held {
                Held::Output(bytes) => outcome = outcome.and(self.show(&bytes)),
                Held::Mark(mark) => outcome = outcome.and(self.take_in(&mark)),
                Held::Resized => {}
            }
        }
        outcome
    }

    // ── Selection ──────────────────────────────────────────────────────────

    fn viewport_to_point(&self, col: usize, row: usize) -> Point {
        let cols = self.term.columns().max(1);
        let rows = self.term.screen_lines().max(1);
        let c = col.min(cols - 1);
        let r = row.min(rows - 1);
        let display_offset = self.term.grid().display_offset() as i32;
        Point::new(Line(r as i32 - display_offset), Column(c))
    }

    pub fn start_selection(&mut self, col: usize, row: usize, click_count: usize, side: Side) {
        let ty = match click_count {
            2 => SelectionType::Semantic,
            3.. => SelectionType::Lines,
            _ => SelectionType::Simple,
        };
        let point = self.viewport_to_point(col, row);
        self.term.selection = Some(Selection::new(ty, point, side));
    }

    pub fn update_selection(&mut self, col: usize, row: usize, side: Side) {
        let point = self.viewport_to_point(col, row);
        if let Some(ref mut sel) = self.term.selection {
            sel.update(point, side);
        }
    }

    pub fn clear_selection(&mut self) {
        self.term.selection = None;
    }

    pub fn select_all(&mut self) {
        let grid = self.term.grid();
        let top = Line(-(grid.history_size() as i32));
        let bottom = Line(grid.screen_lines().saturating_sub(1) as i32);
        let last_col = Column(grid.columns().saturating_sub(1));
        let mut sel = Selection::new(
            SelectionType::Simple,
            Point::new(top, Column(0)),
            Side::Left,
        );
        sel.update(Point::new(bottom, last_col), Side::Right);
        self.term.selection = Some(sel);
    }

    pub fn selected_text(&mut self) -> Option<String> {
        let selected = self.term.selection.as_ref()?.to_range(&self.term)?;
        // A row can begin with the second half of a wide character: a program has
        // deleted the first. alacritty looks for that one in front of the row, and
        // then takes nothing of it.
        for line in selected.start.line.0..=selected.end.line.0 {
            let first = &mut self.term.grid_mut()[Line(line)][Column(0)];
            first.flags.remove(Flags::WIDE_CHAR_SPACER);
        }
        self.term.selection_to_string().filter(|s| !s.is_empty())
    }

    /// Says that this session's shell runs inside a terminal multiplexer.
    ///
    /// A multiplexer switches bracketed paste on for itself when it attaches
    /// and leaves it on, whatever runs in its panes, so the mode says nothing
    /// about the program that will get the paste.
    pub fn set_multiplexed(&mut self, multiplexed: bool) {
        self.multiplexed = multiplexed;
    }

    /// What a paste is written to right now.
    ///
    /// Markers go around a paste whenever bracketed paste is on. Whether the
    /// receiver also takes the paste as one block is a narrower question: the
    /// mode must have been asked for since the last prompt began. A shell
    /// that brackets pastes asks again at every prompt, after its prompt
    /// marks; one that does not never asks, so a mode left on by an earlier
    /// program's output (a file shown on the screen is enough) does not count
    /// for it. Without prompt marks there is nothing to measure against and
    /// the mode is taken at its word.
    pub fn paste_target(&self) -> PasteTarget {
        let wrap = self.bracketed_paste_active();
        PasteTarget {
            wrap,
            line_safe: wrap && !self.paste_mode_unvouched && !self.multiplexed,
        }
    }

    /// Decides what pasting `paste` does, without writing anything. It comes
    /// cleaned, because cleaning a large text takes a while and the output of
    /// the session waits for its engine.
    ///
    /// `confirmed` holds the reasons the user has already agreed to. The
    /// paste goes ahead only if every reason that holds now is among them, so
    /// a paste agreed to while the receiver took it as one block is asked
    /// about again if that changed in the meantime.
    pub fn plan_paste(
        &self,
        paste: PasteText,
        confirm_multiline: bool,
        confirmed: &[PasteReason],
    ) -> PastePlan {
        let target = self.paste_target();
        match decide_paste(&paste, target.line_safe, confirm_multiline) {
            PasteDecision::Empty => PastePlan::Empty,
            PasteDecision::TooLarge => PastePlan::TooLarge {
                bytes: paste.bytes(),
            },
            PasteDecision::Confirm(reasons)
                if reasons.iter().any(|reason| !confirmed.contains(reason)) =>
            {
                let length = paste.body(target.line_safe).len();
                let mut text = paste.text;
                text.truncate(length);
                PastePlan::Confirm {
                    lines: count_lines(&text),
                    text,
                    removed: paste.removed,
                    reasons,
                }
            }
            PasteDecision::Confirm(_) | PasteDecision::Send => {
                PastePlan::Send(encode_paste(&paste, target))
            }
        }
    }

    /// The bytes a paste of `text` writes to the PTY right now: cleaned, with
    /// CR line ends, and inside markers when bracketed paste is on.
    pub fn format_paste(&self, text: &str) -> Vec<u8> {
        let paste = sanitize_paste(text);
        let target = self.paste_target();
        if paste.body(target.line_safe).is_empty() {
            return Vec::new();
        }
        encode_paste(&paste, target)
    }

    // ── Search ─────────────────────────────────────────────────────────────

    pub fn search(&mut self, query: &str, case_sensitive: bool, forward: bool) -> SearchStatus {
        let same_query = self.search_query == query && self.search_case_sensitive == case_sensitive;
        if !same_query {
            self.search_query = query.to_string();
            self.search_case_sensitive = case_sensitive;
            self.recompute_search();
            if self.search_matches.is_empty() {
                self.search_active = None;
                return SearchStatus::default();
            }
            // Start near the bottom (most recent output).
            let idx = if forward {
                0
            } else {
                self.search_matches.len() - 1
            };
            self.search_active = Some(idx);
            self.scroll_to_match(idx);
            return SearchStatus {
                active_index: idx,
                total: self.search_matches.len(),
            };
        }

        if self.search_matches.is_empty() {
            self.search_active = None;
            return SearchStatus::default();
        }
        let total = self.search_matches.len();
        let next = match self.search_active {
            Some(cur) if forward => (cur + 1) % total,
            Some(cur) => (cur + total - 1) % total,
            None => {
                if forward {
                    0
                } else {
                    total - 1
                }
            }
        };
        self.search_active = Some(next);
        self.scroll_to_match(next);
        SearchStatus {
            active_index: next,
            total,
        }
    }

    pub fn clear_search(&mut self) {
        self.search_query.clear();
        self.search_matches.clear();
        self.search_active = None;
    }

    fn recompute_search(&mut self) {
        self.search_matches.clear();
        if self.search_query.is_empty() {
            self.search_active = None;
            return;
        }
        let needle = if self.search_case_sensitive {
            self.search_query.clone()
        } else {
            self.search_query.to_lowercase()
        };
        let needle_chars: Vec<char> = needle.chars().collect();
        if needle_chars.is_empty() {
            return;
        }
        let grid = self.term.grid();
        let history = grid.history_size() as i32;
        let rows = grid.screen_lines() as i32;
        let cols = grid.columns();
        for line_idx in -history..rows {
            let row = &grid[Line(line_idx)];
            let mut line_chars: Vec<char> = Vec::with_capacity(cols);
            for col in 0..cols {
                let cell = &row[Column(col)];
                let ch = if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                    '\0'
                } else if self.search_case_sensitive {
                    cell.c
                } else {
                    cell.c.to_lowercase().next().unwrap_or(cell.c)
                };
                line_chars.push(ch);
            }
            if line_chars.len() < needle_chars.len() {
                continue;
            }
            let mut start = 0;
            while start + needle_chars.len() <= line_chars.len() {
                if line_chars[start..start + needle_chars.len()] == needle_chars[..] {
                    self.search_matches.push(SearchMatch {
                        line: line_idx,
                        start_col: start,
                        end_col: start + needle_chars.len(),
                    });
                    start += needle_chars.len();
                } else {
                    start += 1;
                }
            }
        }
        if let Some(active) = self.search_active {
            if self.search_matches.is_empty() {
                self.search_active = None;
            } else if active >= self.search_matches.len() {
                self.search_active = Some(self.search_matches.len() - 1);
            }
        }
    }

    fn scroll_to_match(&mut self, index: usize) {
        let Some(m) = self.search_matches.get(index).copied() else {
            return;
        };
        let rows = self.term.screen_lines() as i32;
        let target_offset = if m.line < 0 {
            (-m.line + rows / 2).max(0) as usize
        } else {
            0
        };
        let cur = self.term.grid().display_offset();
        let delta = target_offset as i32 - cur as i32;
        if delta != 0 {
            self.term.scroll_display(Scroll::Delta(delta));
        }
    }

    /// Export recent terminal text for Assist / diagnostics.
    pub fn recent_text(&self, max_lines: usize) -> String {
        let grid = self.term.grid();
        let history = grid.history_size() as i32;
        let rows = grid.screen_lines() as i32;
        let start = (rows - max_lines as i32).max(-history);
        let mut lines: Vec<String> = (start..rows)
            .map(|line| text_of(&self.term, line).trim_end().to_owned())
            .collect();
        while lines.last().is_some_and(|l| l.is_empty()) {
            lines.pop();
        }
        lines.join("\n")
    }

    /// What colors the character `ch` of `cell` goes by, and the cell's own
    /// background. `highlight` lies over that one, if there is one.
    ///
    /// Each step is as in the row factory of xterm.js and in
    /// `apps/ui/src/terminal/theme/drawText.ts`, which colors its text.
    fn colors_of(&self, cell: &Cell, ch: char, highlight: Option<Rgb8>) -> (Glyph, Rgb8) {
        let flags = cell.flags;
        let (mut text, mut back) = (cell.fg, cell.bg);
        // First reverse video, then bold: it is the color that is drawn as
        // text that bold makes a bright one.
        if flags.contains(Flags::INVERSE) {
            std::mem::swap(&mut text, &mut back);
        }
        let mut number = number_of(text);
        if flags.contains(Flags::BOLD) {
            number = number.map(|index| if index < 8 { index + 8 } else { index });
        }
        // Default text in reverse video is in the color of the background. On a
        // highlight, which takes the place of the reversed background, the text
        // color is the one that can be read.
        if number == Some(BACKGROUND) && highlight.is_some() {
            number = Some(FOREGROUND);
        }
        let resolve = |color, number: Option<usize>| match (color, number) {
            (_, Some(index)) => self.color(index),
            (Color::Spec(Rgb { r, g, b }), _) => [r, g, b],
            _ => self.color(FOREGROUND),
        };
        // A color that a program set to its own liking is not the theme's.
        let of_the_theme = |index: &usize| self.term.colors()[*index].is_none();
        let ansi = |index: usize| u8::try_from(index).ok().filter(|&index| index < 16);

        let behind = number_of(back);
        let own = resolve(back, behind);
        let on = behind
            .filter(of_the_theme)
            .and_then(ansi)
            .filter(|_| highlight.is_none());
        let ink = match number {
            Some(BACKGROUND) => on.map(|_| BACKGROUND_INK),
            Some(index) if !of_the_theme(&index) => None,
            Some(FOREGROUND) => Some(DEFAULT_INK),
            Some(index) => ansi(index),
            None => None,
        };
        let glyph = Glyph {
            color: resolve(text, number),
            ink,
            back: highlight.unwrap_or(own),
            on,
            dim: flags.contains(Flags::DIM),
            shape: is_shape(ch),
        };
        (glyph, own)
    }

    /// The color that a program gave the underline of `cell`. It stays as it is
    /// on a highlight and whatever contrast text is held to, as in xterm.js.
    fn underline_color_of(&self, cell: &Cell) -> Option<Rgb8> {
        let color = cell.underline_color()?;
        Some(match (color, number_of(color)) {
            (Color::Spec(Rgb { r, g, b }), _) => [r, g, b],
            (_, Some(index)) if index < 8 && cell.flags.contains(Flags::BOLD) => {
                self.color(index + 8)
            }
            (_, index) => self.color(index.unwrap_or(FOREGROUND)),
        })
    }

    /// Produce a flat, lock-free frame snapshot for the Metal GPU renderer.
    pub fn snapshot(&self, focused: bool, cursor_blink_on: bool) -> RenderSnapshot {
        // Not `renderable_content()`: with the cursor on the second half of a
        // wide character it steps back one column, and out of the grid where a
        // program has left such a half in the first one.
        let grid = self.term.grid();
        let cols = self.term.columns();
        let rows = self.term.screen_lines();
        let display_offset = grid.display_offset();
        let history_size = grid.history_size();
        let selection = self.term.selection.as_ref();
        let selection = selection.and_then(|selection| selection.to_range(&self.term));
        let show_cursor_mode = self.term.mode().contains(TermMode::SHOW_CURSOR);
        let alt_screen = self.term.mode().contains(TermMode::ALT_SCREEN);

        let selection_bg = if focused {
            self.palette.selection_bg
        } else {
            self.palette.selection_inactive_bg
        };
        let search_active_bg = self.palette.search_active_bg;
        let search_match_bg = self.palette.search_match_bg;
        let highlights = [search_active_bg, selection_bg, search_match_bg].map(Rgba::to_rgb8);
        let mut last = None;

        let mut cells = Vec::with_capacity(cols * rows);
        let active_match = self
            .search_active
            .and_then(|idx| self.search_matches.get(idx).copied());

        for indexed in grid.display_iter() {
            let line = indexed.point.line.0;
            let col = indexed.point.column.0;
            let view_row = line + display_offset as i32;
            if view_row < 0 || view_row >= rows as i32 || col >= cols {
                continue;
            }
            let cell = indexed.cell;
            let flags = cell.flags;

            let selected = selection.is_some_and(|range| range.contains(indexed.point));
            let mut search_match = false;
            let mut search_active = false;
            if !self.search_matches.is_empty() {
                if let Some(am) = active_match
                    && am.line == line
                    && col >= am.start_col
                    && col < am.end_col
                {
                    search_active = true;
                    search_match = true;
                } else if self
                    .search_matches
                    .iter()
                    .any(|m| m.line == line && col >= m.start_col && col < m.end_col)
                {
                    search_match = true;
                }
            }

            // What is hidden is not drawn, whatever lies behind it: a highlight
            // would show it otherwise.
            let hidden = flags.contains(Flags::HIDDEN);
            let ch = if hidden { ' ' } else { cell.c };
            let highlight = if search_active {
                Some(highlights[0])
            } else if selected {
                Some(highlights[1])
            } else if search_match {
                Some(highlights[2])
            } else {
                None
            };
            // Cells that look alike lie side by side.
            let look = (
                cell.fg,
                cell.bg,
                flags & COLORED_BY,
                highlight,
                is_shape(ch),
            );
            let (fg, bg) = match last {
                Some((before, colors)) if before == look => colors,
                _ => {
                    let (glyph, bg) = self.colors_of(cell, ch, highlight);
                    let fg = self.text_colors.color_of(&glyph);
                    (opaque(fg), opaque(bg))
                }
            };
            last = Some((look, (fg, bg)));

            let zerowidth = cell
                .zerowidth()
                .filter(|zw| !zw.is_empty() && !hidden)
                .map(|zw| zw.to_vec());

            let (underline, underline_color) = if flags.intersects(Flags::ALL_UNDERLINES) {
                (Underline::of(flags), self.underline_color_of(cell))
            } else {
                (Underline::None, None)
            };

            cells.push(RenderCell {
                col: col as u16,
                row: view_row as u16,
                ch,
                zerowidth,
                fg,
                bg,
                bold: flags.contains(Flags::BOLD),
                italic: flags.contains(Flags::ITALIC),
                underline,
                underline_color,
                strikeout: flags.contains(Flags::STRIKEOUT),
                wide: flags.contains(Flags::WIDE_CHAR),
                wide_spacer: flags.contains(Flags::WIDE_CHAR_SPACER),
                selected,
                search_match,
                search_active,
            });
        }

        let mut cursor = grid.cursor.point;
        if grid[cursor].flags.contains(Flags::WIDE_CHAR_SPACER) {
            cursor.column.0 = cursor.column.0.saturating_sub(1);
        }
        let cursor_view_row = cursor.line.0 + display_offset as i32;
        let cursor_in_viewport = cursor_view_row >= 0 && cursor_view_row < rows as i32;
        let cursor_shape = self.term.cursor_style().shape;
        let shape = match cursor_shape {
            CursorShape::Beam => CursorStylePref::Bar,
            CursorShape::Underline => CursorStylePref::Underline,
            CursorShape::Block => self.cursor_pref,
            CursorShape::HollowBlock => CursorStylePref::Block,
            CursorShape::Hidden => self.cursor_pref,
        };
        let cursor_visible = show_cursor_mode
            && cursor_shape != CursorShape::Hidden
            && cursor_in_viewport
            && (!focused || cursor_blink_on);

        RenderSnapshot {
            cols,
            rows,
            background: opaque(self.color(BACKGROUND)),
            cursor_color: opaque(self.color(CURSOR)),
            cursor_text: self.palette.cursor_text,
            selection_bg,
            search_match_bg,
            search_active_bg,
            scrollbar_thumb: self.palette.scrollbar_thumb,
            cells,
            cursor: RenderCursor {
                col: cursor.column.0.min(cols.saturating_sub(1)) as u16,
                row: cursor_view_row.clamp(0, rows.saturating_sub(1) as i32) as u16,
                shape,
                visible: cursor_visible,
                wide: grid[cursor].flags.contains(Flags::WIDE_CHAR),
            },
            display_offset,
            history_size,
            focused,
            alt_screen,
        }
    }
}

/// A session and the clock of its host count in whole seconds, and a shell takes
/// a while to start.
const SHELL_AGE_SLACK: Duration = Duration::from_secs(3);

/// How long after a connection was made anew its screen may be drawn again.
const DRAWS_AGAIN: Duration = Duration::from_secs(10);

/// What was selected before rows were drawn anew.
struct Selected {
    text: String,
    selection: Selection,
    /// How long the history was then.
    history: usize,
}

/// The command's first word, without `sudo` and its options before it and
/// without the directory that the program is in.
fn program_of(command: &str) -> &str {
    let mut words = command.split_whitespace().peekable();
    if words.next_if_eq(&"sudo").is_some() {
        while words.next_if(|word| word.starts_with('-')).is_some() {}
    }
    let program = words.next().unwrap_or_default();
    program.rsplit('/').next().unwrap_or_default()
}

/// An agent of the command line: `AGENT_COMMAND_RE` in
/// `apps/ui/src/terminal/blocks.ts`.
fn runs_an_agent(command: &str) -> bool {
    let program = command.split_whitespace().next().unwrap_or_default();
    ["claude", "codex", "gemini", "agy", "opencode", "aider"].contains(&program)
}

/// A program that takes the whole screen and says nothing of it that comes
/// through tmux: `SCREEN_COMMAND_RE` in `apps/ui/src/terminal/blocks.ts`.
fn runs_a_screen_program(command: &str) -> bool {
    #[rustfmt::skip]
    const PROGRAMS: &[&str] = &[
        "vi", "vim", "nvim", "vimdiff", "nano", "pico", "emacs", "micro", "helix", "hx", "less",
        "more", "most", "man", "htop", "btop", "top", "atop", "glances", "nmon", "iotop", "iftop",
        "nethogs", "ranger", "mc", "lazygit", "lazydocker", "tig", "k9s", "tmux", "screen",
        "zellij", "watch", "journalctl", "ncdu", "cmus", "mutt", "neomutt", "weechat", "irssi",
        "nvtop",
    ];
    let program = program_of(command);
    PROGRAMS.contains(&program)
}

/// What of a cell's flags its colors depend on.
const COLORED_BY: Flags = Flags::INVERSE.union(Flags::BOLD).union(Flags::DIM);

fn opaque([r, g, b]: Rgb8) -> Rgba {
    Rgba::from_rgb(r, g, b)
}

/// The color of this number, one of `NUMBERED`: what a program set it to, else
/// the theme's.
fn color_in(set: &Colors, theme: &[Rgb8; NUMBERED], index: usize) -> Rgb8 {
    match set[index] {
        Some(Rgb { r, g, b }) => [r, g, b],
        None => theme[index],
    }
}

/// What an operating system command ends with, or the first byte of that.
const ENDS_COMMAND: [u8; 2] = [0x07, 0x1b];

/// Where the first question in `bytes` ends that can be one about a color: a
/// command whose last character is a question mark.
fn end_of_question(bytes: &[u8]) -> Option<usize> {
    // Nearly all output has none. Whole blocks are looked over at once.
    let [bell, escape] = ENDS_COMMAND;
    let is_one = |pair: &[u8]| (pair[0] == b'?') & ((pair[1] == bell) | (pair[1] == escape));
    let mut from = 0;
    while from + 1 < bytes.len() {
        let block = &bytes[from..bytes.len().min(from + 513)];
        if block
            .windows(2)
            .fold(false, |found, pair| found | is_one(pair))
        {
            return block.windows(2).position(is_one).map(|at| from + at + 2);
        }
        from += 512;
    }
    None
}

/// The number of a color that a cell names. None for a 24-bit one.
///
/// The core has numbers of its own behind that of the cursor, for dim and
/// bright kinds of the theme's colors. No program can put one into a cell;
/// they would be default text here.
fn number_of(color: Color) -> Option<usize> {
    match color {
        Color::Spec(_) => None,
        Color::Indexed(index) => Some(usize::from(index)),
        Color::Named(named) => Some(match named as usize {
            index if index < NUMBERED => index,
            _ => FOREGROUND,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::{ClipboardNotice, OSC52_MAX_BYTES, Osc52Policy};
    use crate::paste::{PasteReason, PasteTarget, sanitize_paste};
    use ssh_client_core::terminal::{Segment, ShellMarkParser, segment};

    #[test]
    fn a_grid_size_is_bounded_whatever_is_asked_for() {
        let pair = |size: GridSize| (size.cols, size.rows);
        for (cols, rows) in [
            (usize::MAX, usize::MAX),
            (u32::MAX as usize, u32::MAX as usize),
            (MAX_GRID_COLS + 1, MAX_GRID_ROWS + 1),
        ] {
            assert_eq!(
                pair(GridSize::new(cols, rows)),
                (MAX_GRID_COLS, MAX_GRID_ROWS),
                "asked for {cols} x {rows}"
            );
        }
        // The floor and every size up to the bound are left alone.
        assert_eq!(pair(GridSize::new(0, 0)), (2, 1));
        assert_eq!(pair(GridSize::new(80, 24)), (80, 24));
        assert_eq!(
            pair(GridSize::new(MAX_GRID_COLS, MAX_GRID_ROWS)),
            (MAX_GRID_COLS, MAX_GRID_ROWS)
        );
    }

    #[test]
    fn an_engine_asked_for_an_absurd_grid_gets_the_largest_one() {
        // A session can be opened with any 32-bit column and row count.
        let absurd = u32::MAX as usize;
        let mut eng = TerminalEngine::with_defaults(absurd, absurd);
        assert_eq!((eng.cols(), eng.rows()), (MAX_GRID_COLS, MAX_GRID_ROWS));
        eng.resize(80, 24);
        assert_eq!((eng.cols(), eng.rows()), (80, 24));
        eng.resize(usize::MAX, usize::MAX);
        assert_eq!((eng.cols(), eng.rows()), (MAX_GRID_COLS, MAX_GRID_ROWS));
    }

    const MARK_KEY: &str = "00112233445566778899aabbccddeeff";

    /// What a shell writes at a prompt in a repository, with the session's
    /// key in its marks. Whoever has the key can write marks.
    fn keyed_prompt() -> String {
        format!(
            "\x1b]133;D;0;k={MARK_KEY}\x07\
             \x1b]7;file://host/srv/a%20b\x07\
             \x1b]133;G;main;cwd=file://host/srv/a%20b;k={MARK_KEY}\x07\
             \x1b]133;A;v=2;sh=zsh;bp=1;k={MARK_KEY}\x07$ \
             \x1b]133;B;k={MARK_KEY}\x07"
        )
    }

    /// Feeds `output` as the output pump does, the marks one by one between
    /// the bytes around them, and says what came of each step.
    fn feed_as_the_pump_does(
        eng: &mut TerminalEngine,
        marks: &mut ShellMarkParser,
        output: &[u8],
    ) -> Vec<VtFeedOutcome> {
        segment(marks, output)
            .into_iter()
            .map(|part| match part {
                Segment::Data(range) => eng.feed(&output[range]),
                Segment::Mark(mark) => eng.on_shell_mark(&mark),
            })
            .collect()
    }

    #[test]
    fn the_engine_reads_no_marks_from_the_output() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        let out = eng.feed(keyed_prompt().as_bytes());
        let shown = format!("{out:?}");
        assert!(!shown.contains(MARK_KEY), "{shown}");
        assert!(out.dirty);
        assert_eq!((out.cwd, out.git_branch), (None, None));
        assert_eq!((&eng.cwd, &eng.git_branch), (&None, &None));
        assert_eq!((eng.recent_text(24).as_str(), eng.prompt_epoch()), ("$", 0));
    }

    #[test]
    fn the_directory_and_the_branch_are_what_the_marks_say() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        // Without a key. Where a mark has one is between the shell and the
        // parser, and the engine gets the same mark either way.
        let mut marks = ShellMarkParser::default();
        let mut told = Vec::new();
        for output in [
            "\x1b]133;D;0\x07\x1b]7;file://host/srv/a%20b\x07\x1b]133;G;main\x07\
             \x1b]133;A;v=2;sh=zsh;bp=1\x07$ \x1b]133;B\x07",
            // Out of the repository.
            "\x1b]7;file://host/srv\x07\x1b]133;G;\x07",
        ] {
            for out in feed_as_the_pump_does(&mut eng, &mut marks, output.as_bytes()) {
                told.extend(out.cwd.map(|cwd| format!("in {cwd}")));
                told.extend(out.git_branch.map(|branch| format!("on {branch:?}")));
            }
        }
        assert_eq!(told, ["in /srv/a b", "on \"main\"", "in /srv", "on \"\""]);
        assert_eq!(eng.cwd.as_deref(), Some("/srv"));
        assert_eq!(eng.git_branch.as_deref(), Some(""));
    }

    #[test]
    fn a_prompt_mark_leaves_the_screen_a_program_left_behind() {
        let end = ShellMark::CommandEnd { exit_code: None };
        let start = ShellMark::PromptStart { integration: None };
        for (mark, over) in [
            (&end, true),
            (&start, true),
            (&ShellMark::CommandStart { keyed: true }, false),
            (&ShellMark::OutputStart { command: None }, false),
            (
                &ShellMark::Cwd {
                    host: String::new(),
                    path: "/".into(),
                    verified: false,
                },
                false,
            ),
            (
                &ShellMark::Branch {
                    name: None,
                    detached: false,
                    verified: false,
                },
                false,
            ),
            (&ShellMark::LineReport { body: "z".into() }, false),
        ] {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            // A program drew a screen of its own, hid the cursor and died.
            eng.feed(b"before\r\n\x1b[?1049h\x1b[?25lprogram");
            assert!(eng.in_alt_screen());
            let epoch = eng.prompt_epoch();

            let out = eng.on_shell_mark(mark);
            assert_eq!(out.dirty, over, "{mark:?}");
            assert_eq!(eng.in_alt_screen(), !over, "{mark:?}");
            assert_eq!(eng.mode().contains(TermMode::SHOW_CURSOR), over, "{mark:?}");
            assert_eq!(eng.prompt_epoch() - epoch, u64::from(over), "{mark:?}");
            let text = if over { "before" } else { "program" };
            assert_eq!(eng.recent_text(24).trim(), text, "{mark:?}");
        }
    }

    #[test]
    fn bracketed_paste_wraps_and_guards_breakout() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"\x1b[?2004h");
        assert!(eng.bracketed_paste_active());
        let pasted = eng.format_paste("line1\nline2\x1b[201~evil");
        assert_eq!(pasted, b"\x1b[200~line1\rline2evil\x1b[201~");
    }

    /// How often the end marker of a bracketed paste occurs in `bytes`.
    fn end_markers(bytes: &[u8]) -> usize {
        bytes.windows(6).filter(|w| *w == b"\x1b[201~").count()
    }

    #[test]
    fn a_paste_cannot_leave_the_bracket() {
        let hostile = [
            "a\x1b[201~\nid\n",
            // Taking the inner marker out joins the pieces around it into a
            // new one.
            "a \x1b[20\x1b[201~1~\nid\n",
            "a\x1b[20\x1b[20\x1b[201~1~1~\nid\n",
            // So does taking out any other sequence.
            "a\x1b[20\x1b[0m1~\nid\n",
            // The one-character form of the introducer.
            "a\u{9b}201~\nid\n",
        ];
        for text in hostile {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.feed(b"\x1b[?2004h");
            let out = eng.format_paste(text);
            let shown = String::from_utf8_lossy(&out).into_owned();
            assert!(
                out.starts_with(b"\x1b[200~") && out.ends_with(b"\x1b[201~"),
                "{text:?} -> {shown:?}"
            );
            assert_eq!(end_markers(&out), 1, "{text:?} -> {shown:?}");
            let body = &out[6..out.len() - 6];
            assert!(
                !body.contains(&0x1b) && !shown.contains('\u{9b}'),
                "{text:?} -> {shown:?}"
            );
        }
    }

    #[test]
    fn a_paste_carries_no_control_codes() {
        // Ctrl-C, Ctrl-D, Ctrl-U, Ctrl-Z, DEL and a C1 code.
        let text = "a\x03b\x04c\x15d\x1ae\x7ff\u{85}g";
        let mut eng = TerminalEngine::with_defaults(80, 24);
        assert_eq!(eng.format_paste(text), b"abcdefg");
        eng.feed(b"\x1b[?2004h");
        assert_eq!(eng.format_paste(text), b"\x1b[200~abcdefg\x1b[201~");
    }

    /// Feeds `stream` the way the output pump does: up to the end of each
    /// command-end and prompt-start mark, then the prompt boundary, then on.
    fn feed_with_prompt_boundaries(eng: &mut TerminalEngine, stream: &[u8]) {
        let is_boundary = |at: usize| {
            stream[at..].starts_with(b"\x1b]133;D") || stream[at..].starts_with(b"\x1b]133;A")
        };
        let mut fed = 0;
        let mut at = 0;
        while at < stream.len() {
            if is_boundary(at) {
                let end = at + stream[at..].iter().position(|&b| b == 0x07).expect("BEL") + 1;
                eng.feed(&stream[fed..end]);
                let _ = eng.recover_at_prompt_boundary();
                fed = end;
                at = end;
            } else {
                at += 1;
            }
        }
        eng.feed(&stream[fed..]);
    }

    /// What the shipped hooks write when a command has ended, as recorded
    /// from zsh 5.9 and bash 3.2: the reset of the modes a program may have
    /// left on (bracketed paste is not among them), then the marks.
    const PROMPT_MARKS: &[u8] = b"\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\
\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\
\x1b]133;B\x07\x1b]7;file://host/home/user\x07";

    /// A command whose output switches bracketed paste on and leaves it on.
    const HOSTILE_OUTPUT: &[u8] = b"\x1b]133;C\x07hostile\x1b[?2004hdone\r\n";

    const UNBRACKETED: PasteTarget = PasteTarget {
        wrap: true,
        line_safe: false,
    };

    #[test]
    fn a_mode_left_on_by_output_does_not_vouch_for_the_next_prompt() {
        // bash 3.2 never asks for bracketed paste. Its prompt follows output
        // that switched the mode on, and nothing switches it off again.
        let mut bash = TerminalEngine::with_defaults(80, 24);
        feed_with_prompt_boundaries(&mut bash, HOSTILE_OUTPUT);
        feed_with_prompt_boundaries(&mut bash, PROMPT_MARKS);
        bash.feed(b"$ ");
        assert!(bash.bracketed_paste_active());
        assert_eq!(bash.paste_target(), UNBRACKETED);
        // So two lines are asked about, as they are with the mode off.
        assert!(matches!(
            bash.plan_paste(sanitize_paste("id\nwhoami\n"), true, &[]),
            PastePlan::Confirm { reasons, .. } if reasons == [PasteReason::Multiline]
        ));
        // It stays that way over the prompts that follow.
        feed_with_prompt_boundaries(&mut bash, b"true\r\n\x1b]133;C\x07");
        feed_with_prompt_boundaries(&mut bash, PROMPT_MARKS);
        assert_eq!(bash.paste_target(), UNBRACKETED);

        // zsh asks for the mode at every prompt, after its marks: the same
        // output, and the paste goes to the line editor as one block.
        let mut zsh = TerminalEngine::with_defaults(80, 24);
        feed_with_prompt_boundaries(&mut zsh, b"\x1b[?2004l\r\r\n");
        feed_with_prompt_boundaries(&mut zsh, HOSTILE_OUTPUT);
        feed_with_prompt_boundaries(&mut zsh, PROMPT_MARKS);
        assert_eq!(zsh.paste_target(), UNBRACKETED);
        zsh.feed(b"\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K\x1b[?2004h");
        assert_eq!(
            zsh.paste_target(),
            PasteTarget {
                wrap: true,
                line_safe: true
            }
        );
        assert_eq!(
            zsh.plan_paste(sanitize_paste("id\nwhoami\n"), true, &[]),
            PastePlan::Send(b"\x1b[200~id\rwhoami\r\x1b[201~".to_vec())
        );
    }

    #[test]
    fn a_request_the_parser_held_back_does_not_vouch_when_it_lands() {
        // A frame of synchronized output that ends in a way the parser does
        // not take as its end leaves the parser holding everything after it,
        // a request for bracketed paste included. The prompt begins with the
        // mode still off, and the request lands later: when the screen is
        // cleared, or when enough output has gone by.
        let held_back: [&[u8]; 3] = [
            b"\x1b]133;C\x07\x1b[?2026h\x1b[?25;2026l\x1b[?2004hdone\r\n",
            b"\x1b]133;C\x07\x1b[?2026;25h\x1b[?2026;25l\x1b[?2004hdone\r\n",
            b"\x1b]133;C\x07\x1b[?2026h\x1b[?2026;2004l\x1b[?2004h\r\n",
        ];
        let two_lines_are_asked_about = |eng: &TerminalEngine, when: &str| {
            assert!(!eng.paste_target().line_safe, "{when}");
            assert!(
                matches!(
                    eng.plan_paste(sanitize_paste("id\nwhoami\n"), true, &[]),
                    PastePlan::Confirm { reasons, .. } if reasons == [PasteReason::Multiline]
                ),
                "{when}"
            );
        };
        for output in held_back {
            // bash 3.2 never asks for the mode itself.
            let mut cleared = TerminalEngine::with_defaults(80, 24);
            feed_with_prompt_boundaries(&mut cleared, output);
            feed_with_prompt_boundaries(&mut cleared, PROMPT_MARKS);
            cleared.feed(b"$ ");
            two_lines_are_asked_about(&cleared, "at the prompt");
            let _ = cleared.clear_scrollback();
            assert_eq!(cleared.paste_target(), UNBRACKETED, "after a clear");
            two_lines_are_asked_about(&cleared, "after a clear");

            let mut flooded = TerminalEngine::with_defaults(80, 24);
            feed_with_prompt_boundaries(&mut flooded, output);
            feed_with_prompt_boundaries(&mut flooded, PROMPT_MARKS);
            flooded.feed(b"$ ");
            for _ in 0..3 {
                flooded.feed(&vec![b'x'; 1024 * 1024]);
            }
            assert_eq!(flooded.paste_target(), UNBRACKETED, "after a flood");
            two_lines_are_asked_about(&flooded, "after a flood");
        }

        // The same when the frame and the request come in separate reads.
        let mut split = TerminalEngine::with_defaults(80, 24);
        split.feed(b"\x1b]133;C\x07\x1b[?2026h");
        split.feed(b"\x1b[?25;2026l\x1b[?2004h");
        split.feed(b"done\r\n");
        feed_with_prompt_boundaries(&mut split, PROMPT_MARKS);
        split.feed(b"$ ");
        let _ = split.clear_scrollback();
        assert_eq!(split.paste_target(), UNBRACKETED, "split over reads");
        two_lines_are_asked_about(&split, "split over reads");

        // A shell that asks at its prompt is still taken at its word once
        // what the parser held has landed.
        let mut zsh = TerminalEngine::with_defaults(80, 24);
        feed_with_prompt_boundaries(&mut zsh, held_back[0]);
        feed_with_prompt_boundaries(&mut zsh, PROMPT_MARKS);
        zsh.feed(b"% \x1b[?2004h");
        let _ = zsh.clear_scrollback();
        assert_eq!(
            zsh.paste_target(),
            PasteTarget {
                wrap: true,
                line_safe: true
            }
        );
    }

    #[test]
    fn a_program_that_asks_for_bracketed_paste_gets_it() {
        // An editor or an agent started from a prompt asks after the prompt
        // began, and is given the paste as one block.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        feed_with_prompt_boundaries(&mut eng, PROMPT_MARKS);
        eng.feed(b"% \x1b[?2004h");
        eng.feed(b"vim\x1b[?2004l\r\r\n\x1b]133;C\x07\x1b[?1049h\x1b[?2004h");
        assert!(eng.paste_target().line_safe);
        // Combined with other modes in one sequence, too.
        eng.feed(b"\x1b[?2004l");
        feed_with_prompt_boundaries(&mut eng, PROMPT_MARKS);
        eng.feed(b"\x1b[?1004;2004h");
        assert!(eng.paste_target().line_safe);

        // Where no prompt was ever marked there is nothing to measure
        // against, and the mode is taken at its word.
        let mut unmarked = TerminalEngine::with_defaults(80, 24);
        unmarked.feed(b"\x1b[?2004hprompt> ");
        assert!(unmarked.paste_target().line_safe);
        // A reset clears the mode and what was held against it.
        feed_with_prompt_boundaries(&mut unmarked, PROMPT_MARKS);
        assert_eq!(unmarked.paste_target(), UNBRACKETED);
        let _ = unmarked.reset();
        assert_eq!(
            unmarked.paste_target(),
            PasteTarget {
                wrap: false,
                line_safe: false
            }
        );
        unmarked.feed(b"\x1b[?2004h");
        assert!(unmarked.paste_target().line_safe);
    }

    #[test]
    fn a_multiplexer_does_not_vouch_for_its_panes() {
        // A multiplexer asks once, when it attaches, and the mode then stays
        // on whatever runs in the pane. From the first prompt on a paste is
        // bracketed but not taken to be one block.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"\x1b[?2004h");
        assert!(eng.paste_target().line_safe);
        feed_with_prompt_boundaries(&mut eng, PROMPT_MARKS);
        eng.feed(b"$ ");
        assert_eq!(eng.paste_target(), UNBRACKETED);
        feed_with_prompt_boundaries(&mut eng, b"cat\r\n\x1b]133;C\x07");
        assert_eq!(eng.paste_target(), UNBRACKETED);
        // The markers still go out: the multiplexer strips them for a pane
        // that did not ask. The last line waits for the user's Enter.
        assert_eq!(
            eng.plan_paste(
                sanitize_paste("id\nwhoami\n"),
                true,
                &[PasteReason::Multiline]
            ),
            PastePlan::Send(b"\x1b[200~id\rwhoami\x1b[201~".to_vec())
        );

        // A session known to run in one needs no prompt marks for that.
        let mut known = TerminalEngine::with_defaults(80, 24);
        known.set_multiplexed(true);
        known.feed(b"\x1b[?2004h");
        assert_eq!(known.paste_target(), UNBRACKETED);
    }

    #[test]
    fn a_held_paste_goes_out_only_when_every_reason_was_agreed_to() {
        use PasteReason::{ControlsRemoved, Multiline};
        // Bracketed paste off: each line would run as it arrives.
        let eng = TerminalEngine::with_defaults(80, 24);
        let text = "id\x03\nwhoami\n";
        assert_eq!(
            eng.plan_paste(sanitize_paste(text), true, &[]),
            PastePlan::Confirm {
                // What the user is shown is what would be sent.
                text: "id\nwhoami".into(),
                lines: 2,
                removed: 1,
                reasons: vec![Multiline, ControlsRemoved],
            }
        );

        assert!(matches!(
            eng.plan_paste(sanitize_paste(text), true, &[Multiline]),
            PastePlan::Confirm { .. }
        ));
        assert_eq!(
            eng.plan_paste(sanitize_paste(text), true, &[Multiline, ControlsRemoved]),
            PastePlan::Send(b"id\rwhoami".to_vec())
        );
        // Pasting the text they were shown asks only about what still holds.
        assert!(matches!(
            eng.plan_paste(sanitize_paste("id\nwhoami"), true, &[]),
            PastePlan::Confirm { reasons, .. } if reasons == [Multiline]
        ));
        // With the question turned off, removed control codes still ask.
        assert!(matches!(
            eng.plan_paste(sanitize_paste(text), false, &[]),
            PastePlan::Confirm { reasons, .. } if reasons == [ControlsRemoved]
        ));
        assert_eq!(
            eng.plan_paste(sanitize_paste("id\nwhoami\n"), false, &[]),
            PastePlan::Send(b"id\rwhoami".to_vec())
        );

        // One line never runs by itself, and nothing is nothing.
        assert_eq!(
            eng.plan_paste(sanitize_paste("ls\n"), true, &[]),
            PastePlan::Send(b"ls".to_vec())
        );
        assert_eq!(
            eng.plan_paste(sanitize_paste("\n"), true, &[]),
            PastePlan::Empty
        );
        assert_eq!(
            eng.plan_paste(sanitize_paste("\x1b[201~"), true, &[]),
            PastePlan::Empty
        );
        assert_eq!(eng.format_paste("\x1b[201~\x03"), b"");
    }

    #[test]
    fn a_paste_with_nothing_in_it_sends_no_markers() {
        // The terminal brackets pastes, but the receiver would run lines: it
        // gets no line end at the end, and here that leaves nothing at all.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.set_multiplexed(true);
        eng.feed(b"\x1b[?2004h");
        for text in ["", "\n", "\r\n\r\n", "\x1b[201~", "\x03\n"] {
            assert_eq!(
                eng.plan_paste(sanitize_paste(text), true, &[]),
                PastePlan::Empty,
                "{text:?}"
            );
            assert_eq!(eng.format_paste(text), b"", "{text:?}");
        }
        // A receiver that takes it as one block gets the line end.
        eng.set_multiplexed(false);
        assert_eq!(eng.format_paste("\n"), b"\x1b[200~\r\x1b[201~");
        assert_eq!(eng.format_paste(""), b"");
    }

    /// An OSC 52 request as a program writes it: the selection it names and
    /// the base64 of `payload`.
    fn osc52(selection: &str, payload: &[u8]) -> Vec<u8> {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(payload);
        format!("\x1b]52;{selection};{encoded}\x07").into_bytes()
    }

    #[test]
    fn a_clipboard_write_is_capped_and_goes_to_the_clipboard_only() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        assert_eq!(
            eng.feed(&osc52("c", b"hello")).clipboard_store.as_deref(),
            Some("hello")
        );
        // Exactly the cap is taken, one byte more is not.
        let at_cap = vec![b'x'; 1024 * 1024];
        assert_eq!(
            eng.feed(&osc52("c", &at_cap))
                .clipboard_store
                .map(|t| t.len()),
            Some(1024 * 1024)
        );
        let over = vec![b'x'; 1024 * 1024 + 1];
        let refused = eng.feed(&osc52("c", &over));
        assert_eq!(refused.clipboard_store, None);
        assert_eq!(
            refused.clipboard_notices,
            [ClipboardNotice::WriteTooLarge {
                bytes: OSC52_MAX_BYTES + 1
            }]
        );
        // Nor is one so large that the parser is spared it. The setting says
        // which word the user gets.
        let bytes = 10_000_000;
        let request = osc52("c", &vec![b'x'; bytes]);
        for (policy, notice) in [
            (Osc52Policy::Off, ClipboardNotice::WriteRefused { bytes }),
            (Osc52Policy::Write, ClipboardNotice::WriteTooLarge { bytes }),
        ] {
            eng.set_osc52_policy(policy);
            let mut told = Vec::new();
            for read in request.chunks(64 * 1024) {
                let out = eng.feed(read);
                assert_eq!(out.clipboard_store, None);
                told.extend(out.clipboard_notices);
            }
            assert_eq!(told, [notice]);
        }

        // The primary selection is not the clipboard: a write to it is
        // dropped, and so are an empty write and one that is not base64.
        // None of them is worth a word to the user.
        let dropped: [&[u8]; 4] = [
            &osc52("p", b"primary"),
            &osc52("s", b"select"),
            b"\x1b]52;c;\x07",
            b"\x1b]52;c;!!!not base64!!!\x07",
        ];
        for request in dropped {
            let out = eng.feed(request);
            assert_eq!(out.clipboard_store, None);
            assert!(out.clipboard_notices.is_empty());
        }
        // With no selection named the clipboard is meant.
        assert_eq!(
            eng.feed(&osc52("", b"plain")).clipboard_store.as_deref(),
            Some("plain")
        );
    }

    #[test]
    fn the_clipboard_setting_decides_what_a_write_does() {
        assert_eq!(
            TerminalEngine::with_defaults(80, 24).osc52_policy(),
            Osc52Policy::Write
        );
        for (pref, policy) in [
            ("off", Osc52Policy::Off),
            ("write", Osc52Policy::Write),
            ("readWrite", Osc52Policy::ReadWrite),
            // A value that is none of the three never opens the clipboard
            // to reading.
            ("", Osc52Policy::Write),
            ("readwrite", Osc52Policy::Write),
            ("READWRITE", Osc52Policy::Write),
            ("everything", Osc52Policy::Write),
        ] {
            assert_eq!(Osc52Policy::from_pref(pref), policy, "{pref:?}");
        }

        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.set_osc52_policy(Osc52Policy::Off);
        let mut twice = osc52("c", b"hello");
        twice.extend_from_slice(&osc52("c", b"again!"));
        let out = eng.feed(&twice);
        assert_eq!(out.clipboard_store, None);
        // One word about it, however often the program tries.
        assert_eq!(
            out.clipboard_notices,
            [ClipboardNotice::WriteRefused { bytes: 5 }]
        );

        for policy in [Osc52Policy::Write, Osc52Policy::ReadWrite] {
            eng.set_osc52_policy(policy);
            let out = eng.feed(&twice);
            // The last write of a feed is the one that counts.
            assert_eq!(out.clipboard_store.as_deref(), Some("again!"));
            assert!(out.clipboard_notices.is_empty());
        }
        // A reset of the terminal is not a change of the setting.
        eng.set_osc52_policy(Osc52Policy::Off);
        let _ = eng.reset();
        assert_eq!(eng.osc52_policy(), Osc52Policy::Off);
    }

    #[test]
    fn a_refused_clipboard_read_gets_no_reply_of_any_kind() {
        let queries: [&[u8]; 5] = [
            b"\x1b]52;c;?\x07",
            b"\x1b]52;p;?\x07",
            b"\x1b]52;;?\x1b\\",
            b"\x1b]52;c;?\x07\x1b]52;s;?\x07\x1b]52;c;?\x07",
            b"\x1b]52;cps;?\x07",
        ];
        for policy in [Osc52Policy::Off, Osc52Policy::Write] {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.set_osc52_policy(policy);
            for query in queries {
                let out = eng.feed(query);
                assert!(out.pty_writes.is_empty(), "{policy:?}: a reply was written");
                assert!(out.clipboard_read.is_none(), "{policy:?}: a reply is owed");
                assert_eq!(out.clipboard_notices, [ClipboardNotice::ReadRefused]);
            }
            // Other reports are still made: only the clipboard is closed.
            let out = eng.feed(b"\x1b[6n\x1b]52;c;?\x07");
            assert_eq!(out.pty_writes, [b"\x1b[1;1R".to_vec()]);
            assert!(out.clipboard_read.is_none());
        }
    }

    #[test]
    fn an_allowed_clipboard_read_is_owed_one_reply_in_its_place() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.set_osc52_policy(Osc52Policy::ReadWrite);
        // A cursor report before the request and one after it.
        let out = eng.feed(b"\x1b[6n\x1b]52;c;?\x07\x1b[6n\x1b]52;c;?\x07");
        assert_eq!(out.pty_writes.len(), 2);
        assert!(out.clipboard_notices.is_empty());
        let read = out.clipboard_read.expect("the read is allowed");
        assert_eq!(read.after, 1);
        assert_eq!(read.reply("hi"), b"\x1b]52;c;aGk=\x07");
        // The reply ends the way the request did.
        let out = eng.feed(b"\x1b]52;c;?\x1b\\");
        let read = out.clipboard_read.expect("the read is allowed");
        assert_eq!((read.after, read.prompt_epoch), (0, 0));
        assert_eq!(read.reply(""), b"\x1b]52;c;\x1b\\");

        // A request counts for the prompt it was collected under.
        assert_eq!(eng.prompt_epoch(), 0);
        let _ = eng.recover_at_prompt_boundary();
        assert_eq!(eng.prompt_epoch(), 1);
        let out = eng.feed(b"\x1b]52;c;?\x07");
        assert_eq!(out.clipboard_read.map(|read| read.prompt_epoch), Some(1));

        // One that a prompt overtakes before it is handed out is dropped:
        // here it sits in a synchronized update that the prompt cuts short.
        let held = eng.feed(b"\x1b[?2026h\x1b]52;c;?\x07");
        assert!(held.clipboard_read.is_none());
        for out in [eng.recover_at_prompt_boundary(), eng.feed(b"$ ")] {
            assert!(out.clipboard_read.is_none());
            assert!(out.pty_writes.is_empty());
        }
    }

    #[test]
    fn a_read_comes_with_the_copy_the_program_made_before_it() {
        let copy = |text: &str| osc52("c", text.as_bytes());
        const READ: &[u8] = b"\x1b]52;c;?\x07";
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.set_osc52_policy(Osc52Policy::ReadWrite);
        let out = eng.feed(&[&copy("a"), &copy("b"), READ, &copy("c"), READ, &copy("d")].concat());
        let read = out.clipboard_read.expect("the read is allowed");
        assert_eq!(read.copied_before.as_deref(), Some("b"));
        assert_eq!(out.clipboard_store.as_deref(), Some("d"));
        // With nothing copied before it there is nothing to wait for.
        let out = eng.feed(&[READ, &copy("e")].concat());
        let read = out.clipboard_read.expect("the read is allowed");
        assert_eq!(read.copied_before, None);
        assert_eq!(out.clipboard_store.as_deref(), Some("e"));

        // A prompt drops a read that was held back, not the copy before it.
        for (held, copied) in [
            ([&copy("f"), READ].concat(), "f"),
            ([&copy("f"), READ, &copy("g")].concat(), "g"),
        ] {
            eng.feed(&[b"\x1b[?2026h", held.as_slice()].concat());
            let out = eng.recover_at_prompt_boundary();
            assert!(out.clipboard_read.is_none());
            assert_eq!(out.clipboard_store.as_deref(), Some(copied));
            let next = eng.feed(b"$ ");
            assert!(next.clipboard_read.is_none() && next.clipboard_store.is_none());
        }

        // A refused read takes nothing with it.
        eng.set_osc52_policy(Osc52Policy::Write);
        let out = eng.feed(&[&copy("h"), READ].concat());
        assert!(out.clipboard_read.is_none());
        assert_eq!(out.clipboard_store.as_deref(), Some("h"));
    }

    #[test]
    fn a_prompt_lets_go_of_what_the_parser_held_back() {
        // A frame that is never closed: the parser keeps the output in it, and
        // a request to read the clipboard, to itself.
        let held_back: [&[u8]; 4] = [
            b"\x1b]133;C\x07\x1b[?2026hshown\x1b]52;c;?\x07\r\n",
            b"\x1b]133;C\x07\x1b[?2026;25hshown\x1b]52;c;?\x07\r\n",
            // One that began as another ended.
            b"\x1b]133;C\x07\x1b[?2026h\x1b[?2026l\x1b[?2026hshown\x1b]52;c;?\x07\r\n",
            // One begun twice.
            b"\x1b]133;C\x07\x1b[?2026h\x1b[?2026hshown\x1b]52;c;?\x07\r\n",
        ];
        for output in held_back {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.set_osc52_policy(Osc52Policy::ReadWrite);
            // The prompt count of every read that is handed out.
            let mut owed = Vec::new();
            let mut note = |out: VtFeedOutcome| {
                owed.extend(out.clipboard_read.map(|read| read.prompt_epoch));
            };
            note(eng.feed(output));
            note(eng.feed(b"\x1b]133;D;0\x07"));
            note(eng.recover_at_prompt_boundary());
            note(eng.feed(b"\x1b]133;A\x07"));
            note(eng.recover_at_prompt_boundary());
            // The prompt is drawn under the output, not held with it.
            note(eng.feed(b"$ "));
            assert!(
                eng.recent_text(24).contains("shown"),
                "the screen is behind"
            );
            // Nothing is left for a clear, or a flood of output, to let go.
            note(eng.clear_scrollback());
            note(eng.feed(b"x"));
            for _ in 0..3 {
                note(eng.feed(&vec![b'x'; 1024 * 1024]));
            }
            // A read asked for before the prompt is not answered at it: the
            // reply would be typed into the shell.
            assert!(
                owed.iter().all(|&epoch| epoch != eng.prompt_epoch()),
                "a read from before the prompt is owed at it: {owed:?}"
            );
        }
    }

    #[test]
    fn letting_go_of_a_frame_hands_out_what_was_asked_in_it() {
        // Two questions with a copy and a read of the clipboard in between.
        let asks = [
            b"\x1b[?2026h\x1b[5n".as_slice(),
            &osc52("c", b"new"),
            b"\x1b]52;c;?\x07\x1b[c",
        ]
        .concat();
        type LetGo = fn(&mut TerminalEngine) -> VtFeedOutcome;
        let ways: [(&str, LetGo); 3] = [
            ("its time is up", |eng| {
                eng.frame_since = Instant::now().checked_sub(SYNC_UPDATE_TIMEOUT);
                eng.flush_stale_sync()
            }),
            ("a clear", TerminalEngine::clear_scrollback),
            ("a reset", TerminalEngine::reset),
        ];
        for (way, let_go) in ways {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.set_osc52_policy(Osc52Policy::ReadWrite);
            let held = eng.feed(&asks);
            assert!(held.pty_writes.is_empty() && !held.dirty, "{way}");

            let out = let_go(&mut eng);
            assert!(out.dirty, "{way}");
            assert_eq!(
                out.pty_writes,
                [b"\x1b[0n".to_vec(), b"\x1b[?6c".to_vec()],
                "{way}"
            );
            let read = out.clipboard_read.expect("the read is allowed");
            assert_eq!(read.after, 1, "{way}: it was asked after one question");
            assert_eq!(read.copied_before.as_deref(), Some("new"), "{way}");

            // Nothing of it is left for the output that comes next.
            let next = eng.feed(b"x");
            assert!(next.pty_writes.is_empty(), "{way}");
            assert!(next.clipboard_read.is_none(), "{way}");
        }

        // A frame whose time is not up yet stays held.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(&asks);
        let early = eng.flush_stale_sync();
        assert!(!early.dirty && early.pty_writes.is_empty());
    }

    #[test]
    fn a_prompt_drops_the_replies_to_what_a_frame_held_back() {
        let held_back: [&[u8]; 3] = [
            b"\x1b[?2026h\x1b[5n\x1b[c",
            b"\x1b[?25;2026h\x1b[5n\x1b[c",
            // In a frame that began as another ended.
            b"\x1b[?2026h\x1b[?2026l\x1b[?2026h\x1b[5n\x1b[c",
        ];
        for output in held_back {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            assert!(eng.feed(output).pty_writes.is_empty());
            assert!(eng.feed(b"\x1b]133;D;0\x07").pty_writes.is_empty());
            for out in [eng.recover_at_prompt_boundary(), eng.feed(b"$ ")] {
                assert!(out.pty_writes.is_empty(), "a reply is typed at the prompt");
            }
            // The next program's questions are answered as ever.
            assert_eq!(eng.feed(b"\x1b[5n").pty_writes, [b"\x1b[0n".to_vec()]);
        }
    }

    #[test]
    fn dec2026_buffers_until_end_and_recovers_on_prompt_boundary() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        let r1 = eng.feed(b"\x1b[?2026hframe1");
        assert!(!r1.dirty);
        let r2 = eng.feed(b" done\x1b[?2026l");
        assert!(r2.dirty);
        assert!(eng.recent_text(24).contains("frame1 done"));

        // Unclosed alt screen + sync recovered at OSC 133;D boundary.
        eng.feed(b"\x1b[?1049h");
        assert!(eng.in_alt_screen());
        eng.feed(b"\x1b[?2026hstuck");
        assert!(eng.recover_at_prompt_boundary().dirty);
        assert!(!eng.in_alt_screen());
    }

    /// What is on the screen, where the cursor is and how much lies above it.
    fn state(eng: &TerminalEngine) -> (String, (u16, u16), usize) {
        let snap = eng.snapshot(true, true);
        (
            eng.recent_text(eng.rows()),
            (snap.cursor.col, snap.cursor.row),
            snap.history_size,
        )
    }

    /// Lets the time of a frame that is open run out.
    fn wait_out_a_frame() {
        std::thread::sleep(SYNC_UPDATE_TIMEOUT);
    }

    /// `count` numbered lines.
    fn lines(count: usize) -> Vec<u8> {
        (1..=count)
            .flat_map(|n| format!("line {n}\r\n").into_bytes())
            .collect()
    }

    #[test]
    fn every_alternate_screen_mode_switches_the_screen_and_back() {
        let pairs: [(&[u8], &[u8]); 7] = [
            (b"\x1b[?1049h", b"\x1b[?1049l"),
            // What terminfo has for xterm-r6, rxvt, nsterm and konsole.
            (b"\x1b7\x1b[?47h", b"\x1b[2J\x1b[?47l\x1b8"),
            // For putty.
            (b"\x1b[?47h", b"\x1b[2J\x1b[?47l"),
            (b"\x1b[?1047h", b"\x1b[?1047l"),
            // Several modes in one sequence.
            (b"\x1b[?1;47h", b"\x1b[?47;1l"),
            (b"\x1b[?47;1047;1049h", b"\x1b[?1049;1047;47l"),
            // Switched on one way and off another.
            (b"\x1b[?1047h", b"\x1b[?1049l"),
        ];
        for (enter, leave) in pairs {
            let shown = String::from_utf8_lossy(enter).replace('\x1b', "^");
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.feed(&lines(40));
            eng.feed(b"$ less notes");
            let before = state(&eng);

            eng.feed(enter);
            assert!(eng.in_alt_screen(), "{shown}");
            eng.feed(b"\x1b[Hthe notes");
            assert_eq!(eng.recent_text(24), "the notes", "{shown}");

            eng.feed(leave);
            assert!(!eng.in_alt_screen(), "{shown}");
            assert_eq!(state(&eng), before, "{shown}");
            // Left again by a program that tidies up after another one.
            eng.feed(b"\x1b[?47l\x1b[?1047l\x1b[?1049l");
            assert_eq!(state(&eng), before, "{shown}");
        }
    }

    #[test]
    fn a_soft_reset_puts_back_what_a_program_changed() {
        let mut eng = TerminalEngine::with_defaults(40, 10);
        eng.feed(b"one\r\ntwo\r\nthree");
        // Insert, origin, no wrapping, no cursor, application keys, rows 2
        // to 5 as the scrolling region, line drawing, red, an underline
        // cursor. Then the cursor goes to the end of "three".
        eng.feed(b"\x1b[4h\x1b[2;5r\x1b[?6h\x1b[?7l\x1b[?25l\x1b[?1h\x1b=\x1b(0\x1b[31m\x1b[4 q");
        eng.feed(b"\x1b[2;6H");
        let before = state(&eng);
        assert_eq!(before.1, (5, 2));

        eng.feed(b"\x1b[!p");
        assert_eq!(
            state(&eng),
            before,
            "a soft reset changes no text and moves nothing"
        );
        let left_on =
            TermMode::INSERT | TermMode::ORIGIN | TermMode::APP_CURSOR | TermMode::APP_KEYPAD;
        assert!(!eng.mode().intersects(left_on), "{:?}", eng.mode());
        assert!(
            eng.mode()
                .contains(TermMode::SHOW_CURSOR | TermMode::LINE_WRAP)
        );
        assert_eq!(eng.snapshot(true, true).cursor.shape, CursorStylePref::Bar);

        // What is written now is plain, and the whole screen scrolls.
        eng.feed(b"q");
        let plain = TerminalPalette::default().foreground;
        let snap = eng.snapshot(true, true);
        let cell = snap
            .cells
            .iter()
            .find(|c| (c.col, c.row) == (5, 2))
            .expect("a cell");
        assert_eq!((cell.ch, cell.fg), ('q', plain));
        eng.feed(b"\x1b[10;1Hlast\r\n");
        assert_eq!(
            state(&eng).2,
            1,
            "the first row went up into the scrollback"
        );
    }

    #[test]
    fn what_a_soft_reset_put_back_does_not_return() {
        let plain = TerminalPalette::default().foreground;
        // The cursor goes back to where it was saved, in both ways there are,
        // and then the second character set is switched on.
        for then in [&b"q"[..], b"\x1b8q", b"\x1b[uq", b"\x0eq"] {
            let mut eng = TerminalEngine::with_defaults(40, 10);
            // Red, bold, and line drawing as the first two character sets.
            eng.feed(b"\x1b[31;1m\x1b(0\x1b)0\x1b[!p");
            eng.feed(then);
            let snap = eng.snapshot(true, true);
            let cell = snap.cells.iter().find(|c| (c.col, c.row) == (0, 0));
            let cell = cell.expect("a cell");
            let shown = String::from_utf8_lossy(then).escape_debug().to_string();
            assert_eq!(
                (cell.ch, cell.fg, cell.bold),
                ('q', plain, false),
                "{shown}"
            );
        }
    }

    #[test]
    fn a_frame_ends_with_its_mark_whatever_comes_with_it() {
        let frames: [&[u8]; 4] = [
            b"\x1b[?2026h\x1b[Hframe\x1b[?25;2026l",
            b"\x1b[?25;2026h\x1b[Hframe\x1b[?2026;25l",
            b"\x1b[?02026h\x1b[Hframe\x1b[?02026l",
            b"\x1b[?2026h\x1b[Hframe\x1b[5n\x1b[?2026;25;7l",
        ];
        for frame in frames {
            let shown = String::from_utf8_lossy(frame).replace('\x1b', "^");
            let mut eng = TerminalEngine::with_defaults(80, 24);
            let out = eng.feed(frame);
            assert!(out.dirty, "{shown}");
            assert_eq!(eng.recent_text(24), "frame", "{shown}");
            assert_eq!(
                out.pty_writes.len(),
                usize::from(shown.contains("5n")),
                "{shown}"
            );
            // Nothing is held back of what comes after it.
            eng.feed(b"\r\nnext");
            assert_eq!(eng.recent_text(24), "frame\nnext", "{shown}");
        }
    }

    #[test]
    fn a_frame_left_open_is_shown_when_its_time_is_up() {
        // The end of one frame and the start of the next come in one read,
        // and the program is gone after that.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"\x1b[?2026hone");
        let between = eng.feed(b"\x1b[?2026l\x1b[?2026h");
        assert!(between.dirty);
        assert_eq!(eng.recent_text(24), "one");
        let held = eng.feed(b" two");
        wait_out_a_frame();
        let late = eng.flush_stale_sync();
        assert_eq!(eng.recent_text(24), "one two");
        assert!(!held.dirty && late.dirty);
        // What comes after it is not held back either.
        assert!(eng.feed(b" three").dirty);
        assert_eq!(eng.recent_text(24), "one two three");

        // Without a timer the next output lets it go.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"\x1b[?2026hone\x1b[?2026l\x1b[?2026h\x1b[5n");
        wait_out_a_frame();
        let late = eng.feed(b" two");
        assert_eq!(late.pty_writes, [b"\x1b[0n".to_vec()]);
        assert_eq!(eng.recent_text(24), "one two");
    }

    #[test]
    fn a_read_tells_whether_it_changed_the_screen() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        // There is text before the frame.
        assert!(eng.feed(b"text\x1b[?2026h one").dirty);
        assert!(!eng.feed(b" frame").dirty);
        assert_eq!(eng.recent_text(24), "text");
        // The next one begins when the time of the first is up.
        wait_out_a_frame();
        assert!(eng.feed(b"\x1b[?2026h and").dirty);
        assert_eq!(eng.recent_text(24), "text one frame");
        // One ends and one begins. That one has all of its time before it.
        eng.frame_since = Instant::now().checked_sub(SYNC_UPDATE_TIMEOUT / 2);
        let now = Instant::now();
        assert!(eng.feed(b"\x1b[?2026l\x1b[?2026h another").dirty);
        assert_eq!(eng.recent_text(24), "text one frame and");
        assert!(eng.frame_deadline() >= Some(now + SYNC_UPDATE_TIMEOUT));
        assert!(eng.feed(b"\x1b[?2026l").dirty);
        assert_eq!(eng.recent_text(24), "text one frame and another");
        assert_eq!(eng.frame_deadline(), None);
    }

    #[test]
    fn an_open_search_follows_what_is_on_the_screen() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"a needle\r\n");
        assert_eq!(eng.search("needle", false, true).total, 1);
        eng.feed(b"another needle\r\n");
        assert_eq!(eng.search_matches.len(), 2);
        eng.feed(b"\x1b[?2026hthe third needle");
        assert_eq!(eng.search_matches.len(), 2, "that one is not there yet");
        eng.feed(b"\x1b[?2026l");
        assert_eq!(eng.search_matches.len(), 3);
        // The line of the cursor stays.
        let _ = eng.clear_scrollback();
        assert_eq!(eng.search_matches.len(), 1);
        let _ = eng.reset();
        assert_eq!(eng.search_matches.len(), 0);
    }

    #[test]
    fn a_frame_opened_over_and_over_is_not_held_longer() {
        // A program that starts a frame with every write and ends none.
        let mut eng = TerminalEngine::with_defaults(80, 24);
        let started = Instant::now();
        while started.elapsed() < 2 * SYNC_UPDATE_TIMEOUT {
            eng.feed(b"\x1b[?2026h.");
            std::thread::sleep(SYNC_UPDATE_TIMEOUT / 10);
            let _ = eng.flush_stale_sync();
        }
        assert!(eng.recent_text(24).contains('.'), "nothing was ever shown");
    }

    #[test]
    fn a_redraw_inside_a_frame_leaves_the_scrollback_alone() {
        let redraws: [&[u8]; 3] = [
            b"\x1b[?2026h\x1b[2J\x1b[3J\x1b[Hframe\r\nframe\x1b[?2026l",
            b"\x1b[?2026h\x1b[H\x1b[2J\x1b[3Jframe\r\nframe\x1b[?2026l",
            b"\x1b[?25;2026h\x1b[3J\x1b[H\x1b[2Jframe\r\nframe\x1b[?25;2026l",
        ];
        for redraw in redraws {
            let shown = String::from_utf8_lossy(redraw).replace('\x1b', "^");
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.feed(&lines(223));
            assert_eq!(state(&eng).2, 200);
            // The user has scrolled up to read.
            eng.scroll_display(50);
            let above = eng.snapshot(true, true);
            for _ in 0..5 {
                eng.feed(redraw);
            }
            let after = eng.snapshot(true, true);
            assert_eq!(after.history_size, 200, "{shown}");
            assert_eq!(after.display_offset, 50, "{shown}");
            assert_eq!(row_text(&after, 0), row_text(&above, 0), "{shown}");
            assert_eq!(eng.recent_text(24), "frame\nframe", "{shown}");

            // A clear that is no part of a frame still clears it.
            eng.feed(b"\x1b[H\x1b[2J\x1b[3J");
            assert_eq!(state(&eng).2, 0, "{shown}");
        }
    }

    /// The text color and the background of the first cells, as hex digits.
    fn colors(eng: &TerminalEngine, cells: usize) -> Vec<String> {
        let hex = |color: Rgba| {
            let [r, g, b] = color.to_rgb8();
            format!("{r:02x}{g:02x}{b:02x}")
        };
        let shown = eng.snapshot(false, true).cells;
        let shown = shown.iter().take(cells);
        shown
            .map(|cell| format!("{} {}", hex(cell.fg), hex(cell.bg)))
            .collect()
    }

    /// What xterm.js in WebKit drew for the same output, in Tethra Dark.
    #[test]
    fn cells_have_the_colors_the_other_engine_gives_them() {
        let drawn = [
            // Black as text, as a border and as a fill.
            ("30", 'x', "7a7c82 0d0d0d"),
            ("30", '\u{2502}', "1b1b1b 0d0d0d"),
            ("30", '\u{e0a4}', "1b1b1b 0d0d0d"),
            ("40", 'x', "ededee 1b1b1b"),
            // Bold text in a color is in the bright one, also when the program
            // names the color by its number; in reverse video that is the one
            // that was the background.
            ("1;31", 'x', "ff7b72 0d0d0d"),
            ("1;38;5;1", 'x', "ff7b72 0d0d0d"),
            ("1;37", 'x', "ededee 0d0d0d"),
            ("1;7;31", 'x', "0d0d0d e5544b"),
            ("1;7;31;44", 'x', "203b5d e5544b"),
            ("2", 'x', "7d7d7e 0d0d0d"),
            ("2;32", 'x', "3c7344 0d0d0d"),
            ("2;38;2;120;200;255", 'x', "436b86 0d0d0d"),
            ("7", 'x', "0d0d0d ededee"),
            ("38;2;1;2;3", 'x', "010203 0d0d0d"),
        ];
        for (sgr, ch, is) in drawn {
            let mut eng = TerminalEngine::with_defaults(10, 4);
            eng.feed(format!("\x1b[{sgr}m{ch}").as_bytes());
            assert_eq!(colors(&eng, 1), [is], "{sgr} {ch}");
        }
    }

    #[test]
    fn text_that_is_selected_or_found_can_be_read() {
        let mut eng = TerminalEngine::with_defaults(10, 4);
        eng.feed(b"\x1b[7mab\x1b[0;8mcd\x1b[0;2;32me\x1b[0;30;42mf");
        eng.select_all();
        let shown = colors(&eng, 6);
        // Reversed text would be in the background color on the selection.
        assert_eq!(shown[0], "ededee ededee");
        assert_eq!(shown[4], "578f6e 0d0d0d");
        // The green it is on is not seen.
        assert_eq!(shown[5], "7a7c82 3fb950");
        // What is hidden stays so.
        let snap = eng.snapshot(false, true);
        assert!(snap.cells[2].selected && snap.cells[2].ch == ' ');
        assert_eq!(eng.selected_text().unwrap_or_default().trim_end(), "abcdef");
    }

    #[test]
    fn a_terminal_that_is_reset_has_the_colors_of_its_theme_again() {
        let mut eng = TerminalEngine::with_defaults(10, 4);
        let text = b"\x1b[31mr\x1b[0mt";
        eng.feed(text);
        let before = colors(&eng, 2);
        eng.feed(b"\x1b]4;1;#0d0d0d\x07\x1b]10;#0d0d0d\x07\x1b]11;#101010\x07");
        assert_ne!(colors(&eng, 2), before);
        let _ = eng.reset();
        eng.feed(text);
        assert_eq!(colors(&eng, 2), before);
    }

    /// A program can delete or print over one half of a wide character.
    #[test]
    fn a_row_that_begins_with_half_a_character_is_copied_like_any_other() {
        for (halves, second) in [
            ("", "\u{6f22}\u{5b57} row"),
            ("\x1b[2;1H\x1b[P", " \u{5b57} row"),
            ("\x1b[2;1Hx", "x \u{5b57} row"),
        ] {
            let mut eng = TerminalEngine::with_defaults(24, 4);
            eng.feed("first row\r\n\u{6f22}\u{5b57} row\r\nthird row".as_bytes());
            eng.feed(halves.as_bytes());
            let all = format!("first row\n{second}\nthird row");
            let copied = |eng: &mut TerminalEngine| eng.selected_text().unwrap_or_default();

            eng.select_all();
            assert_eq!(copied(&mut eng).trim_end(), all, "{halves:?}");
            // That row alone, and from there on.
            eng.start_selection(0, 1, 3, Side::Left);
            assert_eq!(copied(&mut eng).trim_end(), second, "{halves:?}");
            eng.start_selection(0, 1, 1, Side::Left);
            eng.update_selection(8, 2, Side::Right);
            assert_eq!(
                copied(&mut eng),
                format!("{second}\nthird row"),
                "{halves:?}"
            );
        }
    }

    /// As in xterm.js it is the program's own affair, whatever is done for the
    /// text above it.
    #[test]
    fn the_color_of_an_underline_is_the_one_a_program_gave_it() {
        let palette = TerminalPalette {
            contrast: crate::theme::Contrast::All,
            minimum_contrast: 7.0,
            ..TerminalPalette::default()
        };
        let mut eng = TerminalEngine::with_defaults(10, 2);
        eng.set_palette(palette);
        eng.feed(
            b"\x1b[4:3;38;2;30;30;30;58:2::30:30:30ma\x1b[58;5;1mb\x1b[1mc\x1b[22;59md\x1b[24me",
        );
        eng.feed(b"\x1b[21mf\x1b[0;4:4mg\x1b[4:5mh\x1b[4mi");
        let palette = TerminalPalette::default();
        let [red, bright_red] = [1, 9].map(|n: usize| Some(palette.ansi[n].to_rgb8()));
        for selected in [false, true] {
            if selected {
                eng.select_all();
            }
            let cells = eng.snapshot(true, true).cells;
            assert_ne!(cells[0].fg.to_rgb8(), [30; 3], "the text is moved");
            let shown: Vec<_> = cells[..9]
                .iter()
                .map(|cell| (cell.underline, cell.underline_color))
                .collect();
            let expected = [
                (Underline::Curly, Some([30; 3])),
                (Underline::Curly, red),
                (Underline::Curly, bright_red),
                (Underline::Curly, None),
                (Underline::None, None),
                (Underline::Double, None),
                (Underline::Dotted, None),
                (Underline::Dashed, None),
                (Underline::Single, None),
            ];
            assert_eq!(shown, expected);
        }
    }

    #[test]
    fn questions_about_colors_are_answered_from_the_palette() {
        let ask = |eng: &mut TerminalEngine, output: &str| {
            let replies = eng.feed(output.as_bytes()).pty_writes.concat();
            String::from_utf8(replies).unwrap().replace('\x1b', "^")
        };
        let all = "\x1b]10;?\x07\x1b]11;?\x07\x1b[5n\x1b]12;?\x07\x1b]4;1;?;110;?\x07";
        let mut eng = TerminalEngine::with_defaults(20, 4);
        assert_eq!(
            ask(&mut eng, all),
            "^]10;rgb:eded/eded/eeee\x07^]11;rgb:0d0d/0d0d/0d0d\x07^[0n\
             ^]12;rgb:3d3d/8e8e/f0f0\x07^]4;1;rgb:e5e5/5454/4b4b\x07\
             ^]4;110;rgb:8787/afaf/d7d7\x07",
            "in the order of the questions"
        );
        let light = TerminalPalette {
            background: Rgba::from_rgb(0xfa, 0xfb, 0xfc),
            ..TerminalPalette::default()
        };
        eng.set_palette(light.clone());
        assert_eq!(
            ask(&mut eng, "\x1b]11;?\x07"),
            "^]11;rgb:fafa/fbfb/fcfc\x07"
        );

        // A program's own colors are used, and are no colors of the theme: its
        // black is not moved to where it can be read.
        eng.feed(b"\x1b]4;0;#101010\x07\x1b[30mx\r");
        assert_eq!(colors(&eng, 1), ["101010 fafbfc"]);
        assert_eq!(
            ask(&mut eng, "\x1b]11;#000000\x07\x1b]11;?\x07"),
            "^]11;rgb:0000/0000/0000\x07"
        );
        eng.feed(b"\x1b[30mx");
        assert_eq!(colors(&eng, 1), ["101010 000000"]);
        assert_eq!(eng.snapshot(true, true).background, Rgba::from_rgb(0, 0, 0));
        // The same palette again is no change. Another one is.
        eng.set_palette(light);
        assert_eq!(colors(&eng, 1), ["101010 000000"]);
        eng.set_palette(TerminalPalette::default());
        assert_eq!(colors(&eng, 1), ["7a7c82 0d0d0d"]);
    }

    /// A program that keeps the color it found, to put it back at its end, asks
    /// for it and sets its own in one go.
    #[test]
    fn a_question_about_a_color_is_answered_with_the_one_it_had_then() {
        for (output, answers) in [
            (
                "\x1b]11;?\x07\x1b]11;#300000\x07\x1b]11;?\x07",
                "^]11;rgb:0d0d/0d0d/0d0d\x07^]11;rgb:3030/0000/0000\x07",
            ),
            (
                "\x1b]4;1;?\x1b\\\x1b]4;1;#010203\x1b\\\x1b[5n\x1b]4;1;?\x1b\\",
                "^]4;1;rgb:e5e5/5454/4b4b^\\^[0n^]4;1;rgb:0101/0202/0303^\\",
            ),
            (
                "\x1b]12;#010203\x07\x1b]12;?\x07\x1b]112\x07\x1b]12;?\x07",
                "^]12;rgb:0101/0202/0303\x07^]12;rgb:3d3d/8e8e/f0f0\x07",
            ),
        ] {
            // The same however the output is cut into reads.
            for cut in 0..output.len() {
                let mut eng = TerminalEngine::with_defaults(20, 4);
                let (first, second) = output.as_bytes().split_at(cut);
                let mut replies = eng.feed(first).pty_writes.concat();
                replies.extend(eng.feed(second).pty_writes.concat());
                let replies = String::from_utf8(replies).unwrap().replace('\x1b', "^");
                assert_eq!(replies, answers, "cut at {cut}");
            }
        }
    }

    /// Run in a release build, with nothing else going on:
    /// `cargo test --release -p terminal-metal --lib -- --ignored --nocapture what_the_filter_costs`
    #[test]
    #[ignore = "measures time, and only a release build's is worth anything"]
    fn what_the_filter_costs() {
        /// The shortest of some runs, the two taking turns.
        fn times(output: &[u8]) -> (Duration, Duration) {
            let mut fastest = (Duration::MAX, Duration::MAX);
            for _ in 0..15 {
                let mut eng = TerminalEngine::with_defaults(140, 47);
                let start = Instant::now();
                for read in output.chunks(64 * 1024) {
                    eng.feed(read);
                }
                fastest.0 = fastest.0.min(start.elapsed());

                let mut eng = TerminalEngine::with_defaults(140, 47);
                let start = Instant::now();
                for read in output.chunks(64 * 1024) {
                    eng.processor.advance(&mut eng.term, read);
                }
                fastest.1 = fastest.1.min(start.elapsed());
            }
            fastest
        }
        let mut colourful = Vec::new();
        let mut plain = Vec::new();
        for n in 0..100_000 {
            for word in ["error", "src/main.rs", "expected", "found"] {
                let colour = 16 + n % 200;
                colourful.extend_from_slice(
                    format!("\x1b[1;38;5;{colour}m{word}\x1b[0m \x1b[4m{n}\x1b[24m ").as_bytes(),
                );
                plain.extend_from_slice(format!("{word} {n} ").as_bytes());
            }
            colourful.extend_from_slice(b"\r\n");
            plain.extend_from_slice(b"\r\n");
        }
        for (name, output) in [("colourful", colourful), ("plain", plain)] {
            let (with, without) = times(&output);
            let cost = with.as_secs_f64() / without.as_secs_f64();
            let mib = output.len() as f64 / f64::from(1 << 20);
            println!(
                "{name}: {:.0} MiB/s, {:.0} MiB/s without the filter, {cost:.3} times the time",
                mib / with.as_secs_f64(),
                mib / without.as_secs_f64(),
            );
            assert!(cost < 1.15, "{name}: {cost:.3}");
        }
    }

    #[test]
    fn a_clear_inside_a_frame_leaves_what_any_clear_leaves() {
        let (cols, rows) = (20, 6);
        let mut checked = 0;
        for screen in ["", "\x1b[?1049h"] {
            for margins in ["", "\x1b[1;4r", "\x1b[2;4r", "\x1b[3;5r"] {
                for origin in ["", "\x1b[?6h"] {
                    // The first column, one in the middle, the last one, and
                    // the last one with a character in it, so that the next
                    // one wraps.
                    for column in ["", "\x1b[7G", "\x1b[20G", "\x1b[20Gx"] {
                        for row in 1..=rows {
                            let before = format!(
                                "{screen}{}{margins}{origin}\x1b[{row}d{column}\x1b[44m",
                                "x".repeat(cols * rows),
                            );
                            let after = |clear: &str| {
                                let mut eng = TerminalEngine::new(cols, rows, 1_000);
                                eng.feed(before.as_bytes());
                                let (_, cursor, above) = state(&eng);
                                eng.feed(clear.as_bytes());
                                let cleared = eng.snapshot(true, true);
                                // Where the next character goes.
                                eng.feed(b"y");
                                (cursor, above, cleared, state(&eng))
                            };
                            let (cursor, above, cleared, written) =
                                after("\x1b[?2026h\x1b[2J\x1b[?2026l");
                            // See `CLEAR_IN_PLACE` for this one.
                            if cursor.1 == 1 && margins.len() > 2 && !margins.contains("[1;") {
                                continue;
                            }
                            let (.., any, written_after_any) = after("\x1b[2J");
                            let looks = |snap: &RenderSnapshot| -> Vec<_> {
                                snap.cells.iter().map(|cell| (cell.ch, cell.bg)).collect()
                            };
                            let shown = before.replace('\x1b', "^");
                            assert_eq!(looks(&cleared), looks(&any), "{shown}");
                            assert!(cleared.cells.iter().all(|cell| cell.ch == ' '));
                            assert_eq!((cleared.cursor.col, cleared.cursor.row), cursor);
                            assert_eq!(cleared.history_size, above, "{shown}");
                            assert_eq!(written.0, written_after_any.0, "{shown}");
                            assert_eq!(written.1, written_after_any.1, "{shown}");
                            checked += 1;
                        }
                    }
                }
            }
        }
        assert!(checked > 300, "{checked}");
    }

    #[test]
    fn a_clear_at_the_prompt_is_no_redraw() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(&lines(100));
        // A program died in the middle of a frame.
        eng.feed(b"\x1b[?2026hhalf of");
        let _ = eng.on_shell_mark(&ShellMark::PromptStart { integration: None });
        assert_eq!(state(&eng).2, 77);
        eng.feed(b"$ clear\r\n\x1b[H\x1b[2J\x1b[3J");
        assert_eq!(state(&eng), (String::new(), (0, 0), 0));
    }

    #[test]
    fn a_reset_forgets_the_sequence_the_output_was_in() {
        for half in [&b"\x1b[?47"[..], b"\x1b]0;a title", b"\xe4\xb8", b"\x1b"] {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.feed(half);
            let _ = eng.reset();
            eng.feed(b"hello");
            assert_eq!(eng.recent_text(24), "hello", "{half:?}");
            assert!(!eng.in_alt_screen());
        }
    }

    #[test]
    fn a_read_that_ends_inside_a_character_costs_none() {
        let text = "привет и пока, é à\r\né\r\nà 中文 b😀c é中 ü\x1b[1m中\x1b[m";
        let whole = {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            eng.feed(text.as_bytes());
            eng.recent_text(24)
        };
        assert_eq!(whole, "привет и пока, é à\né\nà 中文 b😀c é中 ü中");
        for cut in 1..text.len() {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            let (first, second) = text.as_bytes().split_at(cut);
            eng.feed(first);
            eng.feed(second);
            assert_eq!(eng.recent_text(24), whole, "cut at {cut}");
        }
        for read in 1..6 {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            for bytes in text.as_bytes().chunks(read) {
                eng.feed(bytes);
            }
            assert_eq!(eng.recent_text(24), whole, "reads of {read}");
        }
    }

    /// What a coding agent writes: `replies` answers that stay on the screen,
    /// and under them a live part of four rows that is drawn again and again,
    /// a frame each time. Every third answer comes after a full redraw, as
    /// when the window has got another size, and after the fifth the user
    /// looks at a file in a pager of the old school.
    fn agent_session(replies: usize) -> Vec<u8> {
        let mut out = lines(120);
        out.extend_from_slice(b"\x1b[?2004h\x1b[?1004h\x1b[?25l");
        let mut say = |text: String| out.extend_from_slice(text.as_bytes());
        for reply in 1..=replies {
            say("\x1b[?2026h".into());
            if reply % 3 == 0 {
                say(format!("\x1b[2J\x1b[3J\x1b[Hredraw before {reply}\r\n"));
            }
            say(format!(
                "\x1b[38;2;215;119;87m\u{23fa}\x1b[39m reply {reply}: \x1b[1mread\x1b[22m \
                 \x1b]8;;file:///srv/{reply}\x1b\\src/é{reply}.rs\x1b]8;;\x1b\\ 中文 \u{1f600}\r\n"
            ));
            for step in 0..6 {
                if step > 0 {
                    say("\x1b[?2026h\x1b[4A\x1b[G".into());
                }
                say(format!("\x1b[2K\x1b[2mthinking {step}\x1b[22m\r\n"));
                say("\x1b[2K\u{256d}\u{2500}\u{2500}\u{256e}\r\n\x1b[2K> \r\n".into());
                say(format!("\x1b[2K{reply}.{step}\x1b[K\r\n"));
                say(if step % 2 == 0 {
                    "\x1b[?2026l"
                } else {
                    "\x1b[?25;2026l"
                }
                .into());
                say("\x1b[?25l".into());
            }
            say("\x1b[4A\x1b[G\x1b[J".into());
            if reply == 5 {
                say("\x1b7\x1b[?47h\x1b[H\x1b[2Jpage one\x1b[24;1H:\x1b[2J\x1b[?47l\x1b8".into());
                say("\x1b[!p\x1b[?3;4l\x1b[4l\x1b>".into());
            }
        }
        say("\x1b[?2004l\x1b[?1004l\x1b[?25h$ ".into());
        out
    }

    #[test]
    fn how_the_output_is_cut_into_reads_makes_no_difference_to_the_terminal() {
        let session = agent_session(40);
        let ends = [64 * 1024, 7, 1].map(|read| {
            let mut eng = TerminalEngine::with_defaults(80, 24);
            for bytes in session.chunks(read) {
                eng.feed(bytes);
            }
            let snap = eng.snapshot(true, true);
            let cells: Vec<_> = snap
                .cells
                .iter()
                .map(|cell| (cell.col, cell.row, cell.ch, cell.fg, cell.bg, cell.bold))
                .collect();
            (eng.recent_text(10_000), state(&eng), eng.mode(), cells)
        });
        let [whole, sevens, ones] = &ends;
        assert_eq!(whole.0, sevens.0);
        assert_eq!(whole.0, ones.0);
        assert!(whole == sevens && whole == ones);

        // What was in the scrollback is still there. What the agent has
        // drawn over is nowhere, and nor is the page of the pager.
        let text = &whole.0;
        let earlier = String::from_utf8(lines(90)).expect("text");
        assert!(text.starts_with(&earlier.replace("\r\n", "\n")), "{text}");
        assert_eq!(text.matches("redraw before").count(), 1, "{text}");
        assert!(!text.contains("thinking") && !text.contains("page one"));
        assert!(text.ends_with("中文 \u{1f600}\n$"), "{text}");
    }

    fn row_text(snap: &RenderSnapshot, row: u16) -> String {
        snap.cells
            .iter()
            .filter(|cell| cell.row == row)
            .map(|cell| cell.ch)
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    #[test]
    fn what_tput_init_writes_leaves_the_screen_alone() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(&lines(30));
        eng.feed(b"$ tput init\r\n");
        let before = state(&eng);
        // For xterm-256color.
        eng.feed(b"\x1b[!p\x1b[?3;4l\x1b[4l\x1b>");
        assert_eq!(state(&eng), before);
        // A program that asks for 132 columns does not get them either.
        eng.feed(b"\x1b[?3h");
        assert_eq!((state(&eng), eng.cols()), (before, 80));
    }

    #[test]
    fn clear_scrollback_keeps_active_prompt_row_at_top() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"line1\r\nline2\r\nroot@ubuntu:~# typed");
        let _ = eng.clear_scrollback();
        assert_eq!(eng.recent_text(24), "root@ubuntu:~# typed");
        let snap = eng.snapshot(true, true);
        assert_eq!(snap.history_size, 0);
        assert_eq!(snap.cursor.row, 0);
        assert_eq!(snap.cursor.col, 20);
    }

    #[test]
    fn search_finds_matches_and_cycles() {
        let mut eng = TerminalEngine::with_defaults(80, 24);
        eng.feed(b"alpha beta\r\nALPHA gamma\r\n");
        let s1 = eng.search("alpha", false, true);
        assert_eq!(s1.total, 2);
        assert_eq!(s1.active_index, 0);
        let s2 = eng.search("alpha", false, true);
        assert_eq!(s2.active_index, 1);
    }

    /// Deleting one half of a wide character leaves the other behind, in the
    /// first column with nothing before it.
    #[test]
    fn a_cursor_on_half_a_character_is_drawn_on_the_screen() {
        for (bytes, col) in [("中\r\x1b[1P", 0), ("a中\x1b[3G", 1), ("a中b\x1b[4G", 3)] {
            let mut engine = TerminalEngine::new(20, 5, 100);
            engine.feed(bytes.as_bytes());
            let cursor = engine.snapshot(true, true).cursor;
            let at = (cursor.col, cursor.row, cursor.visible);
            assert_eq!(at, (col, 0, true), "{bytes:?}");
        }
    }

    /// Between two blinks the cursor of the terminal with the keyboard is not
    /// there, and nowhere while a program hides it.
    #[test]
    fn the_cursor_is_seen_unless_it_blinks_or_a_program_hides_it() {
        let mut engine = TerminalEngine::new(20, 5, 100);
        let seen = |engine: &TerminalEngine| {
            [(true, true), (true, false), (false, true), (false, false)]
                .map(|(focused, blink_on)| engine.snapshot(focused, blink_on).cursor.visible)
        };
        assert_eq!(seen(&engine), [true, false, true, true]);
        engine.feed(b"\x1b[?25l");
        assert_eq!(seen(&engine), [false; 4]);
        engine.feed(b"\x1b[?25h");
        assert_eq!(seen(&engine), [true, false, true, true]);
    }

    /// The cursor is as wide as what it stands on, from whichever half.
    #[test]
    fn the_cursor_covers_the_whole_of_a_wide_character() {
        let mut engine = TerminalEngine::new(20, 5, 100);
        engine.feed("a漢b".as_bytes());
        let at = |engine: &mut TerminalEngine, column: u16| {
            engine.feed(format!("\x1b[{column}G").as_bytes());
            let cursor = engine.snapshot(true, true).cursor;
            (cursor.col, cursor.wide)
        };
        let seen = [1, 2, 3, 4, 5].map(|column| at(&mut engine, column));
        assert_eq!(
            seen,
            [(0, false), (1, true), (1, true), (3, false), (4, false)]
        );
    }

    /// The text at the top of the view.
    fn first_row(engine: &TerminalEngine) -> String {
        let cells = engine.snapshot(true, true).cells;
        let row: String = cells.iter().filter(|c| c.row == 0).map(|c| c.ch).collect();
        row.trim_end().to_string()
    }

    /// Whoever reads back in the history sees the same text until they scroll,
    /// whatever part of the screen a program scrolls meanwhile.
    #[test]
    fn a_view_that_is_scrolled_up_stays_with_its_text() {
        // A history with room, and one that is full: that one gets no longer
        // when lines go into it.
        for (most, lines, top) in [(10_000, 100, "line 73"), (500, 700, "line 673")] {
            for (what, start, again) in [
                ("lines on the whole screen", "\x1b[8H", "\r\nbody"),
                ("lines below a header", "\x1b[2;8r\x1b[8H", "\r\nbody"),
                ("lines deleted in the middle", "", "\x1b[4H\x1b[M"),
                ("a part of the screen, up", "\x1b[3;6r", "\x1b[2S"),
                ("a part of the screen, down", "\x1b[3;6r", "\x1b[2T"),
                (
                    "both, in one frame",
                    "",
                    "\x1b[?2026h\x1b[4H\x1b[M\x1b[8H\r\nbody\x1b[?2026l",
                ),
                (
                    "a frame nobody ends",
                    "",
                    "\x1b[?2026h\x1b[4H\x1b[M\x1b[8H\r\nbody",
                ),
            ] {
                let mut engine = TerminalEngine::new(30, 8, most);
                for i in 0..lines {
                    engine.feed(format!("line {i}\r\n").as_bytes());
                }
                engine.feed(start.as_bytes());
                engine.scroll_display(20);
                assert_eq!(first_row(&engine), top, "{what}");
                for times in 1..=200 {
                    engine.feed(again.as_bytes());
                    engine.release_frame();
                    assert_eq!(first_row(&engine), top, "{what}, {times} times");
                }
            }
        }
    }

    /// The same when the alternate screen hides the view before it could be put
    /// back. What was scrolled comes to light when the program has left it.
    #[test]
    fn a_view_that_is_scrolled_up_stays_behind_the_alternate_screen() {
        let scrolled = [&b"\x1b[3;8r\x1b[8H"[..], &b"\n".repeat(200)].concat();
        let scrolled = scrolled.as_slice();
        let (there, back) = (&b"\x1b[?1049hpager"[..], &b"\x1b[r\x1b[?1049l"[..]);
        let in_the_history = |reads: &[&[&[u8]]]| {
            let mut engine = TerminalEngine::new(30, 8, 10_000);
            for i in 0..100 {
                engine.feed(format!("line {i}\r\n").as_bytes());
            }
            engine.scroll_display(20);
            for read in reads {
                engine.feed(&read.concat());
            }
            engine
        };
        for (what, reads) in [
            ("on the way there", &[&[scrolled, there][..], &[back]][..]),
            ("on the way back", &[&[there], &[back, scrolled]]),
            ("on both, all in one", &[&[scrolled, there, back, scrolled]]),
            (
                "in a frame",
                &[&[b"\x1b[?2026h", scrolled, there, b"\x1b[?2026l"], &[back]],
            ),
            (
                "in a frame nobody ends",
                &[&[b"\x1b[?2026h", scrolled, there]],
            ),
        ] {
            let mut engine = in_the_history(reads);
            let _ = engine.on_shell_mark(&ShellMark::CommandEnd { exit_code: None });
            assert_eq!(first_row(&engine), "line 73", "{what}");
        }
        // The window gets smaller or larger while the other screen is there.
        for rows in [5, 12] {
            let mut engine = in_the_history(&[&[scrolled, there]]);
            engine.resize(30, rows);
            engine.feed(back);
            assert_eq!(first_row(&engine), "line 73", "{rows} rows");
        }
    }

    /// What somebody has selected further up is what they copy, whatever part of
    /// the screen a program scrolls or clears meanwhile.
    #[test]
    fn what_is_selected_in_the_history_stays_selected() {
        for (most, lines) in [(10_000, 100), (500, 700)] {
            // Far up in the history, and right above the screen.
            for up in [60, 8] {
                for (what, out) in [
                    ("lines on the whole screen", "\x1b[8H\r\nbody\r\nbody"),
                    ("a part of the screen, up", "\x1b[3;6r\x1b[2S"),
                    ("a part of the screen, down", "\x1b[3;6r\x1b[2T"),
                    ("the top of the screen, down", "\x1b[1;6r\x1b[2T"),
                    ("back over the first row", "\x1b[H\x1bM"),
                    ("a line put in at the top", "\x1b[H\x1b[L"),
                    (
                        "a redraw that clears the screen",
                        "\x1b[?2026h\x1b[2J\x1b[Hbody\x1b[?2026l",
                    ),
                    ("one that nobody ends", "\x1b[?2026h\x1b[2J\x1b[Hbody"),
                    (
                        "lines both ways in one step",
                        "\x1b[H\x1b[2L\x1b[8H\r\nbody\r\nbody\x1b[H\x1bM",
                    ),
                ] {
                    let mut engine = TerminalEngine::new(30, 8, most);
                    for i in 0..lines {
                        engine.feed(format!("line {i}\r\n").as_bytes());
                    }
                    engine.scroll_display(up);
                    engine.start_selection(0, 2, 1, Side::Left);
                    engine.update_selection(29, 3, Side::Right);
                    let selected = engine.selected_text();
                    let first = lines - 8 + 1 - up + 2;
                    let expected = format!("line {first}\nline {}", first + 1);
                    assert_eq!(selected.as_deref(), Some(expected.as_str()));
                    for times in 1..=20 {
                        engine.feed(out.as_bytes());
                        engine.release_frame();
                        assert_eq!(engine.selected_text(), selected, "{what}, {times} times");
                    }
                }
            }
        }
    }

    /// What was selected on the screen is gone when a program clears it, also
    /// when the selection begins further up.
    #[test]
    fn what_is_selected_on_the_screen_goes_when_that_is_cleared() {
        for first_row in [0, 3] {
            for cursor in ["\x1b[H", "\x1b[2H", "\x1b[5;9H", "\x1b[8H"] {
                let mut engine = TerminalEngine::new(30, 8, 10_000);
                for i in 0..100 {
                    engine.feed(format!("line {i}\r\n").as_bytes());
                }
                // The first two rows that are seen are in the history.
                engine.scroll_display(2);
                engine.start_selection(0, first_row, 1, Side::Left);
                engine.update_selection(29, 5, Side::Right);
                assert!(engine.selected_text().is_some());
                engine.feed(format!("{cursor}\x1b[?2026h\x1b[2Jnew\x1b[?2026l").as_bytes());
                assert_eq!(engine.selected_text(), None, "{first_row}, {cursor:?}");
            }
        }
    }

    /// A selection on the screen goes where its text goes. One in the history
    /// ends with it, and does not come to stand on what came after.
    #[test]
    fn a_selection_follows_its_text_and_ends_with_it() {
        for (what, up, out, kept) in [
            ("a part of the screen, up", 2, "\x1b[3;8r\x1b[S", true),
            ("a part of the screen, down", 2, "\x1b[3;8r\x1b[T", true),
            ("an erased history", 12, "\x1b[3J\x1b[8H{lines}", false),
            ("a reset", 12, "\x1bc{lines}", false),
        ] {
            let mut engine = TerminalEngine::new(30, 8, 10_000);
            for i in 0..100 {
                engine.feed(format!("line {i}\r\n").as_bytes());
            }
            engine.scroll_display(up);
            engine.start_selection(0, 6, 1, Side::Left);
            engine.update_selection(29, 6, Side::Right);
            let selected = engine.selected_text();
            assert!(selected.is_some());
            engine.feed(out.replace("{lines}", &"\r\nbody".repeat(200)).as_bytes());
            assert_eq!(engine.selected_text(), selected.filter(|_| kept), "{what}");
        }
    }

    /// More lines in one read than a full history has room for: nothing tells
    /// how many there were. On the whole screen the core knows, and it is right.
    #[test]
    fn a_read_of_very_many_lines_leaves_the_view_with_its_text() {
        let most = 3 * SPARE_HISTORY;
        let mut engine = TerminalEngine::new(30, 8, most);
        for i in 0..most + 100 {
            engine.feed(format!("line {i}\r\n").as_bytes());
        }
        engine.scroll_display(20);
        let top = first_row(&engine);
        assert_eq!(top, format!("line {}", most + 100 - 8 + 1 - 20));
        engine.feed(&b"body\r\n".repeat(SPARE_HISTORY + 200));
        assert_eq!(first_row(&engine), top);
    }

    /// The room there is for a step is not seen from outside.
    #[test]
    fn a_history_keeps_no_more_than_it_is_to() {
        let mut engine = TerminalEngine::new(30, 8, 500);
        let kept = |engine: &TerminalEngine| engine.snapshot(true, true).history_size;
        for lines in [400, 400, 5_000] {
            engine.feed(&b"line\r\n".repeat(lines));
        }
        assert_eq!(kept(&engine), 500);
        // A window that gets smaller pushes lines up into it.
        engine.resize(30, 3);
        assert_eq!(kept(&engine), 500);
        engine.feed(b"\x1b[?1049h");
        engine.resize(30, 2);
        engine.feed(b"\x1b[?1049l");
        assert_eq!(kept(&engine), 500);
    }

    // ── A connection made anew ──────────────────────────────────────────────
    //
    // What tmux really sends is in `tests/reconnect.rs`.

    /// What tmux draws for a client of 20 columns and 6 rows.
    fn drawing(rows: &[&str]) -> Vec<u8> {
        let mut rows = rows.to_vec();
        let cursor = rows.len();
        rows.resize(6, "");
        let rows = rows.join("\x1b[K\r\n");
        format!("\x1b[?1h\x1b=\x1b[H\x1b[2J\x1b[1;6r\x1b[H{rows}\x1b[K\x1b[{cursor};3H")
            .into_bytes()
    }

    /// Opens the connection anew, draws `rows` and answers `facts`.
    fn reconnect(eng: &mut TerminalEngine, rows: &[&str], facts: PaneFacts) {
        let _ = eng.begin_connection(GridSize::new(20, 6), "14:02".into());
        let held = eng.feed(&drawing(rows));
        assert!(!held.dirty);
        let _ = eng.pane_is(held.asks_about_pane.unwrap(), facts);
        while let Some(deadline) = eng.deadline() {
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            let _ = eng.flush_stale_sync();
        }
    }

    fn facts(activity: PaneActivity, age: u64) -> PaneFacts {
        PaneFacts {
            activity,
            session_age: Some(Duration::from_secs(age)),
            ..PaneFacts::default()
        }
    }

    #[test]
    fn another_shell_begins_below_the_old_screen_and_a_line() {
        let mut eng = TerminalEngine::with_defaults(20, 6);
        let _ = eng.feed(b"% make\r\nok\r\n% ");
        // As old as the terminal's shell: it is that one.
        eng.shell_since = SystemTime::now() - Duration::from_secs(100);
        reconnect(
            &mut eng,
            &["% make", "ok", "% "],
            facts(PaneActivity::Prompt, 98),
        );
        assert_eq!(eng.recent_text(100), "% make\nok\n%");
        // This one is younger. It has the same on its screen, by chance.
        reconnect(
            &mut eng,
            &["% make", "ok", "% "],
            facts(PaneActivity::Prompt, 90),
        );
        let anew = "% make\nok\n%\nThis is a new shell\n% make\nok\n%";
        assert_eq!(eng.recent_text(100), anew, "cut where the terminal ends");
        // From now on it is the one that the terminal has.
        reconnect(
            &mut eng,
            &["% make", "ok", "% "],
            facts(PaneActivity::Prompt, 2),
        );
        assert_eq!(eng.recent_text(100), anew);
    }

    #[test]
    fn a_full_screen_program_is_known_by_its_command_or_by_what_it_switched_on() {
        use PaneActivity::{Prompt, Running, Tui, Unknown};
        let command = |text: &str| ShellMark::OutputStart {
            command: Some(ssh_client_core::terminal::CommandLine {
                text: text.into(),
                truncated: false,
                partial: false,
                late: false,
            }),
        };
        let before = |mark: Option<ShellMark>, output: &[u8], is| {
            let mut eng = TerminalEngine::with_defaults(20, 6);
            if let Some(mark) = mark {
                let _ = eng.on_shell_mark(&mark);
            }
            let _ = eng.feed(output);
            eng.activity_before(is)
        };
        assert_eq!(before(None, b"", Tui), Unknown);
        assert_eq!(before(None, b"\x1b[?1000h", Tui), Tui);
        assert_eq!(before(None, b"\x1b[?1049h", Prompt), Tui);
        for program in ["vi a", "sudo -E /usr/bin/less b", "nvtop"] {
            assert_eq!(before(Some(command(program)), b"", Tui), Tui, "{program}");
            assert_eq!(before(Some(command(program)), b"", Prompt), Tui);
        }
        assert_eq!(before(Some(command("lessen a")), b"", Tui), Running);
        // What an agent has written stays, also when it has ended meanwhile.
        let frame = b"\x1b[?2026h\x1b[?2026l";
        assert_eq!(before(Some(command("claude")), b"", Running), Tui);
        assert_eq!(before(Some(command("claude")), frame, Prompt), Running);
        assert_eq!(before(Some(command("./run")), frame, Tui), Tui);
        let over = ShellMark::CommandEnd { exit_code: None };
        assert_eq!(before(Some(over), b"", Prompt), Prompt);
        // A prompt ends what the program before it has switched on.
        let mut eng = TerminalEngine::with_defaults(20, 6);
        let _ = eng.on_shell_mark(&command("claude"));
        let _ = eng.feed(frame);
        let _ = eng.on_shell_mark(&ShellMark::PromptStart { integration: None });
        assert_eq!(eng.activity_before(Running), Prompt);
    }

    #[test]
    fn what_the_host_says_holds_until_the_shell_says_something() {
        let mut eng = TerminalEngine::with_defaults(20, 6);
        let _ = eng.on_shell_mark(&ShellMark::PromptStart { integration: None });
        let _ = eng.feed(b"% ");
        reconnect(&mut eng, &["~", "~"], facts(PaneActivity::Tui, 50));
        // Its program draws its own screen, so nothing of it is kept.
        let before = eng.recent_text(100);
        assert!(before.contains("Output may be"), "{before}");
        reconnect(&mut eng, &["~ a", "~ b"], facts(PaneActivity::Tui, 50));
        assert_eq!(eng.recent_text(100), before.replace("~\n~", "~ a\n~ b"));
    }
}
