//! Safe macOS manager coordinating `TerminalEngine` state and `TethraMetalTerminalView`s.
//!
//! All `unsafe` AppKit / Metal / dispatch operations are encapsulated here so
//! `apps/tauri/src-tauri` keeps `#![forbid(unsafe_code)]`.

// This code runs under AppKit callbacks and inside frames, where a panic is a
// crash in someone's terminal. The lints keep panicking shortcuts out of it;
// test modules opt out.
#![deny(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::panic,
    clippy::unreachable
)]

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2_app_kit::{NSView, NSWindow};
use objc2_foundation::{
    MainThreadMarker, NSDate, NSDateFormatter, NSDateFormatterStyle, NSPoint, NSRect, NSSize,
};
use objc2_metal::MTLCreateSystemDefaultDevice;
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use ssh_client_core::terminal::ShellMark;
use uuid::Uuid;

use crate::clipboard::{
    Clipboard, ClipboardNotice, ClipboardRequest, OSC52_MAX_BYTES, Osc52Policy,
};
use crate::geometry::TerminalRect;
use crate::panic_guard::contained;
use crate::paste::{PasteOutcome, PasteReason};
use crate::theme::NativePalette;
use crate::view::{SessionShared, SystemClipboard, TethraMetalTerminalView};
use crate::vt::{
    ClipboardRead, CursorStylePref, GridSize, PaneFacts, TerminalEngine, VtFeedOutcome,
};

pub type EventSink = Arc<dyn Fn(NativeTerminalEvent) + Send + Sync>;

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
    /// Ask before a paste of several lines goes to a receiver that would run
    /// each line as it arrives. On unless it is sent as false.
    #[serde(default = "enabled")]
    pub confirm_multiline_paste: bool,
    /// What programs may do with the clipboard through OSC 52: `off`,
    /// `write` or `readWrite`. `write` unless it is sent, and for any other
    /// value.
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
    /// A person used the terminal: a key, a click, a scroll or a paste. One
    /// for each, beside whatever else it leads to.
    ///
    /// Only the view's handlers of those emit it. Nothing else says that
    /// somebody is there: `Input` carries the replies to programs and the
    /// reports of focus as well, and those come without anyone.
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
    /// A program used the clipboard through OSC 52, or was refused.
    Clipboard {
        session_id: Uuid,
        notice: ClipboardNotice,
    },
    Action {
        session_id: Uuid,
        action: NativeTerminalAction,
    },
    /// The view stopped drawing after its renderer failed several frames in a
    /// row. Output still reaches the terminal state; the pane keeps showing
    /// its last good frame until its size, scale or font changes.
    RenderFault {
        session_id: Uuid,
    },
    /// The session has its connection back, and its screen waits for what can
    /// be found out about the pane: [`NativeTerminalManager::pane_is`]. Without
    /// an answer it is shown after a while all the same.
    AsksAboutPane {
        session_id: Uuid,
        /// Which connection of the session it is.
        connection: u64,
    },
    /// The session is gone. No `Input` and no `Resize` for it comes after
    /// this.
    Disposed {
        session_id: Uuid,
    },
}

/// What a pane is told that asks for the view of a terminal that is gone.
const CLOSED: &str = "the terminal is closed";

/// What a caller is told when the main-thread half of a call panicked.
const VIEW_FAILED: &str = "the native terminal view failed; the error is in the log";

/// True when a Metal GPU device is available on this Mac.
pub fn is_available() -> bool {
    MTLCreateSystemDefaultDevice().is_some()
}

/// Wrapper storing a main-thread-only `Retained<TethraMetalTerminalView>` inside
/// a global table that is ONLY ever accessed on the macOS main thread.
struct MainThreadViewEntry {
    view: Retained<TethraMetalTerminalView>,
    desired_visible: bool,
}

// SAFETY: `MainThreadViewEntry` is ONLY ever created, accessed, mutated, or
// dropped inside closures executing on the macOS main queue (`MainThreadMarker`).
unsafe impl Send for MainThreadViewEntry {}

struct MainViews {
    map: HashMap<Uuid, MainThreadViewEntry>,
    globally_hidden: bool,
}

static MAIN_VIEWS: std::sync::OnceLock<Mutex<MainViews>> = std::sync::OnceLock::new();

fn main_views() -> &'static Mutex<MainViews> {
    MAIN_VIEWS.get_or_init(|| {
        Mutex::new(MainViews {
            map: HashMap::new(),
            globally_hidden: false,
        })
    })
}

