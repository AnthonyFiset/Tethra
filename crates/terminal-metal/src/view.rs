//! Native AppKit `TethraMetalTerminalView : NSView` hosting a `CAMetalLayer`.
//!
//! Handles:
//! - Metal GPU rendering at native Retina `backingScaleFactor`
//! - Native macOS keyboard shortcuts, Ctrl chords, Option-as-Meta, Shift+Enter,
//!   arrows/function keys (respecting `APP_CURSOR`), and Unicode text input
//! - Native mouse selection (char / word / line, Option+drag override in TUIs)
//!   and SGR/X10 mouse reporting to coding agents
//! - Smooth trackpad scrollback & alt-screen wheel forwarding
//! - Native `NSPasteboard` copy/paste & native `NSMenu` right-click context menu

// This code runs under AppKit callbacks and inside frames, where a panic is a
// crash in someone's terminal. The lints keep panicking shortcuts out of it;
// test modules opt out.
#![deny(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::panic,
    clippy::unreachable
)]

use std::cell::{Cell, RefCell};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use alacritty_terminal::index::Side;
use alacritty_terminal::term::TermMode;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{DeclaredClass, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSCursor, NSEvent, NSEventModifierFlags, NSMenu, NSMenuItem, NSPasteboard,
    NSPasteboardTypeString, NSView, NSWindowDidBecomeKeyNotification,
    NSWindowDidResignKeyNotification,
};
use objc2_core_foundation::CGSize;
use objc2_foundation::{
    MainThreadMarker, NSNotification, NSNotificationCenter, NSObjectProtocol, NSPoint, NSRect,
    NSSize, NSString,
};
use objc2_metal::MTLPixelFormat;
use objc2_quartz_core::{CALayer, CAMetalLayer};
use parking_lot::Mutex;
use uuid::Uuid;

use crate::clipboard::{Clipboard, ClipboardQueue, Osc52Policy, RefusalLimit};
use crate::fonts::FontRequest;
use crate::macos::{
    EventSink, NativeTerminalAction, NativeTerminalConfig, NativeTerminalEvent, run_on_engine,
};
use crate::panic_guard::{FrameOutcome, RenderFaultGate, contained};
use crate::paste::{PasteOutcome, PasteReason, is_oversized, sanitize_paste};
use crate::renderer::MetalRenderer;
use crate::vt::{PastePlan, TerminalEngine};

/// Shared per-session state accessed by both the main-thread `NSView` and
/// background Tokio PTY reader tasks.
pub struct SessionShared {
    pub session_id: Uuid,
    pub engine: Mutex<TerminalEngine>,
    pub config: Mutex<NativeTerminalConfig>,
    pub clipboard: Arc<dyn Clipboard>,
    /// What programs asked of the clipboard and is not done yet.
    pub clipboard_queue: Mutex<ClipboardQueue>,
    /// Which refusals the user was told of lately.
    pub refusals: Mutex<RefusalLimit>,
    pub dirty: AtomicBool,
    pub render_scheduled: AtomicBool,
    pub focused: AtomicBool,
    /// The session was disposed of. See [`SessionShared::emit_to_pty`].
    pub ended: Mutex<bool>,
    pub sink: EventSink,
}

impl SessionShared {
    pub fn emit(&self, event: NativeTerminalEvent) {
        (self.sink)(event);
    }

    /// Emits something for the PTY, unless the session has ended.
    ///
    /// A view lives a little longer than its session, and it takes the
    /// keyboard from the view to remove it: a program that asked to hear
    /// about focus would be sent a report. The lock is kept while the sink
    /// takes the event, so none gets there after the session's last one.
    pub fn emit_to_pty(&self, event: NativeTerminalEvent) {
        let ended = self.ended.lock();
        if !*ended {
            self.emit(event);
        }
    }

    /// Ends the session: nothing is emitted for its PTY after this.
    pub fn end(&self) {
        let mut ended = self.ended.lock();
        if !std::mem::replace(&mut *ended, true) {
            self.emit(NativeTerminalEvent::Disposed {
                session_id: self.session_id,
            });
        }
    }

    pub fn send_input(&self, data: Vec<u8>) {
        if !data.is_empty() {
            self.emit_to_pty(NativeTerminalEvent::Input {
                session_id: self.session_id,
                data,
            });
        }
    }

    /// Sends replies to what a program asked the terminal for, in one
    /// message. Behind a read of the clipboard that is not answered yet they
    /// wait for its answer.
    ///
    /// `queue` is the session's own, locked by the caller: replies are only
    /// sent under that lock, so that none overtakes those of another thread.
    pub fn send_replies(&self, queue: &mut ClipboardQueue, replies: Vec<Vec<u8>>) {
        match queue.behind_last_read() {
            Some(waiting) => waiting.extend(replies),
            None => self.send_input(replies.concat()),
        }
    }

    /// Sets what programs may do with the clipboard. After a change the user
    /// is told of the next refusal, however recent the last one is.
    pub fn set_osc52_policy(&self, policy: Osc52Policy) {
        let mut engine = self.engine.lock();
        if engine.osc52_policy() != policy {
            *self.refusals.lock() = RefusalLimit::default();
        }
        engine.set_osc52_policy(policy);
    }

    /// Pastes `text` into the session: cleans it, then sends it to the PTY in
    /// one message, or holds it when the user has to agree first. `confirmed`
    /// are the reasons the user has already agreed to.
    pub fn paste(&self, text: &str, confirmed: &[PasteReason]) -> PasteOutcome {
        if is_oversized(text) {
            return PasteOutcome::TooLarge { bytes: text.len() };
        }
        let paste = sanitize_paste(text);
        let confirm_multiline = self.config.lock().confirm_multiline_paste;
        let plan = self
            .engine
            .lock()
            .plan_paste(paste, confirm_multiline, confirmed);
        match plan {
            PastePlan::Send(bytes) => {
                {
                    let mut eng = self.engine.lock();
                    eng.clear_selection();
                    eng.scroll_to_bottom();
                }
                let sent = PasteOutcome::Sent { bytes: bytes.len() };
                self.send_input(bytes);
                sent
            }
            PastePlan::Confirm {
                text,
                lines,
                removed,
                reasons,
            } => PasteOutcome::NeedsConfirm {
                text,
                lines,
                removed,
                reasons,
            },
            PastePlan::Empty => PasteOutcome::Empty,
            PastePlan::TooLarge { bytes } => PasteOutcome::TooLarge { bytes },
        }
    }
}