/// Runs `f` on the main thread: at once when already there, otherwise queued.
///
/// A panic in `f` stops here. Queued, it would otherwise cross libdispatch,
/// which aborts the process; run at once, it would unwind into whoever called
/// in on the main thread, which is usually a system callback.
fn on_main_async<F>(what: &'static str, f: F)
where
    F: FnOnce(MainThreadMarker) + Send + 'static,
{
    if let Some(mtm) = MainThreadMarker::new() {
        contained(what, (), || f(mtm));
    } else {
        DispatchQueue::main().exec_async(move || {
            contained(what, (), || {
                // The main queue is only ever drained by the main thread.
                if let Some(mtm) = MainThreadMarker::new() {
                    f(mtm);
                }
            });
        });
    }
}

/// Runs `f` on the main thread and waits for its result. A panic in `f`
/// stops here and the caller gets `fallback`.
fn on_main_sync<F, R>(what: &'static str, fallback: R, f: F) -> R
where
    F: FnOnce(MainThreadMarker) -> R + Send,
    R: Send,
{
    if let Some(mtm) = MainThreadMarker::new() {
        contained(what, fallback, || f(mtm))
    } else {
        let mut out: Option<R> = None;
        let out_slot = &mut out;
        DispatchQueue::main().exec_sync(|| {
            *out_slot = contained(what, None, || MainThreadMarker::new().map(f));
        });
        out.unwrap_or(fallback)
    }
}

/// The part of `rect` that lies inside `content_view`, still in CSS
/// coordinates. A frame from the web side is not trusted: one with a
/// coordinate that is not finite is refused, and no frame reaches past the
/// window, so none can ask for more cells than the window has room for.
fn pane_rect(content_view: &NSView, rect: TerminalRect) -> Result<TerminalRect, String> {
    let bounds = content_view.bounds();
    rect.within(bounds.size.width, bounds.size.height)
        .map_err(|err| err.to_string())
}

/// Convert CSS viewport coordinates (origin top-left of webview/contentView)
/// into AppKit `NSView` frame coordinates inside `content_view`.
fn css_rect_to_appkit(content_view: &NSView, rect: TerminalRect) -> NSRect {
    let bounds = content_view.bounds();
    let w = rect.width.max(0.0);
    let h = rect.height.max(0.0);
    let y = if content_view.isFlipped() {
        rect.y
    } else {
        (bounds.size.height - (rect.y + h)).max(0.0)
    };
    NSRect::new(NSPoint::new(rect.x, y), NSSize::new(w, h))
}

/// Gives an attached view the frame the web side asked for.
///
/// A hidden pane whose frame cannot hold a grid is being removed or laid out
/// (an unmounted element measures 0 x 0): its view keeps the frame it has,
/// and with it the grid. A visible one gets the frame, however small, so the
/// view never covers what is beside the pane; the view then keeps its grid
/// and draws it clipped.
fn place_view(
    view: &TethraMetalTerminalView,
    content_view: &NSView,
    rect: TerminalRect,
    visible: bool,
) -> Result<(), String> {
    let rect = pane_rect(content_view, rect)?;
    if visible || view.holds_a_grid(rect.width, rect.height) {
        view.setFrame(css_rect_to_appkit(content_view, rect));
    }
    Ok(())
}

/// How often the cursor of the view that has the keyboard is seen to.
const BLINK_TICK: Duration = Duration::from_millis(250);

/// Tells the timer thread when the next DEC 2026 frame has been held back for
/// long enough. The program that began it may be waiting for a reply, or gone.
#[derive(Default)]
struct FrameClock {
    /// No open frame is due before this. It may have ended by itself since.
    due: Mutex<Option<Instant>>,
    sooner: Condvar,
}

impl FrameClock {
    /// A frame is open and is to be let go of at `deadline`.
    fn set(&self, deadline: Instant) {
        let mut due = self.due.lock();
        if due.is_none_or(|due| deadline < due) {
            *due = Some(deadline);
            self.sooner.notify_one();
        }
    }

    /// Waits for a frame to be due, and no longer than until `limit`. True
    /// when one is.
    fn wait(&self, limit: Instant) -> bool {
        let mut due = self.due.lock();
        loop {
            let now = Instant::now();
            if due.is_some_and(|due| due <= now) {
                *due = None;
                return true;
            }
            if limit <= now {
                return false;
            }
            let until = due.map_or(limit, |due| due.min(limit));
            self.sooner.wait_until(&mut due, until);
        }
    }
}

pub struct NativeTerminalManager {
    sessions: Mutex<HashMap<Uuid, Arc<SessionShared>>>,
    /// The settings as the app last told them, and None until it does.
    config: Mutex<Option<NativeTerminalConfig>>,
    sink: EventSink,
    clipboard: Arc<dyn Clipboard>,
    frames: Arc<FrameClock>,
}

impl NativeTerminalManager {
    pub fn new<F>(sink: F) -> Arc<Self>
    where
        F: Fn(NativeTerminalEvent) + Send + Sync + 'static,
    {
        Self::with_clipboard(sink, Arc::new(SystemClipboard))
    }

    /// A manager whose sessions copy to and paste from `clipboard` instead of
    /// the system clipboard.
    pub fn with_clipboard<F>(sink: F, clipboard: Arc<dyn Clipboard>) -> Arc<Self>
    where
        F: Fn(NativeTerminalEvent) + Send + Sync + 'static,
    {
        let mgr = Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
            config: Mutex::default(),
            sink: Arc::new(sink),
            clipboard,
            frames: Arc::default(),
        });

        // Ends with the manager. It wakes the main thread for a cursor that
        // blinks and for nothing else.
        let (manager, frames) = (Arc::downgrade(&mgr), Arc::clone(&mgr.frames));
        std::thread::Builder::new()
            .name("tethra-metal-tick".into())
            .spawn(move || {
                let mut next_blink = Instant::now() + BLINK_TICK;
                loop {
                    let due = frames.wait(next_blink);
                    let Some(manager) = manager.upgrade() else {
                        return;
                    };
                    if due {
                        manager.release_late_frames();
                    }
                    if next_blink <= Instant::now() {
                        if manager.has_a_cursor_that_blinks() {
                            blink();
                        }
                        next_blink = Instant::now() + BLINK_TICK;
                    }
                }
            })
            .ok();

        mgr
    }

    /// Makes the engine of a terminal that has been opened.
    ///
    /// A terminal that has one already was opened anew, because its connection
    /// was lost or closed. It keeps its engine and what is on it. `cols` and
    /// `rows` are what its host was told, and its output from here on is the new
    /// connection's: see [`TerminalEngine::begin_connection`].
    ///
    /// `config` is what the settings were when the terminal was asked for,
    /// and its host may have taken long to answer. Settings that were told
    /// to `update_config` hold instead: they are as new, or newer.
    pub fn create_session(
        &self,
        session_id: Uuid,
        cols: usize,
        rows: usize,
        config: NativeTerminalConfig,
    ) {
        let mut sessions = self.sessions.lock();
        // Looked up with the sessions locked: a change that is not told yet
        // will find this session among them.
        let config = self.config.lock().clone().unwrap_or(config);
        if let Some(existing) = sessions.get(&session_id).cloned() {
            existing.set_osc52_policy(Osc52Policy::from_pref(&config.osc52));
            set_palette(&mut existing.engine.lock(), &config);
            *existing.config.lock() = config;
            drop(sessions);
            self.begin_connection(&existing, GridSize::new(cols, rows));
            return;
        }
        let shared = self.new_session(session_id, cols, rows, config);
        sessions.insert(session_id, shared);
    }

    fn begin_connection(&self, shared: &Arc<SessionShared>, told: GridSize) {
        let mut size = told;
        self.step_of(shared, |engine| {
            size = GridSize::new(engine.cols(), engine.rows());
            engine.begin_connection(told, time_of_day())
        });
        if size != told {
            // Its view was given another size meanwhile and has said so, to a
            // connection that was gone.
            shared.emit_to_pty(NativeTerminalEvent::Resize {
                session_id: shared.session_id,
                cols: size.cols as u32,
                rows: size.rows as u32,
            });
        }
    }

    /// What was found out about the pane of a session, after it asked with
    /// [`NativeTerminalEvent::AsksAboutPane`].
    pub fn pane_is(&self, session_id: Uuid, connection: u64, facts: PaneFacts) {
        self.step(session_id, |engine| engine.pane_is(connection, facts));
    }

    fn new_session(
        &self,
        session_id: Uuid,
        cols: usize,
        rows: usize,
        config: NativeTerminalConfig,
    ) -> Arc<SessionShared> {
        let mut engine = TerminalEngine::new(cols, rows, config.scrollback);
        engine.set_cursor_style(CursorStylePref::from_str_pref(&config.cursor_style));
        engine.set_osc52_policy(Osc52Policy::from_pref(&config.osc52));
        set_palette(&mut engine, &config);
        Arc::new(SessionShared {
            session_id,
            engine: Mutex::new(engine),
            config: Mutex::new(config),
            clipboard: Arc::clone(&self.clipboard),
            clipboard_queue: Mutex::default(),
            refusals: Mutex::default(),
            dirty: AtomicBool::new(true),
            render_scheduled: AtomicBool::new(false),
            focused: AtomicBool::new(false),
            ended: Mutex::default(),
            sink: Arc::clone(&self.sink),
        })
    }

    pub fn has_session(&self, session_id: Uuid) -> bool {
        self.sessions.lock().contains_key(&session_id)
    }

    /// Feed raw PTY bytes directly into the Rust VT engine (zero base64/JSON/DOM).
    /// Returns `true` if the session is managed by the native Metal engine.
    pub fn feed_output(&self, session_id: Uuid, bytes: &[u8]) -> bool {
        self.step(session_id, |engine| engine.feed(bytes))
    }

    /// One of the shell's marks in the session's output. It comes after
    /// `feed_output` of every byte up to the end of the mark and before any
    /// byte after it. The directory, the branch and the prompt boundaries of
    /// a session come from here; nothing reads them from the output.
    pub fn on_shell_mark(&self, session_id: Uuid, mark: &ShellMark) {
        self.step(session_id, |engine| engine.on_shell_mark(mark));
    }

    pub fn recover_at_prompt_boundary(&self, session_id: Uuid) {
        self.step(session_id, TerminalEngine::recover_at_prompt_boundary);
    }

    /// Takes a session's engine one step on and has what is new drawn. False
    /// when there is no such session.
    fn step(
        &self,
        session_id: Uuid,
        step: impl FnOnce(&mut TerminalEngine) -> VtFeedOutcome,
    ) -> bool {
        let Some(shared) = self.sessions.lock().get(&session_id).cloned() else {
            return false;
        };
        self.step_of(&shared, step);
        true
    }

    fn step_of(
        &self,
        shared: &Arc<SessionShared>,
        step: impl FnOnce(&mut TerminalEngine) -> VtFeedOutcome,
    ) {
        let mut open_until = None;
        let dirty = run_on_engine(shared, |engine| {
            let outcome = step(engine);
            open_until = engine.deadline();
            outcome
        });
        if let Some(deadline) = open_until {
            self.frames.set(deadline);
        }
        if dirty {
            schedule_render(shared);
        }
    }

    /// Only the cursor of a view that has the keyboard blinks.
    fn has_a_cursor_that_blinks(&self) -> bool {
        self.sessions.lock().values().any(|shared| {
            shared.focused.load(Ordering::Relaxed) && shared.config.lock().cursor_blink
        })
    }

    /// Lets go of every frame whose time is up, and sees to it that this is
    /// called again for those that are still open. It makes no difference
    /// whether anyone sees the session or whether it has a view.
    fn release_late_frames(&self) {
        let sessions: Vec<Arc<SessionShared>> = self.sessions.lock().values().cloned().collect();
        for shared in sessions {
            // One session's fault must not keep the others waiting.
            contained("late frame", (), || {
                self.step_of(&shared, TerminalEngine::flush_stale_sync);
            });
        }
    }

    /// Attach or update a native `TethraMetalTerminalView` inside `ns_window_ptr`.
    pub fn attach_to_window(
        &self,
        session_id: Uuid,
        ns_window_ptr: usize,
        rect: TerminalRect,
        visible: bool,
    ) -> Result<(u32, u32), String> {
        if ns_window_ptr == 0 {
            return Err("null NSWindow pointer".into());
        }
        rect.check_finite().map_err(|err| err.to_string())?;
        // A terminal is opened before its pane asks for a view, so one that is
        // not there is closed.
        let shared = self.sessions.lock().get(&session_id).map(Arc::clone);
        let shared = shared.ok_or(CLOSED)?;

        on_main_sync("attach", Err(VIEW_FAILED.into()), move |mtm| {
            let window: &NSWindow = unsafe { &*(ns_window_ptr as *const NSWindow) };
            let Some(content_view) = window.contentView() else {
                return Err("NSWindow has no contentView".into());
            };
            let scale = (window.backingScaleFactor() as f32).max(1.0);

            // Closed while this was on its way. The removal of its view has
            // been and gone; one that is still to come finds the view.
            if *shared.ended.lock() {
                return Err(CLOSED.into());
            }
            let mut guard = main_views().lock();
            let globally_hidden = guard.globally_hidden;
            if let Some(entry) = guard.map.get_mut(&session_id) {
                entry.desired_visible = visible;
                let view = entry.view.clone();
                drop(guard);
                // Re-parent if moved to another OS window.
                let same_parent = unsafe { view.superview() }
                    .is_some_and(|p| Retained::as_ptr(&p) == Retained::as_ptr(&content_view));
                if !same_parent {
                    view.removeFromSuperview();
                    content_view.addSubview(&view);
                }
                place_view(&view, &content_view, rect, visible)?;
                view.setHidden(globally_hidden || !visible);
                let size = view.sync_backing_scale_and_size();
                if !globally_hidden && visible {
                    view.render_now();
                }
                return Ok(size);
            }
            drop(guard);

            let frame = css_rect_to_appkit(&content_view, pane_rect(&content_view, rect)?);
            let view = TethraMetalTerminalView::new(mtm, frame, shared, scale)?;
            content_view.addSubview(&view);
            view.setHidden(globally_hidden || !visible);
            // Track the view before anything below can fail, so a failed
            // attach never leaves a view in the window that nothing can move,
            // hide or remove.
            main_views().lock().map.insert(
                session_id,
                MainThreadViewEntry {
                    view: view.clone(),
                    desired_visible: visible,
                },
            );
            let size = view.sync_backing_scale_and_size();
            if !globally_hidden && visible {
                view.render_now();
            }
            Ok(size)
        })
    }

    pub fn set_frame(
        &self,
        session_id: Uuid,
        rect: TerminalRect,
        visible: bool,
    ) -> Result<(u32, u32), String> {
        rect.check_finite().map_err(|err| err.to_string())?;
        on_main_sync("set frame", Err(VIEW_FAILED.into()), move |_mtm| {
            let mut guard = main_views().lock();
            let globally_hidden = guard.globally_hidden;
            let Some(entry) = guard.map.get_mut(&session_id) else {
                return Err("native terminal view not attached".into());
            };
            entry.desired_visible = visible;
            let view = entry.view.clone();
            drop(guard);

            if let Some(parent) = unsafe { view.superview() } {
                place_view(&view, &parent, rect, visible)?;
            }
            view.setHidden(globally_hidden || !visible);
            let size = view.sync_backing_scale_and_size();
            if !globally_hidden && visible {
                view.render_now();
            }
            Ok(size)
        })
    }

    /// Shows or hides a session's view and touches nothing else: not its
    /// frame, not its grid. This is how a pane that is leaving the page is
    /// hidden, since it has no frame left to report.
    pub fn set_visible(&self, session_id: Uuid, visible: bool) {
        on_main_async("set visible", move |_mtm| {
            let mut guard = main_views().lock();
            let globally_hidden = guard.globally_hidden;
            let Some(entry) = guard.map.get_mut(&session_id) else {
                return;
            };
            entry.desired_visible = visible;
            let view = entry.view.clone();
            drop(guard);

            view.setHidden(globally_hidden || !visible);
            if !globally_hidden && visible {
                view.render_now();
            }
        });
    }

    /// Makes the next `frames` frames of a session's view fail, so a test can
    /// drive what the view does about failed frames. Debug builds only.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn fail_next_frames(&self, session_id: Uuid, frames: u32) {
        on_main_sync("fail next frames", (), move |_mtm| {
            if let Some(entry) = main_views().lock().map.get(&session_id) {
                entry.view.fail_next_frames(frames);
            }
        });
    }

    /// Hide or restore all native views (used while HTML modals / Command
    /// Palette / Launcher / Settings overlay the window).
    pub fn set_all_hidden(&self, hidden: bool) {
        on_main_async("hide all", move |_mtm| {
            let mut guard = main_views().lock();
            if guard.globally_hidden == hidden {
                return;
            }
            guard.globally_hidden = hidden;
            let items: Vec<(Retained<TethraMetalTerminalView>, bool)> = guard
                .map
                .values()
                .map(|e| (e.view.clone(), e.desired_visible))
                .collect();
            drop(guard);

            for (view, desired_visible) in items {
                view.setHidden(hidden || !desired_visible);
                if !hidden && desired_visible {
                    view.render_now();
                }
            }
        });
    }

    pub fn focus(&self, session_id: Uuid) {
        on_main_async("focus", move |_mtm| {
            let guard = main_views().lock();
            if guard.globally_hidden {
                return;
            }
            let Some(entry) = guard.map.get(&session_id) else {
                return;
            };
            if !entry.desired_visible {
                return;
            }
            let view = entry.view.clone();
            drop(guard);
            if let Some(window) = view.window() {
                window.makeFirstResponder(Some(&view));
            }
            view.render_now();
        });
    }

    /// Takes the settings as they are now, for the terminals there are and
    /// for every one that is made after this. A palette that cannot be read is
    /// refused and the one before it stays. The other settings hold all the
    /// same: one of them says what programs may do with the clipboard.
    pub fn update_config(&self, mut config: NativeTerminalConfig) -> Result<(), String> {
        let palette = config.palette.as_ref().map(NativePalette::resolve);
        let (palette, taken) = match palette.transpose() {
            Ok(palette) => (palette, Ok(())),
            Err(error) => (None, Err(error)),
        };
        {
            let mut current = self.config.lock();
            if taken.is_err() {
                config.palette = current.take().and_then(|before| before.palette);
            }
            *current = Some(config.clone());
        }
        let sessions: Vec<Arc<SessionShared>> = self.sessions.lock().values().cloned().collect();
        let osc52 = Osc52Policy::from_pref(&config.osc52);
        for s in sessions {
            // The clipboard setting holds from the next byte of output on.
            s.set_osc52_policy(osc52);
            if let Some(palette) = &palette {
                s.engine.lock().set_palette(palette.clone());
            }
            *s.config.lock() = config.clone();
        }
        on_main_async("apply config", move |_mtm| {
            let views: Vec<Retained<TethraMetalTerminalView>> = main_views()
                .lock()
                .map
                .values()
                .map(|e| e.view.clone())
                .collect();
            for v in views {
                // One view's fault must not keep the new settings from the others.
                contained("apply config to one view", (), || v.apply_config(&config));
            }
        });
        taken
    }

    /// Pastes `text`, or what is on the clipboard when `text` is empty.
    ///
    /// The text is cleaned first. It is written to the PTY unless the user
    /// has to agree to it: then nothing is written and the answer says why.
    /// The caller asks, and calls again with the cleaned text and the reasons
    /// the user agreed to in `confirmed`. Whether to ask is decided anew on
    /// that call, against what the terminal is running by then.
    pub fn paste_text(
        &self,
        session_id: Uuid,
        text: &str,
        confirmed: &[PasteReason],
    ) -> PasteOutcome {
        let Some(shared) = self.sessions.lock().get(&session_id).cloned() else {
            return PasteOutcome::NoSession;
        };
        let outcome = if text.is_empty() {
            let clipboard = Arc::clone(&shared.clipboard);
            let pb = on_main_sync("read pasteboard", None, move |_| clipboard.read())
                .unwrap_or_default();
            shared.paste(&pb, confirmed)
        } else {
            shared.paste(text, confirmed)
        };
        if matches!(outcome, PasteOutcome::Sent { .. }) {
            schedule_render(&shared);
        }
        outcome
    }

    /// Says whether the session runs inside a terminal multiplexer, where
    /// bracketed paste being on says nothing about the program in the pane.
    pub fn set_multiplexed(&self, session_id: Uuid, multiplexed: bool) {
        if let Some(shared) = self.sessions.lock().get(&session_id).cloned() {
            shared.engine.lock().set_multiplexed(multiplexed);
        }
    }

    pub fn get_selection(&self, session_id: Uuid) -> String {
        self.sessions
            .lock()
            .get(&session_id)
            .and_then(|s| s.engine.lock().selected_text())
            .unwrap_or_default()
    }

    pub fn copy_selection(&self, session_id: Uuid) -> bool {
        let text = self.get_selection(session_id);
        if text.is_empty() {
            return false;
        }
        let clipboard = Arc::clone(&self.clipboard);
        on_main_sync("copy selection", false, move |_mtm| clipboard.write(&text))
    }

    pub fn clear(&self, session_id: Uuid) {
        self.step(session_id, TerminalEngine::clear_scrollback);
    }

    pub fn reset(&self, session_id: Uuid) {
        self.step(session_id, TerminalEngine::reset);
    }

    pub fn search(
        &self,
        session_id: Uuid,
        query: &str,
        case_sensitive: bool,
        forward: bool,
    ) -> (usize, usize) {
        let Some(shared) = self.sessions.lock().get(&session_id).cloned() else {
            return (0, 0);
        };
        let status = shared.engine.lock().search(query, case_sensitive, forward);
        schedule_render(&shared);
        (status.active_index, status.total)
    }

    pub fn clear_search(&self, session_id: Uuid) {
        let Some(shared) = self.sessions.lock().get(&session_id).cloned() else {
            return;
        };
        shared.engine.lock().clear_search();
        schedule_render(&shared);
    }

    pub fn recent_text(&self, session_id: Uuid, max_lines: usize) -> String {
        self.sessions
            .lock()
            .get(&session_id)
            .map(|s| s.engine.lock().recent_text(max_lines))
            .unwrap_or_default()
    }

    pub fn dispose_session(&self, session_id: Uuid) {
        let session = self.sessions.lock().remove(&session_id);
        if let Some(shared) = session {
            shared.end();
        }
        on_main_async("dispose", move |_mtm| {
            if let Some(entry) = main_views().lock().map.remove(&session_id) {
                entry.view.removeFromSuperview();
            }
        });
    }

    pub fn dispose_all(&self) {
        let sessions = std::mem::take(&mut *self.sessions.lock());
        for shared in sessions.values() {
            shared.end();
        }
        on_main_async("dispose all", |_mtm| {
            let drained: Vec<_> = main_views().lock().map.drain().collect();
            for (_id, entry) in drained {
                entry.view.removeFromSuperview();
            }
        });
    }
}

/// The time of day as the user has set the clock of this Mac.
fn time_of_day() -> String {
    let time = NSDateFormatter::localizedStringFromDate_dateStyle_timeStyle(
        &NSDate::now(),
        NSDateFormatterStyle::NoStyle,
        NSDateFormatterStyle::ShortStyle,
    );
    // The system writes a narrow space that many fonts do not have.
    time.to_string().replace('\u{202f}', " ")
}

/// Gives `engine` the colors of `config`. A terminal is opened whatever its
/// colors are: ones that cannot be read are left out.
fn set_palette(engine: &mut TerminalEngine, config: &NativeTerminalConfig) {
    match config.palette.as_ref().map(NativePalette::resolve) {
        Some(Ok(palette)) => engine.set_palette(palette),
        Some(Err(error)) => tracing::warn!(%error, "a terminal keeps the colors it has"),
        None => {}
    }
}

/// Blinks the cursor of the view that has the keyboard, if it is shown.
fn blink() {
    on_main_async("cursor blink", |_mtm| {
        let guard = main_views().lock();
        if guard.globally_hidden || guard.map.is_empty() {
            return;
        }
        let views: Vec<Retained<TethraMetalTerminalView>> = guard
            .map
            .values()
            .filter(|e| e.desired_visible)
            .map(|e| e.view.clone())
            .collect();
        drop(guard);
        for v in views {
            // One view's fault must not skip the others.
            contained("cursor blink of one view", (), || v.tick_blink());
        }
    });
}