pub struct ViewIvars {
    pub shared: Arc<SessionShared>,
    pub renderer: RefCell<MetalRenderer>,
    pub metal_layer: Retained<CAMetalLayer>,
    pub selecting: Cell<bool>,
    pub mouse_pressed_button: Cell<Option<u8>>,
    pub last_mouse_cell: Cell<(usize, usize)>,
    pub scroll_accum: Cell<f64>,
    pub cursor_blink_on: Cell<bool>,
    pub last_activity: Cell<Instant>,
    pub last_sent_size: Cell<(usize, usize)>,
    /// The backing scale of the window this view was made for or was last in.
    pub last_scale: Cell<f32>,
    pub render_faults: RenderFaultGate,
}

// AppKit calls the methods below. A panic must not unwind into it, so every
// body that does more than return a constant runs under `contained`.
define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = ViewIvars]
    pub struct TethraMetalTerminalView;

    unsafe impl NSObjectProtocol for TethraMetalTerminalView {}

    impl TethraMetalTerminalView {
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> Bool {
            Bool::YES
        }

        #[unsafe(method(isOpaque))]
        fn is_opaque(&self) -> Bool {
            Bool::YES
        }

        #[unsafe(method(acceptsFirstResponder))]
        fn accepts_first_responder(&self) -> Bool {
            Bool::YES
        }

        #[unsafe(method(becomeFirstResponder))]
        fn become_first_responder(&self) -> Bool {
            contained("becomeFirstResponder", Bool::YES, || {
                // In a window the user is not working in, the view waits for
                // that window to get the keyboard.
                self.set_has_keyboard(self.is_in_key_window());
                Bool::YES
            })
        }

        #[unsafe(method(resignFirstResponder))]
        fn resign_first_responder(&self) -> Bool {
            contained("resignFirstResponder", Bool::YES, || {
                self.set_has_keyboard(false);
                Bool::YES
            })
        }

        #[unsafe(method(viewDidMoveToWindow))]
        fn view_did_move_to_window(&self) {
            unsafe {
                let _: () = msg_send![super(self), viewDidMoveToWindow];
            }
            contained("viewDidMoveToWindow", (), || {
                self.watch_window();
                self.set_has_keyboard(self.is_in_key_window() && self.is_focused_responder());
            });
        }

        // AppKit says nothing to the first responder when its window stops
        // or starts being the one that gets the keys; the view listens for it.

        #[unsafe(method(tethraWindowDidBecomeKey:))]
        fn window_did_become_key(&self, _about: &NSNotification) {
            contained("window became key", (), || {
                self.set_has_keyboard(self.is_focused_responder());
            });
        }

        #[unsafe(method(tethraWindowDidResignKey:))]
        fn window_did_resign_key(&self, _about: &NSNotification) {
            contained("window resigned key", (), || self.set_has_keyboard(false));
        }

        #[unsafe(method(resetCursorRects))]
        fn reset_cursor_rects(&self) {
            contained("resetCursorRects", (), || {
                let bounds = self.bounds();
                let mouse_active = self.ivars().shared.engine.lock().mouse_mode_active();
                let cursor = if mouse_active {
                    NSCursor::arrowCursor()
                } else {
                    NSCursor::IBeamCursor()
                };
                self.addCursorRect_cursor(bounds, &cursor);
            });
        }

        #[unsafe(method(viewDidChangeBackingProperties))]
        fn view_did_change_backing_properties(&self) {
            contained("viewDidChangeBackingProperties", (), || {
                self.sync_backing_scale_and_size();
                self.render_now();
            });
        }

        #[unsafe(method(setFrameSize:))]
        fn set_frame_size(&self, new_size: NSSize) {
            unsafe {
                let _: () = msg_send![super(self), setFrameSize: new_size];
            }
            contained("setFrameSize:", (), || {
                self.sync_backing_scale_and_size();
                self.render_now();
            });
        }

        #[unsafe(method(performKeyEquivalent:))]
        fn perform_key_equivalent(&self, event: &NSEvent) -> Bool {
            contained("performKeyEquivalent:", Bool::NO, || {
                // Only intercept when THIS view actually owns keyboard focus.
                if !self.is_focused_responder() {
                    return Bool::NO;
                }
                // A chord for the menu bar is seen here and nowhere else.
                self.report_activity();
                let flags = event.modifierFlags();
                let cmd = flags.contains(NSEventModifierFlags::Command);
                let ctrl = flags.contains(NSEventModifierFlags::Control);
                let alt = flags.contains(NSEventModifierFlags::Option);
                let shift = flags.contains(NSEventModifierFlags::Shift);

                // Ctrl+key must NEVER be hijacked as a menu key equivalent (except Ctrl+Tab
                // which switches tabs in Tethra's Go menu).
                if ctrl && !cmd {
                    if event.keyCode() == 48 {
                        return Bool::NO; // Ctrl+Tab / Ctrl+Shift+Tab → Go menu
                    }
                    self.handle_key_down(event);
                    return Bool::YES;
                }

                if !cmd || ctrl || alt {
                    return Bool::NO;
                }

                let chars = event
                    .charactersIgnoringModifiers()
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let lower = chars.to_lowercase();
                let key_code = event.keyCode();

                // macOS native terminal editing & zoom chords.
                if !shift && key_code == 51 {
                    // ⌘Backspace → kill line (Ctrl+U)
                    self.send_user_input(vec![0x15]);
                    return Bool::YES;
                }
                if !shift && key_code == 123 {
                    // ⌘← → start of line (Ctrl+A)
                    self.send_user_input(vec![0x01]);
                    return Bool::YES;
                }
                if !shift && key_code == 124 {
                    // ⌘→ → end of line (Ctrl+E)
                    self.send_user_input(vec![0x05]);
                    return Bool::YES;
                }
                if chars == "=" || chars == "+" {
                    self.ivars().shared.emit(NativeTerminalEvent::Action {
                        session_id: self.ivars().shared.session_id,
                        action: NativeTerminalAction::ZoomDelta { delta: 1 },
                    });
                    return Bool::YES;
                }
                if chars == "-" && !shift {
                    self.ivars().shared.emit(NativeTerminalEvent::Action {
                        session_id: self.ivars().shared.session_id,
                        action: NativeTerminalAction::ZoomDelta { delta: -1 },
                    });
                    return Bool::YES;
                }
                // The menu has Cmd+D for these two. With Shift, a US keyboard
                // reports the other character of the key.
                if chars == "\\" || chars == "|" {
                    let action = if shift {
                        NativeTerminalAction::SplitDown
                    } else {
                        NativeTerminalAction::SplitRight
                    };
                    self.ivars().shared.emit(NativeTerminalEvent::Action {
                        session_id: self.ivars().shared.session_id,
                        action,
                    });
                    return Bool::YES;
                }
                if lower == "0" && !shift {
                    self.ivars().shared.emit(NativeTerminalEvent::Action {
                        session_id: self.ivars().shared.session_id,
                        action: NativeTerminalAction::ZoomReset,
                    });
                    return Bool::YES;
                }
                if lower == "a" && !shift {
                    self.ivars().shared.engine.lock().select_all();
                    self.render_now();
                    return Bool::YES;
                }
                // ⌘1..9 tab switching (App.tsx handles these via window keydown when
                // WKWebView is focused; emit action when Metal view is focused).
                if !shift
                    && lower.len() == 1
                    && let Some(d) = lower.chars().next()
                    && ('1'..='9').contains(&d)
                {
                    let index = (d as u8 - b'1') as usize;
                    self.ivars().shared.emit(NativeTerminalEvent::Action {
                        session_id: self.ivars().shared.session_id,
                        action: NativeTerminalAction::SwitchTab { index },
                    });
                    return Bool::YES;
                }

                // ⌘V: a paste that is sent from here has its place before a key
                // typed right behind it. One the user has to be asked or told
                // about goes on to the menu bar, which has the app see to it.
                //
                // The key is the one that types a "v" while Command is held.
                // Many layouts turn to Latin letters then: alone the same key
                // types another letter on a Cyrillic, Greek or Arabic one, and
                // on "Dvorak – QWERTY ⌘" the one that types a "v" is elsewhere.
                let with_command = event.characters().map(|s| s.to_string());
                if with_command.is_some_and(|s| s.eq_ignore_ascii_case("v")) && !shift {
                    let pasted = self.paste_clipboard();
                    return Bool::new(matches!(pasted, PasteOutcome::Sent { .. }));
                }

                // Let all other ⌘ chords (⌘C, ⌘K, ⌘T, ⌘W, ⌘F, ⌘B, ⌘I, ⌘\, ⇧⌘K,
                // ⌘,, ⌘Esc, ⌘Q, ⌘N, …) flow straight to Tethra's native macOS menu bar!
                Bool::NO
            })
        }

        #[unsafe(method(keyDown:))]
        fn key_down(&self, event: &NSEvent) {
            contained("keyDown:", (), || {
                self.report_activity();
                self.handle_key_down(event);
            });
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            contained("mouseDown:", (), || {
                self.report_activity();
                if let Some(window) = self.window() {
                    window.makeFirstResponder(Some(self));
                }
                let (col, row, right_half) = self.event_to_cell(event);
                let flags = event.modifierFlags();
                let option_held = flags.contains(NSEventModifierFlags::Option);
                let mode = self.ivars().shared.engine.lock().mode();

                if !option_held && mode.intersects(TermMode::MOUSE_MODE) {
                    self.ivars().mouse_pressed_button.set(Some(0));
                    self.ivars().last_mouse_cell.set((col, row));
                    if let Some(seq) = encode_mouse(mode, 0, col, row, true, flags) {
                        self.ivars().shared.send_input(seq);
                    }
                    return;
                }

                let click_count = event.clickCount().max(1) as usize;
                let side = if right_half { Side::Right } else { Side::Left };
                self.ivars().selecting.set(true);
                {
                    let mut eng = self.ivars().shared.engine.lock();
                    if click_count == 1 {
                        eng.clear_selection();
                    }
                    eng.start_selection(col, row, click_count, side);
                }
                self.render_now();
            });
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            contained("mouseDragged:", (), || {
                let (col, row, right_half) = self.event_to_cell(event);
                let flags = event.modifierFlags();
                if let Some(btn) = self.ivars().mouse_pressed_button.get() {
                    let mode = self.ivars().shared.engine.lock().mode();
                    if mode.intersects(TermMode::MOUSE_DRAG | TermMode::MOUSE_MOTION)
                        && self.ivars().last_mouse_cell.get() != (col, row)
                    {
                        self.ivars().last_mouse_cell.set((col, row));
                        if let Some(seq) = encode_mouse(mode, btn + 32, col, row, true, flags) {
                            self.ivars().shared.send_input(seq);
                        }
                    }
                    return;
                }
                if self.ivars().selecting.get() {
                    let side = if right_half { Side::Right } else { Side::Left };
                    self.ivars()
                        .shared
                        .engine
                        .lock()
                        .update_selection(col, row, side);
                    self.render_now();
                }
            });
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            contained("mouseUp:", (), || {
                let (col, row, _) = self.event_to_cell(event);
                let flags = event.modifierFlags();
                if let Some(btn) = self.ivars().mouse_pressed_button.take() {
                    let mode = self.ivars().shared.engine.lock().mode();
                    if mode.intersects(TermMode::MOUSE_MODE)
                        && let Some(seq) = encode_mouse(mode, btn, col, row, false, flags)
                    {
                        self.ivars().shared.send_input(seq);
                    }
                    return;
                }
                if self.ivars().selecting.replace(false) {
                    let copy_on_select = self.ivars().shared.config.lock().copy_on_select;
                    if copy_on_select
                        && let Some(text) = self.ivars().shared.engine.lock().selected_text()
                    {
                        self.ivars().shared.clipboard.write(&text);
                    }
                }
            });
        }

        #[unsafe(method(rightMouseDown:))]
        fn right_mouse_down(&self, event: &NSEvent) {
            contained("rightMouseDown:", (), || {
                self.report_activity();
                if let Some(window) = self.window() {
                    window.makeFirstResponder(Some(self));
                }
                let flags = event.modifierFlags();
                let option_held = flags.contains(NSEventModifierFlags::Option);
                let mode = self.ivars().shared.engine.lock().mode();
                if !option_held && mode.intersects(TermMode::MOUSE_MODE) {
                    let (col, row, _) = self.event_to_cell(event);
                    if let Some(seq) = encode_mouse(mode, 2, col, row, true, flags) {
                        self.ivars().shared.send_input(seq);
                    }
                    if let Some(seq) = encode_mouse(mode, 2, col, row, false, flags) {
                        self.ivars().shared.send_input(seq);
                    }
                    return;
                }
                self.show_context_menu(event);
            });
        }

        #[unsafe(method(scrollWheel:))]
        fn scroll_wheel(&self, event: &NSEvent) {
            contained("scrollWheel:", (), || {
                self.report_activity();
                let delta_y = event.scrollingDeltaY();
                if delta_y.abs() < 0.001 {
                    return;
                }
                let precise = event.hasPreciseScrollingDeltas();
                let line_step = if precise {
                    let cell_h = self.ivars().renderer.borrow().metrics().height_pt as f64;
                    let accum = self.ivars().scroll_accum.get() + delta_y;
                    let lines = (accum / cell_h.max(10.0)).trunc() as i32;
                    self.ivars()
                        .scroll_accum
                        .set(accum - (lines as f64) * cell_h.max(10.0));
                    lines
                } else {
                    (delta_y.signum() * delta_y.abs().ceil().max(1.0) * 3.0) as i32
                };

                if line_step == 0 {
                    return;
                }

                let flags = event.modifierFlags();
                let option_held = flags.contains(NSEventModifierFlags::Option);
                let (mode, alt_screen) = {
                    let eng = self.ivars().shared.engine.lock();
                    (eng.mode(), eng.in_alt_screen())
                };

                if !option_held && mode.intersects(TermMode::MOUSE_MODE) {
                    let (col, row, _) = self.event_to_cell(event);
                    // Mouse wheel button: 64 = scroll up, 65 = scroll down.
                    let btn = if line_step > 0 { 64 } else { 65 };
                    let count = line_step.unsigned_abs().min(8);
                    let mut payload = Vec::new();
                    for _ in 0..count {
                        if let Some(seq) = encode_mouse(mode, btn, col, row, true, flags) {
                            payload.extend_from_slice(&seq);
                        }
                    }
                    self.ivars().shared.send_input(payload);
                    return;
                }

                if alt_screen && mode.contains(TermMode::ALT_SCREEN) {
                    // Alternate scroll mode (less, man, vim, claude fullscreen): send arrow keys.
                    let app_cursor = mode.contains(TermMode::APP_CURSOR);
                    let seq: &[u8] = match (line_step > 0, app_cursor) {
                        (true, true) => b"\x1bOA",
                        (true, false) => b"\x1b[A",
                        (false, true) => b"\x1bOB",
                        (false, false) => b"\x1b[B",
                    };
                    let count = line_step.unsigned_abs().min(6);
                    let mut payload = Vec::with_capacity(seq.len() * count as usize);
                    for _ in 0..count {
                        payload.extend_from_slice(seq);
                    }
                    self.ivars().shared.send_input(payload);
                    return;
                }

                self.ivars().shared.engine.lock().scroll_display(line_step);
                self.render_now();
            });
        }

        // ── Native NSMenu action targets ───────────────────────────────────

        #[unsafe(method(tethraMenuCopy:))]
        fn menu_copy(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuCopy:", (), || {
                if let Some(text) = self.ivars().shared.engine.lock().selected_text() {
                    self.ivars().shared.clipboard.write(&text);
                }
            });
        }

        #[unsafe(method(tethraMenuPaste:))]
        fn menu_paste(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuPaste:", (), || {
                self.report_activity();
                match self.paste_clipboard() {
                    // The user has to agree first, or to hear that it is too
                    // large. The app's window is where that happens: the paste
                    // is handed over to it.
                    PasteOutcome::NeedsConfirm { .. } | PasteOutcome::TooLarge { .. } => {
                        let shared = &self.ivars().shared;
                        shared.emit(NativeTerminalEvent::Action {
                            session_id: shared.session_id,
                            action: NativeTerminalAction::Paste,
                        });
                    }
                    PasteOutcome::Sent { .. } | PasteOutcome::Empty | PasteOutcome::NoSession => {}
                }
            });
        }

        #[unsafe(method(tethraMenuAssist:))]
        fn menu_assist(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuAssist:", (), || {
                let selection = self.ivars().shared.engine.lock().selected_text();
                self.ivars().shared.emit(NativeTerminalEvent::Action {
                    session_id: self.ivars().shared.session_id,
                    action: NativeTerminalAction::Assist { selection },
                });
            });
        }

        #[unsafe(method(tethraMenuClear:))]
        fn menu_clear(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuClear:", (), || {
                run_on_engine(&self.ivars().shared, TerminalEngine::clear_scrollback);
                self.render_now();
            });
        }

        #[unsafe(method(tethraMenuFind:))]
        fn menu_find(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuFind:", (), || {
                self.ivars().shared.emit(NativeTerminalEvent::Action {
                    session_id: self.ivars().shared.session_id,
                    action: NativeTerminalAction::Find,
                });
            });
        }

        #[unsafe(method(tethraMenuSplitRight:))]
        fn menu_split_right(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuSplitRight:", (), || {
                self.ivars().shared.emit(NativeTerminalEvent::Action {
                    session_id: self.ivars().shared.session_id,
                    action: NativeTerminalAction::SplitRight,
                });
            });
        }

        #[unsafe(method(tethraMenuSplitDown:))]
        fn menu_split_down(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuSplitDown:", (), || {
                self.ivars().shared.emit(NativeTerminalEvent::Action {
                    session_id: self.ivars().shared.session_id,
                    action: NativeTerminalAction::SplitDown,
                });
            });
        }

        #[unsafe(method(tethraMenuCloseTab:))]
        fn menu_close_tab(&self, _sender: Option<&AnyObject>) {
            contained("tethraMenuCloseTab:", (), || {
                self.ivars().shared.emit(NativeTerminalEvent::Action {
                    session_id: self.ivars().shared.session_id,
                    action: NativeTerminalAction::CloseTab,
                });
            });
        }
    }
);