/// Takes a session's engine one step on and sees to what programs asked for
/// in it. True when there is something new to draw.
///
/// Output is fed on one thread, and others take steps as well: a frame whose
/// time is up is let go of on the timer's, and a clear or a reset comes from
/// the user. The queue stays locked from the step to its last reply, so that
/// the replies to two steps go out in the order of the steps. It is locked
/// before the engine, here and everywhere.
pub(crate) fn run_on_engine(
    shared: &Arc<SessionShared>,
    step: impl FnOnce(&mut TerminalEngine) -> VtFeedOutcome,
) -> bool {
    let session_id = shared.session_id;
    let mut queue = shared.clipboard_queue.lock();
    let outcome = step(&mut shared.engine.lock());

    // Replies go out in the order they were asked for. One that needs the
    // clipboard is made on the main thread, and those asked for after it wait
    // for it.
    let mut requests = 0;
    let mut replies = outcome.pty_writes;
    if let Some(mut read) = outcome.clipboard_read {
        let after_read = replies.split_off(read.after.min(replies.len()));
        shared.send_replies(&mut queue, replies);
        if let Some(text) = read.copied_before.take() {
            requests += usize::from(queue.copy(text));
        }
        requests += usize::from(queue.read(read));
        replies = after_read;
    }
    shared.send_replies(&mut queue, replies);
    if let Some(text) = outcome.clipboard_store {
        requests += usize::from(queue.copy(text));
    }
    // The main thread carries its own out at once, and that takes the queue.
    drop(queue);
    for _ in 0..requests {
        carry_out_clipboard_request(shared);
    }

    for notice in outcome.clipboard_notices {
        if shared.refusals.lock().tells(&notice, Instant::now()) {
            shared.emit(NativeTerminalEvent::Clipboard { session_id, notice });
        }
    }
    if let Some(connection) = outcome.asks_about_pane {
        shared.emit(NativeTerminalEvent::AsksAboutPane {
            session_id,
            connection,
        });
    }
    if let Some(cwd) = outcome.cwd {
        shared.emit(NativeTerminalEvent::Cwd { session_id, cwd });
    }
    if let Some(branch) = outcome.git_branch {
        shared.emit(NativeTerminalEvent::GitBranch { session_id, branch });
    }
    outcome.dirty
}

/// Has the main thread, which the clipboard belongs to, carry out the request
/// that has waited longest. Every request that is queued comes with one call.
fn carry_out_clipboard_request(shared: &Arc<SessionShared>) {
    let shared = Arc::clone(shared);
    on_main_async("clipboard request", move |_mtm| {
        let request = shared.clipboard_queue.lock().start();
        match request {
            Some(ClipboardRequest::Copy(text)) => {
                let bytes = text.len();
                let notice = if shared.clipboard.write(&text) {
                    ClipboardNotice::Written {
                        chars: text.chars().count(),
                        bytes,
                    }
                } else {
                    ClipboardNotice::WriteFailed { bytes }
                };
                shared.emit(NativeTerminalEvent::Clipboard {
                    session_id: shared.session_id,
                    notice,
                });
            }
            Some(ClipboardRequest::Read(read)) => {
                // Whatever becomes of the answer, the replies behind it are
                // owed as well.
                contained("clipboard answer", (), || send_answer(&shared, &read));
                let mut queue = shared.clipboard_queue.lock();
                shared.send_input(queue.finish_read().concat());
            }
            None => {}
        }
    });
}

/// Writes the answer to `read` to the PTY, if it is still owed.
fn send_answer(shared: &SessionShared, read: &ClipboardRead) {
    // The answer is typed into whatever reads the PTY by now. After a new
    // prompt that is no longer the program that asked, and a setting changed
    // in the meantime holds as well.
    let still_owed = {
        let engine = shared.engine.lock();
        engine.prompt_epoch() == read.prompt_epoch
            && engine.osc52_policy() == Osc52Policy::ReadWrite
    };
    if !still_owed {
        return;
    }
    let text = shared.clipboard.read().unwrap_or_default();
    let bytes = text.len();
    let notice = if bytes > OSC52_MAX_BYTES {
        shared.send_input(read.reply(""));
        ClipboardNotice::ReadTooLarge { bytes }
    } else {
        shared.send_input(read.reply(&text));
        ClipboardNotice::Read { bytes }
    };
    shared.emit(NativeTerminalEvent::Clipboard {
        session_id: shared.session_id,
        notice,
    });
}