impl TethraMetalTerminalView {
    pub fn new(
        mtm: MainThreadMarker,
        frame: NSRect,
        shared: Arc<SessionShared>,
        scale: f32,
    ) -> Result<Retained<Self>, String> {
        let cfg = shared.config.lock().clone();
        let renderer = MetalRenderer::new(&font_of(&cfg), scale)?;

        let metal_layer = CAMetalLayer::new();
        metal_layer.setDevice(Some(renderer.device()));
        metal_layer.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
        metal_layer.setFramebufferOnly(true);
        metal_layer.setContentsScale(scale as f64);
        metal_layer.setPresentsWithTransaction(false);
        let drawable_w = (frame.size.width * scale as f64).round().max(1.0);
        let drawable_h = (frame.size.height * scale as f64).round().max(1.0);
        metal_layer.setDrawableSize(CGSize::new(drawable_w, drawable_h));

        // A frame that is not a pane size leaves the grid the session has.
        if let Some((cols, rows)) =
            renderer.grid_size_for_points(frame.size.width, frame.size.height)
        {
            shared.engine.lock().resize(cols, rows);
        }

        let this = mtm.alloc::<Self>().set_ivars(ViewIvars {
            shared,
            renderer: RefCell::new(renderer),
            metal_layer: metal_layer.clone(),
            selecting: Cell::new(false),
            mouse_pressed_button: Cell::new(None),
            last_mouse_cell: Cell::new((0, 0)),
            scroll_accum: Cell::new(0.0),
            cursor_blink_on: Cell::new(true),
            last_activity: Cell::new(Instant::now()),
            last_sent_size: Cell::new((0, 0)),
            last_scale: Cell::new(scale.max(1.0)),
            render_faults: RenderFaultGate::new(),
        });
        let view: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: frame] };
        view.setWantsLayer(true);
        let base_layer: &CALayer = &metal_layer;
        view.setLayer(Some(base_layer));
        view.sync_backing_scale_and_size();
        Ok(view)
    }

    /// Records whether this view has the keyboard: it does while it is the
    /// first responder of the key window. The app hears of a change once, and
    /// so does the program in the terminal if it asked to (DEC 1004).
    fn set_has_keyboard(&self, has: bool) {
        let ivars = self.ivars();
        let shared = &ivars.shared;
        if shared.focused.swap(has, Ordering::Relaxed) == has {
            return;
        }
        let session_id = shared.session_id;
        let report: &[u8] = if has {
            ivars.cursor_blink_on.set(true);
            ivars.last_activity.set(Instant::now());
            shared.emit(NativeTerminalEvent::Focused { session_id });
            b"\x1b[I"
        } else {
            shared.emit(NativeTerminalEvent::Blurred { session_id });
            b"\x1b[O"
        };
        let wanted = shared.engine.lock().mode().contains(TermMode::FOCUS_IN_OUT);
        if wanted {
            shared.send_input(report.to_vec());
        }
        self.render_now();
    }

    /// Listens to the window the view is in now, and to no other.
    fn watch_window(&self) {
        let center = NSNotificationCenter::defaultCenter();
        unsafe {
            for (name, action) in [
                (
                    NSWindowDidBecomeKeyNotification,
                    sel!(tethraWindowDidBecomeKey:),
                ),
                (
                    NSWindowDidResignKeyNotification,
                    sel!(tethraWindowDidResignKey:),
                ),
            ] {
                center.removeObserver_name_object(self, Some(name), None);
                if let Some(window) = self.window() {
                    center.addObserver_selector_name_object(
                        self,
                        action,
                        Some(name),
                        Some(&window),
                    );
                }
            }
        }
    }

    fn is_in_key_window(&self) -> bool {
        self.window().is_some_and(|window| window.isKeyWindow())
    }

    pub fn is_focused_responder(&self) -> bool {
        let Some(window) = self.window() else {
            return false;
        };
        let Some(fr) = window.firstResponder() else {
            return false;
        };
        let self_ptr: *const Self = self;
        let fr_ptr: *const _ = Retained::as_ptr(&fr);
        std::ptr::eq(self_ptr.cast::<()>(), fr_ptr.cast::<()>())
    }

    pub fn apply_config(&self, cfg: &NativeTerminalConfig) {
        let scale = self.backing_scale();
        let font = font_of(cfg);
        let font_changed = self.ivars().renderer.borrow_mut().update_font(&font, scale);
        {
            let mut eng = self.ivars().shared.engine.lock();
            eng.set_cursor_style(crate::vt::CursorStylePref::from_str_pref(&cfg.cursor_style));
        }
        if font_changed {
            // A view that stopped drawing gets another try with the new font.
            // The sync cannot tell: by then the font is already in place.
            self.ivars().render_faults.rearm();
            self.sync_backing_scale_and_size();
        }
        self.render_now();
    }

    /// The backing scale of the window this view is in.
    ///
    /// A view that is in no window has none of its own: it is being created,
    /// or moved from one window to another. It keeps the scale it was made
    /// for or last had. Assuming one instead would rebuild the font for a
    /// scale no display asked for and tell the PTY a grid the pane never had.
    pub fn backing_scale(&self) -> f32 {
        let last = &self.ivars().last_scale;
        if let Some(window) = self.window() {
            last.set((window.backingScaleFactor() as f32).max(1.0));
        }
        last.get()
    }

    /// True when a frame of this size, in points, can hold a grid.
    pub fn holds_a_grid(&self, width_pt: f64, height_pt: f64) -> bool {
        self.ivars()
            .renderer
            .borrow()
            .grid_size_for_points(width_pt, height_pt)
            .is_some()
    }

    /// Brings the font, the drawable and the grid in line with the view's
    /// bounds and returns the grid as `(cols, rows)`.
    ///
    /// Bounds that cannot hold a grid are not a pane size: the pane is being
    /// removed, hidden or laid out. Resizing to them would reflow the
    /// scrollback into a couple of columns and throw most of it away, so the
    /// grid and the size the PTY was last told stay as they are and the kept
    /// grid is returned. A view that is still visible draws that grid clipped
    /// to its bounds.
    pub fn sync_backing_scale_and_size(&self) -> (u32, u32) {
        let scale = self.backing_scale();
        let bounds = self.bounds();
        let ivars = self.ivars();

        let cfg = ivars.shared.config.lock().clone();
        let font_changed = ivars
            .renderer
            .borrow_mut()
            .update_font(&font_of(&cfg), scale);

        if font_changed {
            // A view that stopped drawing gets another try with the new font.
            ivars.render_faults.rearm();
        }

        let fitted = ivars
            .renderer
            .borrow()
            .grid_size_for_points(bounds.size.width, bounds.size.height);
        let Some((cols, rows)) = fitted else {
            let engine = ivars.shared.engine.lock();
            return (engine.cols() as u32, engine.rows() as u32);
        };

        ivars.metal_layer.setContentsScale(scale as f64);
        let cur_size = ivars.metal_layer.drawableSize();
        let dw = (bounds.size.width * scale as f64).round().max(1.0);
        let dh = (bounds.size.height * scale as f64).round().max(1.0);
        if (cur_size.width - dw).abs() > 0.5 || (cur_size.height - dh).abs() > 0.5 {
            ivars.metal_layer.setDrawableSize(CGSize::new(dw, dh));
            // A view that stopped drawing gets another try on new geometry.
            ivars.render_faults.rearm();
        }

        ivars.shared.engine.lock().resize(cols, rows);
        if ivars.last_sent_size.get() != (cols, rows) {
            ivars.shared.emit_to_pty(NativeTerminalEvent::Resize {
                session_id: ivars.shared.session_id,
                cols: cols as u32,
                rows: rows as u32,
            });
            // Recorded only once the sink has taken it. A sink that fails
            // unwinds past this line, so the next sync reports the size
            // again instead of leaving the PTY at the old one.
            ivars.last_sent_size.set((cols, rows));
        }
        (cols as u32, rows as u32)
    }

    pub fn tick_blink(&self) {
        let ivars = self.ivars();
        if self.isHidden() {
            return;
        }
        let blinks = ivars.shared.focused.load(Ordering::Relaxed)
            && ivars.shared.config.lock().cursor_blink
            && ivars.last_activity.get().elapsed() >= Duration::from_millis(530);
        if blinks {
            ivars.cursor_blink_on.set(!ivars.cursor_blink_on.get());
            self.render_now();
        }
    }

    /// Draws one frame. This never panics: a renderer fault costs that frame,
    /// and after several failed frames in a row the view stops drawing and
    /// says so once through `RenderFault`.
    pub fn render_now(&self) {
        if self.isHidden() {
            return;
        }
        let bounds = self.bounds();
        if bounds.size.width < 2.0 || bounds.size.height < 2.0 {
            return;
        }
        let ivars = self.ivars();
        let outcome = ivars
            .render_faults
            .run("render", || self.draw_frame(bounds));
        if outcome == FrameOutcome::Tripped {
            contained("render fault report", (), || {
                ivars.shared.emit(NativeTerminalEvent::RenderFault {
                    session_id: ivars.shared.session_id,
                });
            });
        }
    }

    /// Makes this view's next `frames` frames fail; see
    /// [`RenderFaultGate::fail_next`].
    #[cfg(debug_assertions)]
    pub fn fail_next_frames(&self, frames: u32) {
        self.ivars().render_faults.fail_next(frames);
    }

    fn draw_frame(&self, bounds: NSRect) {
        let ivars = self.ivars();
        ivars.shared.dirty.store(false, Ordering::Relaxed);
        let scale = self.backing_scale();
        let dw = (bounds.size.width * scale as f64).round().max(1.0) as u32;
        let dh = (bounds.size.height * scale as f64).round().max(1.0) as u32;
        ivars.metal_layer.setContentsScale(scale as f64);
        let cur_size = ivars.metal_layer.drawableSize();
        if (cur_size.width - dw as f64).abs() > 0.5 || (cur_size.height - dh as f64).abs() > 0.5 {
            ivars
                .metal_layer
                .setDrawableSize(CGSize::new(dw as f64, dh as f64));
        }

        let focused = ivars.shared.focused.load(Ordering::Relaxed);
        let blink_on = if ivars.shared.config.lock().cursor_blink {
            ivars.cursor_blink_on.get()
        } else {
            true
        };
        let snapshot = ivars.shared.engine.lock().snapshot(focused, blink_on);
        ivars
            .renderer
            .borrow_mut()
            .render(&ivars.metal_layer, &snapshot, dw, dh);
    }

    /// Tells the app that somebody is using this terminal, which keeps the
    /// vault from locking under them.
    ///
    /// For the handlers of a person's own keys, clicks, scrolls and pastes
    /// only, as the first thing they do. Nothing that is on the way to the
    /// PTY may call this: the replies to programs go there too, and a program
    /// that asks something every few seconds would keep the vault open with
    /// nobody there.
    fn report_activity(&self) {
        self.ivars().shared.emit(NativeTerminalEvent::UserActivity);
    }

    fn send_user_input(&self, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        let ivars = self.ivars();
        ivars.last_activity.set(Instant::now());
        ivars.cursor_blink_on.set(true);
        {
            let mut eng = ivars.shared.engine.lock();
            eng.clear_selection();
            eng.scroll_to_bottom();
        }
        ivars.shared.send_input(bytes);
        self.render_now();
    }

    /// Pastes the clipboard, unless the user has to be asked or told about it
    /// first: then nothing is written, and the outcome says why.
    fn paste_clipboard(&self) -> PasteOutcome {
        let ivars = self.ivars();
        let Some(text) = ivars.shared.clipboard.read() else {
            return PasteOutcome::Empty;
        };
        let outcome = ivars.shared.paste(&text, &[]);
        if matches!(outcome, PasteOutcome::Sent { .. }) {
            ivars.last_activity.set(Instant::now());
            ivars.cursor_blink_on.set(true);
            self.render_now();
        }
        outcome
    }

    fn event_to_cell(&self, event: &NSEvent) -> (usize, usize, bool) {
        let win_pt: NSPoint = event.locationInWindow();
        let local: NSPoint = self.convertPoint_fromView(win_pt, None);
        let (cols, rows) = {
            let eng = self.ivars().shared.engine.lock();
            (eng.cols(), eng.rows())
        };
        self.ivars()
            .renderer
            .borrow()
            .point_to_cell(local.x, local.y, cols, rows)
    }

    fn handle_key_down(&self, event: &NSEvent) {
        let flags = event.modifierFlags();
        let cmd = flags.contains(NSEventModifierFlags::Command);
        let ctrl = flags.contains(NSEventModifierFlags::Control);
        let alt = flags.contains(NSEventModifierFlags::Option);
        let shift = flags.contains(NSEventModifierFlags::Shift);
        let key_code = event.keyCode();

        // Command chords not handled by performKeyEquivalent shouldn't leak stray bytes.
        if cmd && !ctrl {
            return;
        }

        // Shift+PageUp / Shift+PageDown → scroll local scrollback cleanly.
        if shift && !ctrl && !alt && (key_code == 116 || key_code == 121) {
            let rows = self.ivars().shared.engine.lock().rows() as i32;
            let delta = if key_code == 116 {
                (rows - 2).max(1)
            } else {
                -(rows - 2).max(1)
            };
            self.ivars().shared.engine.lock().scroll_display(delta);
            self.render_now();
            return;
        }

        let app_cursor = self.ivars().shared.engine.lock().app_cursor_active();
        if let Some(seq) = encode_key_event(event, key_code, ctrl, alt, shift, app_cursor) {
            self.send_user_input(seq);
        }
    }

    fn show_context_menu(&self, event: &NSEvent) {
        let mtm = MainThreadMarker::from(self);
        let menu = NSMenu::new(mtm);
        menu.setAutoenablesItems(false);

        let has_sel = self.ivars().shared.engine.lock().selected_text().is_some();

        let add_item = |title: &str, action: objc2::runtime::Sel, key: &str, enabled: bool| {
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    mtm.alloc::<NSMenuItem>(),
                    &NSString::from_str(title),
                    Some(action),
                    &NSString::from_str(key),
                )
            };
            unsafe { item.setTarget(Some(self)) };
            item.setEnabled(enabled);
            menu.addItem(&item);
        };

        add_item("Copy", sel!(tethraMenuCopy:), "c", has_sel);
        add_item("Paste", sel!(tethraMenuPaste:), "v", true);
        add_item(
            if has_sel {
                "Send selection to Assist"
            } else {
                "Assist"
            },
            sel!(tethraMenuAssist:),
            "",
            true,
        );
        menu.addItem(&NSMenuItem::separatorItem(mtm));
        add_item("Clear", sel!(tethraMenuClear:), "", true);
        add_item("Find…", sel!(tethraMenuFind:), "f", true);
        add_item("Split Right", sel!(tethraMenuSplitRight:), "", true);
        add_item("Split Down", sel!(tethraMenuSplitDown:), "", true);
        menu.addItem(&NSMenuItem::separatorItem(mtm));
        add_item("Close Tab", sel!(tethraMenuCloseTab:), "w", true);

        NSMenu::popUpContextMenu_withEvent_forView(&menu, event, self);
    }
}