fn schedule_render(shared: &Arc<SessionShared>) {
    shared.dirty.store(true, Ordering::Release);
    if shared
        .render_scheduled
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    let session_id = shared.session_id;
    let shared_clone = Arc::clone(shared);
    on_main_async("scheduled render", move |_mtm| {
        shared_clone
            .render_scheduled
            .store(false, Ordering::Release);
        let guard = main_views().lock();
        if guard.globally_hidden {
            return;
        }
        let Some(entry) = guard.map.get(&session_id) else {
            return;
        };
        if !entry.desired_visible {
            return;
        }
        let view = entry.view.clone();
        drop(guard);
        view.render_now();
    });
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::sync::OnceLock;

    /// A clipboard that holds nothing and takes nothing.
    struct NoClipboard;

    impl Clipboard for NoClipboard {
        fn read(&self) -> Option<String> {
            None
        }

        fn write(&self, _text: &str) -> bool {
            false
        }
    }

    #[test]
    fn no_other_step_is_taken_until_the_replies_to_one_are_sent() {
        let session: Arc<OnceLock<Arc<SessionShared>>> = Arc::default();
        let locked: Arc<Mutex<Vec<(&str, bool)>>> = Arc::default();
        let (seen, note) = (Arc::clone(&session), Arc::clone(&locked));
        let manager = NativeTerminalManager::with_clipboard(
            move |event| {
                if let (NativeTerminalEvent::Input { .. }, Some(shared)) = (event, seen.get()) {
                    note.lock()
                        .push(("the reply is sent", shared.clipboard_queue.is_locked()));
                }
            },
            Arc::new(NoClipboard),
        );
        let id = Uuid::from_u128(1);
        manager.create_session(id, 80, 24, NativeTerminalConfig::default());
        let shared = Arc::clone(&manager.sessions.lock()[&id]);
        assert!(session.set(Arc::clone(&shared)).is_ok());

        run_on_engine(&shared, |engine| {
            let queue = shared.clipboard_queue.is_locked();
            locked.lock().push(("the step is taken", queue));
            engine.feed(b"\x1b[5n")
        });
        assert_eq!(
            *locked.lock(),
            [("the step is taken", true), ("the reply is sent", true)]
        );
        assert!(!shared.clipboard_queue.is_locked());
    }

    #[test]
    fn the_frame_clock_rings_for_the_frame_that_is_due_first() {
        let clock = FrameClock::default();
        let start = Instant::now();
        let after = |ms| start + Duration::from_millis(ms);
        assert!(!clock.wait(after(20)), "no frame is open");
        assert!(start.elapsed() >= Duration::from_millis(20));

        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(20));
                // The second is due before the first, the third after both.
                for ms in [10_000, 60, 20_000] {
                    clock.set(after(ms));
                }
            });
            assert!(clock.wait(after(60_000)));
        });
        let rang = start.elapsed();
        assert!(rang >= Duration::from_millis(60) && rang < Duration::from_secs(5));
        // It has told, and is set anew for the frames that are still open.
        assert!(!clock.wait(Instant::now()));
        clock.set(after(0));
        assert!(clock.wait(after(60_000)));
    }

    #[test]
    fn the_timer_thread_ends_with_its_manager() {
        let manager = NativeTerminalManager::with_clipboard(|_| {}, Arc::new(NoClipboard));
        let held_by_the_thread = Arc::downgrade(&manager.frames);
        drop(manager);
        let start = Instant::now();
        while held_by_the_thread.strong_count() > 0 {
            assert!(start.elapsed() < Duration::from_secs(10), "it goes on");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_cursor_blinks_where_the_keyboard_is() {
        let manager = NativeTerminalManager::with_clipboard(|_| {}, Arc::new(NoClipboard));
        let [one, other] = [1, 2].map(Uuid::from_u128);
        for id in [one, other] {
            manager.create_session(id, 80, 24, NativeTerminalConfig::default());
        }
        assert!(!manager.has_a_cursor_that_blinks());
        let shared = Arc::clone(&manager.sessions.lock()[&other]);
        shared.focused.store(true, Ordering::Relaxed);
        assert!(manager.has_a_cursor_that_blinks());
        shared.config.lock().cursor_blink = false;
        assert!(!manager.has_a_cursor_that_blinks());
    }

    #[test]
    fn the_directory_and_the_branch_of_a_session_are_told_from_its_marks() {
        let told: Arc<Mutex<Vec<String>>> = Arc::default();
        let note = Arc::clone(&told);
        let manager = NativeTerminalManager::with_clipboard(
            move |event| note.lock().push(format!("{event:?}")),
            Arc::new(NoClipboard),
        );
        let [id, other] = [1, 2].map(Uuid::from_u128);
        manager.create_session(id, 80, 24, NativeTerminalConfig::default());

        manager.feed_output(id, b"\x1b]7;file:///etc\x07\x1b]133;G;main\x07$ ");
        assert_eq!(told.lock().as_slice(), [""; 0], "the output tells nothing");

        for session in [id, other] {
            manager.on_shell_mark(
                session,
                &ShellMark::Cwd {
                    host: "host".into(),
                    path: "/srv".into(),
                    verified: true,
                },
            );
            manager.on_shell_mark(
                session,
                &ShellMark::Branch {
                    name: Some("main".into()),
                    detached: false,
                    verified: true,
                },
            );
        }
        assert_eq!(
            *told.lock(),
            [
                format!("Cwd {{ session_id: {id}, cwd: \"/srv\" }}"),
                format!("GitBranch {{ session_id: {id}, branch: \"main\" }}"),
            ]
        );
    }

    #[test]
    fn a_setting_changed_while_a_host_connects_reaches_its_terminal() {
        let settings = |osc52: &str, font_size| NativeTerminalConfig {
            osc52: osc52.into(),
            font_size,
            ..NativeTerminalConfig::default()
        };
        let manager = NativeTerminalManager::with_clipboard(|_| {}, Arc::new(NoClipboard));
        let settings_of = |id| {
            let shared = Arc::clone(&manager.sessions.lock()[&id]);
            let policy = shared.engine.lock().osc52_policy();
            let font_size = shared.config.lock().font_size;
            (policy, font_size)
        };

        let [open, connecting] = [1, 2].map(Uuid::from_u128);
        manager.create_session(open, 80, 24, settings("readWrite", 13.0));
        assert_eq!(settings_of(open), (Osc52Policy::ReadWrite, 13.0));

        // The next terminal is asked for, and its host takes its time.
        let when_asked = settings("readWrite", 13.0);
        manager
            .update_config(settings("off", 15.0))
            .expect("settings");
        manager.create_session(connecting, 80, 24, when_asked);
        for id in [open, connecting] {
            assert_eq!(settings_of(id), (Osc52Policy::Off, 15.0), "{id}");
        }
    }
}