/// The clipboard of the Mac: `NSPasteboard.generalPasteboard`.
pub struct SystemClipboard;

impl Clipboard for SystemClipboard {
    fn read(&self) -> Option<String> {
        let pb = NSPasteboard::generalPasteboard();
        let ns_type = unsafe { NSPasteboardTypeString };
        pb.stringForType(ns_type).map(|s| s.to_string())
    }

    fn write(&self, text: &str) -> bool {
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        let ns_type = unsafe { NSPasteboardTypeString };
        pb.setString_forType(&NSString::from_str(text), ns_type)
    }
}

/// What the settings ask the text to be drawn in.
fn font_of(config: &NativeTerminalConfig) -> FontRequest {
    FontRequest {
        family: config.font_family.clone(),
        fallback: config.font_fallback.clone(),
        size_pt: config.font_size,
        line_height: config.line_height,
        weight: config.font_weight,
        bold_weight: config.font_weight_bold,
    }
}

/// Encode macOS AppKit `NSEvent` into VT100/xterm terminal input bytes.
fn encode_key_event(
    event: &NSEvent,
    key_code: u16,
    ctrl: bool,
    alt: bool,
    shift: bool,
    app_cursor: bool,
) -> Option<Vec<u8>> {
    // Shift+Enter → ESC+CR (standard multi-line newline in Claude Code, Codex, OpenCode).
    if (key_code == 36 || key_code == 76) && shift && !ctrl && !alt {
        return Some(b"\x1b\r".to_vec());
    }
    if key_code == 36 || key_code == 76 {
        return Some(if alt { b"\x1b\r".to_vec() } else { vec![b'\r'] });
    }
    // Backspace (Delete key on MacBook keyboard)
    if key_code == 51 {
        if ctrl {
            return Some(vec![0x08]);
        }
        if alt {
            return Some(b"\x1b\x7f".to_vec());
        }
        return Some(vec![0x7f]);
    }
    // Tab / Shift+Tab
    if key_code == 48 {
        if shift {
            return Some(b"\x1b[Z".to_vec());
        }
        return Some(vec![b'\t']);
    }
    // Escape
    if key_code == 53 {
        return Some(vec![0x1b]);
    }

    // xterm CSI modifier parameter: 1 + (shift?1:0) + (alt?2:0) + (ctrl?4:0).
    let mod_param = 1u8 + u8::from(shift) + u8::from(alt) * 2 + u8::from(ctrl) * 4;

    // Arrow keys (with Option+Left/Right readline word motion).
    let arrow = match key_code {
        126 => Some(('A', None)),
        125 => Some(('B', None)),
        124 => Some(('C', Some(b"\x1bf".as_slice()))),
        123 => Some(('D', Some(b"\x1bb".as_slice()))),
        _ => None,
    };
    if let Some((final_ch, opt_word)) = arrow {
        if alt
            && !ctrl
            && !shift
            && let Some(word_seq) = opt_word
        {
            return Some(word_seq.to_vec());
        }
        if mod_param > 1 {
            return Some(format!("\x1b[1;{mod_param}{final_ch}").into_bytes());
        }
        let prefix = if app_cursor { "\x1bO" } else { "\x1b[" };
        return Some(format!("{prefix}{final_ch}").into_bytes());
    }

    // Navigation & editing keys.
    match key_code {
        117 => {
            // Forward Delete
            return Some(if mod_param > 1 {
                format!("\x1b[3;{mod_param}~").into_bytes()
            } else {
                b"\x1b[3~".to_vec()
            });
        }
        115 => {
            // Home
            return Some(if mod_param > 1 {
                format!("\x1b[1;{mod_param}H").into_bytes()
            } else if app_cursor {
                b"\x1bOH".to_vec()
            } else {
                b"\x1b[H".to_vec()
            });
        }
        119 => {
            // End
            return Some(if mod_param > 1 {
                format!("\x1b[1;{mod_param}F").into_bytes()
            } else if app_cursor {
                b"\x1bOF".to_vec()
            } else {
                b"\x1b[F".to_vec()
            });
        }
        116 => {
            // PageUp
            return Some(if mod_param > 1 {
                format!("\x1b[5;{mod_param}~").into_bytes()
            } else {
                b"\x1b[5~".to_vec()
            });
        }
        121 => {
            // PageDown
            return Some(if mod_param > 1 {
                format!("\x1b[6;{mod_param}~").into_bytes()
            } else {
                b"\x1b[6~".to_vec()
            });
        }
        _ => {}
    }

    // Function keys F1..F12.
    let fkey: Option<&str> = match key_code {
        122 => Some("OP"),   // F1
        120 => Some("OQ"),   // F2
        99 => Some("OR"),    // F3
        118 => Some("OS"),   // F4
        96 => Some("[15~"),  // F5
        97 => Some("[17~"),  // F6
        98 => Some("[18~"),  // F7
        100 => Some("[19~"), // F8
        101 => Some("[20~"), // F9
        109 => Some("[21~"), // F10
        103 => Some("[23~"), // F11
        111 => Some("[24~"), // F12
        _ => None,
    };
    if let Some(seq) = fkey {
        return Some(format!("\x1b{seq}").into_bytes());
    }

    // Control chords (Ctrl+A..Z, Ctrl+Space, Ctrl+[, \, ], ^, _).
    if ctrl {
        let base = event
            .charactersIgnoringModifiers()
            .map(|s| s.to_string())
            .unwrap_or_default();
        if let Some(c) = base.chars().next() {
            let byte = match c.to_ascii_lowercase() {
                'a'..='z' => Some((c.to_ascii_lowercase() as u8) - b'a' + 1),
                ' ' | '@' | '2' => Some(0x00),
                '[' | '3' => Some(0x1b),
                '\\' | '4' => Some(0x1c),
                ']' | '5' => Some(0x1d),
                '^' | '6' => Some(0x1e),
                '_' | '-' | '/' | '7' => Some(0x1f),
                '?' | '8' => Some(0x7f),
                _ => None,
            };
            if let Some(b) = byte {
                return Some(if alt { vec![0x1b, b] } else { vec![b] });
            }
        }
    }

    // Option-as-Meta (matches `macOptionIsMeta: true` from Phase 1).
    if alt {
        let base = event
            .charactersIgnoringModifiers()
            .map(|s| s.to_string())
            .unwrap_or_default();
        if !base.is_empty() {
            let mut out = Vec::with_capacity(base.len() + 1);
            out.push(0x1b);
            out.extend_from_slice(base.as_bytes());
            return Some(out);
        }
    }

    // Ordinary text input.
    let chars = event.characters().map(|s| s.to_string())?;
    if chars.is_empty() {
        return None;
    }
    // Filter out private-use Unicode function-key codepoints (0xF700..=0xF8FF).
    if chars
        .chars()
        .all(|c| (0xF700..=0xF8FF).contains(&(c as u32)))
    {
        return None;
    }
    Some(chars.into_bytes())
}

/// Encode mouse event into SGR (1006) or X10 (1000) VT sequence.
fn encode_mouse(
    mode: TermMode,
    button: u8,
    col: usize,
    row: usize,
    pressed: bool,
    flags: NSEventModifierFlags,
) -> Option<Vec<u8>> {
    let mut cb = button;
    if flags.contains(NSEventModifierFlags::Shift) {
        cb |= 4;
    }
    if flags.contains(NSEventModifierFlags::Option) {
        cb |= 8;
    }
    if flags.contains(NSEventModifierFlags::Control) {
        cb |= 16;
    }

    let x = col + 1;
    let y = row + 1;
    if mode.contains(TermMode::SGR_MOUSE) {
        let suffix = if pressed { 'M' } else { 'm' };
        return Some(format!("\x1b[<{cb};{x};{y}{suffix}").into_bytes());
    }
    if x <= 223 && y <= 223 {
        let code = if pressed { cb } else { 3 };
        return Some(vec![
            0x1b,
            b'[',
            b'M',
            code.saturating_add(32),
            (x as u8).saturating_add(32),
            (y as u8).saturating_add(32),
        ]);
    }
    None
}
