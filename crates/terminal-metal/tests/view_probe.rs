//! Drives the real `NativeTerminalManager` and its AppKit view inside windows
//! that are never put on screen.
//!
//! The process first sets its activation policy to "prohibited": it has no
//! Dock icon, takes no focus and receives no user events. The windows are
//! created deferred and never ordered in, so nothing is drawn on a display.
//! Every call goes straight to the manager, exactly as the app's commands do.
//!
//! This runs without the libtest harness because AppKit views live on the
//! main thread and need its run loop to drain the main dispatch queue.
//! Arguments that are not flags select checks by name: `cargo test -p
//! terminal-metal --test view_probe -- containment`.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    probe::run();
}

#[cfg(target_os = "macos")]
mod probe {
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use objc2::encode::{Encoding, RefEncode};
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{class, msg_send, sel};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    use ssh_client_core::terminal::ShellMark;
    use terminal_metal::{
        Clipboard, ClipboardNotice, NativePalette, NativeTerminalAction, NativeTerminalConfig,
        NativeTerminalEvent, NativeTerminalManager, PasteOutcome, PasteReason, TerminalRect,
    };
    use uuid::Uuid;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: *const std::ffi::c_void;
        fn CFRunLoopRunInMode(
            mode: *const std::ffi::c_void,
            seconds: f64,
            return_after_source_handled: u8,
        ) -> i32;
        fn CFRelease(object: *const std::ffi::c_void);
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const std::ffi::c_void;
        fn CGEventCreateScrollWheelEvent(
            source: *const std::ffi::c_void,
            unit: u32,
            wheels: u32,
            first_wheel: i32,
            ...
        ) -> *const std::ffi::c_void;
    }

    /// What a `CGEventRef` points to.
    #[repr(C)]
    struct CGEvent([u8; 0]);

    // SAFETY: this is how AppKit's `eventWithCGEvent:` declares it.
    unsafe impl RefEncode for CGEvent {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("__CGEvent", &[]));
    }

    /// The mark of a prompt whose shell says nothing about itself.
    const PROMPT_START: ShellMark = ShellMark::PromptStart { integration: None };

    /// Lets the main dispatch queue and the run loop do their pending work.
    fn pump() {
        unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, 0) };
    }

    /// True when this process can talk to the window server at all.
    fn has_window_server() -> bool {
        let session = unsafe { CGSessionCopyCurrentDictionary() };
        if session.is_null() {
            return false;
        }
        unsafe { CFRelease(session) };
        true
    }

    const NS_WINDOW_STYLE_MASK_TITLED: usize = 1;
    const NS_BACKING_STORE_BUFFERED: usize = 2;
    const NS_APPLICATION_ACTIVATION_POLICY_PROHIBITED: isize = 2;

    /// A window with a 1440 x 900 pt content area that is never ordered in.
    fn hidden_window() -> usize {
        hidden_window_of(class!(NSWindow))
    }

    fn hidden_window_of(kind: &AnyClass) -> usize {
        unsafe {
            let rect = NSRect::new(NSPoint::new(60.0, 60.0), NSSize::new(1440.0, 900.0));
            let window: *mut AnyObject = msg_send![kind, alloc];
            let window: *mut AnyObject = msg_send![
                window,
                initWithContentRect: rect,
                styleMask: NS_WINDOW_STYLE_MASK_TITLED,
                backing: NS_BACKING_STORE_BUFFERED,
                defer: true
            ];
            let _: () = msg_send![window, setReleasedWhenClosed: false];
            window as usize
        }
    }

    /// The window that says it is the key window, or 0.
    static KEY_WINDOW: AtomicUsize = AtomicUsize::new(0);

    /// Two hidden windows that can be told to say they are the key window.
    /// The system makes no window key that is not on screen, and one that is
    /// would take the keyboard from whoever is using this computer.
    fn two_windows_that_can_be_key() -> (usize, usize) {
        extern "C" fn is_key(this: &AnyObject, _cmd: Sel) -> Bool {
            let this = std::ptr::from_ref(this) as usize;
            Bool::new(KEY_WINDOW.load(Ordering::SeqCst) == this)
        }
        static KIND: OnceLock<&AnyClass> = OnceLock::new();
        let kind = KIND.get_or_init(|| {
            let mut kind = ClassBuilder::new(c"TethraProbeWindow", class!(NSWindow))
                .expect("the class is made once");
            unsafe { kind.add_method(sel!(isKeyWindow), is_key as extern "C" fn(_, _) -> _) };
            kind.register()
        });
        (hidden_window_of(kind), hidden_window_of(kind))
    }

    /// Hands the keyboard to `window`, or to another app for 0, and posts
    /// what AppKit posts about that.
    fn make_key(window: usize) {
        #[link(name = "AppKit", kind = "framework")]
        unsafe extern "C" {
            static NSWindowDidBecomeKeyNotification: *const AnyObject;
            static NSWindowDidResignKeyNotification: *const AnyObject;
        }
        let before = KEY_WINDOW.swap(window, Ordering::SeqCst);
        if before == window {
            return;
        }
        unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            for (about, name) in [
                (before, NSWindowDidResignKeyNotification),
                (window, NSWindowDidBecomeKeyNotification),
            ] {
                if about != 0 {
                    let _: () = msg_send![
                        center,
                        postNotificationName: name,
                        object: about as *mut AnyObject
                    ];
                }
            }
        }
    }

    const NS_EVENT_TYPE_KEY_DOWN: usize = 10;
    const SHIFT: usize = 1 << 17;
    const COMMAND: usize = 1 << 20;
    const NS_EVENT_TYPE_LEFT_MOUSE_DOWN: usize = 1;
    const NS_EVENT_TYPE_LEFT_MOUSE_UP: usize = 2;
    const NS_EVENT_TYPE_RIGHT_MOUSE_DOWN: usize = 3;
    const CG_SCROLL_EVENT_UNIT_LINE: u32 = 1;
    /// Key codes: the place of a key on the keyboard.
    const KEY_T: u16 = 17;
    const KEY_V: u16 = 9;
    const KEY_X: u16 = 7;
    const KEY_PERIOD: u16 = 47;

    /// Presses a key in `window` and hands it out as AppKit does: with
    /// Command held it is offered to the window's views, and goes on to the
    /// menu bar when none of them takes it. Any other key goes to the first
    /// responder. True when a view took it.
    fn press(window: usize, held: usize, key: u16, types: &str) -> bool {
        press_on_layout(window, held, key, types, types)
    }

    /// The same for a key that types `alone` when nothing is held with it.
    fn press_on_layout(window: usize, held: usize, key: u16, types: &str, alone: &str) -> bool {
        let window = window as *mut AnyObject;
        let (types, alone) = (NSString::from_str(types), NSString::from_str(alone));
        unsafe {
            let number: isize = msg_send![window, windowNumber];
            let event: *mut AnyObject = msg_send![
                class!(NSEvent),
                keyEventWithType: NS_EVENT_TYPE_KEY_DOWN,
                location: NSPoint::new(0.0, 0.0),
                modifierFlags: held,
                timestamp: 0.0f64,
                windowNumber: number,
                context: std::ptr::null_mut::<AnyObject>(),
                characters: &*types,
                charactersIgnoringModifiers: &*alone,
                isARepeat: false,
                keyCode: key
            ];
            if held & COMMAND != 0 {
                return msg_send![window, performKeyEquivalent: event];
            }
            let view: *mut AnyObject = msg_send![window, firstResponder];
            let _: () = msg_send![view, keyDown: event];
            true
        }
    }

    /// An event of the mouse in the middle of `window`.
    fn mouse_event(window: usize, kind: usize) -> *mut AnyObject {
        unsafe {
            let number: isize = msg_send![window as *mut AnyObject, windowNumber];
            msg_send![
                class!(NSEvent),
                mouseEventWithType: kind,
                location: NSPoint::new(300.0, 500.0),
                modifierFlags: 0usize,
                timestamp: 0.0f64,
                windowNumber: number,
                context: std::ptr::null_mut::<AnyObject>(),
                eventNumber: 0isize,
                clickCount: 1isize,
                pressure: 1.0f32
            ]
        }
    }

    /// Turns the mouse wheel by `lines` over `view`.
    fn scroll(view: *mut AnyObject, lines: i32) {
        unsafe {
            let turned = CGEventCreateScrollWheelEvent(
                std::ptr::null(),
                CG_SCROLL_EVENT_UNIT_LINE,
                1,
                lines,
            );
            let event: *mut AnyObject = msg_send![
                class!(NSEvent),
                eventWithCGEvent: turned.cast::<CGEvent>()
            ];
            let _: () = msg_send![view, scrollWheel: event];
            CFRelease(turned);
        }
    }

    /// One such window on each attached screen, with the backing scale it
    /// has there. `hidden_window` always gets the scale of the main display.
    fn hidden_window_per_screen() -> Vec<(usize, f64)> {
        unsafe {
            let rect = NSRect::new(NSPoint::new(60.0, 60.0), NSSize::new(1440.0, 900.0));
            let screens: *mut AnyObject = msg_send![class!(NSScreen), screens];
            let count: usize = msg_send![screens, count];
            (0..count)
                .map(|index| {
                    let screen: *mut AnyObject = msg_send![screens, objectAtIndex: index];
                    let window: *mut AnyObject = msg_send![class!(NSWindow), alloc];
                    let window: *mut AnyObject = msg_send![
                        window,
                        initWithContentRect: rect,
                        styleMask: NS_WINDOW_STYLE_MASK_TITLED,
                        backing: NS_BACKING_STORE_BUFFERED,
                        defer: true,
                        screen: screen
                    ];
                    let _: () = msg_send![window, setReleasedWhenClosed: false];
                    let scale: f64 = msg_send![window, backingScaleFactor];
                    (window as usize, scale)
                })
                .collect()
        }
    }

    fn rect(x: f64, y: f64, width: f64, height: f64) -> TerminalRect {
        TerminalRect {
            x,
            y,
            width,
            height,
        }
    }

    /// Lines of `text` that start with a marker written by `numbered_lines`.
    fn marked_lines(text: &str, tag: u8) -> usize {
        text.lines()
            .filter(|line| {
                let bytes = line.as_bytes();
                bytes.len() >= 7 && bytes[0] == tag && bytes[1..7].iter().all(u8::is_ascii_digit)
            })
            .count()
    }

    /// `count` lines of 80 characters, each starting with `tag` and its number.
    fn numbered_lines(tag: char, count: usize) -> Vec<u8> {
        let mut out = Vec::new();
        for i in 0..count {
            out.extend_from_slice(format!("{tag}{i:06} {}\r\n", "x".repeat(72)).as_bytes());
        }
        out
    }

    /// The colors of Tethra Dark as the app sends them.
    fn dark() -> NativePalette {
        let recorded: serde_json::Value =
            serde_json::from_str(include_str!("fixtures/text_colors.json")).expect("the colors");
        serde_json::from_value(recorded["themes"][0]["palette"].clone()).expect("a palette")
    }

    /// A clipboard that lives in this process: the user's clipboard is
    /// neither read nor changed by a check.
    #[derive(Default)]
    struct OwnClipboard {
        text: Mutex<Option<String>>,
        reads: AtomicUsize,
        writes: AtomicUsize,
        /// Makes reading it panic.
        read_fails: AtomicBool,
        /// Makes writing it fail, as when another app takes it over halfway.
        write_fails: AtomicBool,
    }

    impl OwnClipboard {
        fn set(&self, text: &str) {
            *self.text.lock().unwrap() = Some(text.to_string());
        }
    }

    impl Clipboard for OwnClipboard {
        fn read(&self) -> Option<String> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.read_fails.load(Ordering::SeqCst) {
                panic!("the clipboard cannot be read");
            }
            self.text.lock().unwrap().clone()
        }

        fn write(&self, text: &str) -> bool {
            self.writes.fetch_add(1, Ordering::SeqCst);
            if self.write_fails.load(Ordering::SeqCst) {
                return false;
            }
            *self.text.lock().unwrap() = Some(text.to_string());
            true
        }
    }

    /// A manager with a clipboard of its own, and what it emitted.
    struct Desk {
        manager: Arc<NativeTerminalManager>,
        clipboard: Arc<OwnClipboard>,
        /// The bytes of every Input event, in order.
        input: Arc<Mutex<Vec<Vec<u8>>>>,
        /// Every action a view asked the app for, by name.
        actions: Arc<Mutex<Vec<String>>>,
        /// What the app was told about programs using the clipboard.
        notices: Arc<Mutex<Vec<ClipboardNotice>>>,
        /// Every time a view said it gained or lost the keyboard.
        keyboard: Arc<Mutex<Vec<&'static str>>>,
        /// How often a view said that somebody used it.
        activity: Arc<AtomicUsize>,
        /// The sessions that were said to be gone.
        gone: Arc<Mutex<Vec<Uuid>>>,
    }

    impl Desk {
        fn new() -> Self {
            let clipboard = Arc::new(OwnClipboard::default());
            let input = Arc::new(Mutex::new(Vec::new()));
            let actions = Arc::new(Mutex::new(Vec::new()));
            let notices = Arc::new(Mutex::new(Vec::new()));
            let keyboard = Arc::new(Mutex::new(Vec::new()));
            let gone = Arc::new(Mutex::new(Vec::new()));
            let activity = Arc::new(AtomicUsize::new(0));
            let (sent, asked) = (Arc::clone(&input), Arc::clone(&actions));
            let (told, moved) = (Arc::clone(&notices), Arc::clone(&keyboard));
            let (ended, used) = (Arc::clone(&gone), Arc::clone(&activity));
            let manager = NativeTerminalManager::with_clipboard(
                move |event| match event {
                    NativeTerminalEvent::Input { data, .. } => sent.lock().unwrap().push(data),
                    NativeTerminalEvent::Action { action, .. } => {
                        let name = match action {
                            NativeTerminalAction::Paste => "paste".to_string(),
                            other => format!("{other:?}"),
                        };
                        asked.lock().unwrap().push(name);
                    }
                    NativeTerminalEvent::Clipboard { notice, .. } => {
                        told.lock().unwrap().push(notice);
                    }
                    NativeTerminalEvent::UserActivity => {
                        used.fetch_add(1, Ordering::SeqCst);
                    }
                    NativeTerminalEvent::Focused { .. } => {
                        moved.lock().unwrap().push("gained");
                    }
                    NativeTerminalEvent::Blurred { .. } => {
                        moved.lock().unwrap().push("lost");
                    }
                    NativeTerminalEvent::Disposed { session_id } => {
                        ended.lock().unwrap().push(session_id);
                    }
                    _ => {}
                },
                Arc::clone(&clipboard) as Arc<dyn Clipboard>,
            );
            Self {
                manager,
                clipboard,
                input,
                actions,
                notices,
                keyboard,
                activity,
                gone,
            }
        }

        /// What became of the keyboard since the last call: what the app was
        /// told, and the focus reports the program in the terminal got.
        fn take_keyboard(&self) -> (Vec<&'static str>, String) {
            let reports = self.take_input().concat();
            (
                std::mem::take(&mut *self.keyboard.lock().unwrap()),
                String::from_utf8_lossy(&reports).replace('\x1b', "^"),
            )
        }

        /// How often a view said since the last call that it was used.
        fn take_activity(&self) -> usize {
            pump();
            self.activity.swap(0, Ordering::SeqCst)
        }

        fn take_notices(&self) -> Vec<ClipboardNotice> {
            pump();
            std::mem::take(&mut *self.notices.lock().unwrap())
        }

        /// Feeds output from another thread, as the output pump does: what
        /// the manager owes the main thread then waits on the main queue.
        /// `then_prompt` tells a prompt boundary from that thread as well.
        fn feed_off_main(&self, id: Uuid, bytes: &'static [u8], then_prompt: bool) {
            let manager = Arc::clone(&self.manager);
            std::thread::spawn(move || {
                manager.feed_output(id, bytes);
                if then_prompt {
                    manager.on_shell_mark(id, &PROMPT_START);
                }
            })
            .join()
            .expect("the feeding thread");
        }

        /// Feeds each of `outputs` on its own from another thread. The main
        /// thread does nothing else until all of them have been fed, as when
        /// it is busy with a menu or a drag.
        fn feed_all_off_main(&self, id: Uuid, outputs: Vec<Vec<u8>>) {
            let manager = Arc::clone(&self.manager);
            std::thread::spawn(move || {
                for output in outputs {
                    manager.feed_output(id, &output);
                }
            })
            .join()
            .expect("the feeding thread");
        }

        fn set_osc52(&self, osc52: &str) {
            self.manager
                .update_config(NativeTerminalConfig {
                    osc52: osc52.to_string(),
                    ..NativeTerminalConfig::default()
                })
                .expect("settings");
        }

        fn session(&self) -> Uuid {
            let id = Uuid::now_v7();
            self.manager
                .create_session(id, 80, 24, NativeTerminalConfig::default());
            id
        }

        /// The Input events since the last call, each as its bytes.
        fn take_input(&self) -> Vec<Vec<u8>> {
            pump();
            self.take_input_so_far()
        }

        /// What was sent up to now. The main thread gets no chance to do what
        /// it was asked to do later, or what it does every now and then.
        fn take_input_so_far(&self) -> Vec<Vec<u8>> {
            std::mem::take(&mut *self.input.lock().unwrap())
        }

        /// The replies among them, each on its own: one Input event can carry
        /// several. Every reply these checks ask for has one ESC, its first
        /// byte.
        fn take_replies(&self) -> Vec<Vec<u8>> {
            self.take_input()
                .concat()
                .split(|byte| *byte == 0x1b)
                .skip(1)
                .map(|rest| [b"\x1b", rest].concat())
                .collect()
        }

        fn take_actions(&self) -> Vec<String> {
            pump();
            std::mem::take(&mut *self.actions.lock().unwrap())
        }

        /// Feeds what bash 3.2 with the shipped hook writes around a command
        /// whose output switched bracketed paste on: the output, then the
        /// prompt, which neither asks for the mode nor switches it off. The
        /// prompt boundary is told the way the output pump tells it.
        fn prompt_after_hostile_output(&self, id: Uuid) {
            self.manager
                .feed_output(id, b"\x1b]133;C\x07hostile\x1b[?2004hdone\r\n");
            self.manager.feed_output(id, b"\x1b[0m\x1b]133;D;0\x07");
            let exit_code = Some(0);
            self.manager
                .on_shell_mark(id, &ShellMark::CommandEnd { exit_code });
            self.manager.feed_output(id, b"\x1b]133;A\x07");
            self.manager.on_shell_mark(id, &PROMPT_START);
            self.manager.feed_output(id, b"\x1b]133;B\x07$ ");
        }
    }

    struct Probe {
        manager: Arc<NativeTerminalManager>,
        window: usize,
        /// `resize CxR` for every Resize event the manager emitted.
        resizes: Arc<Mutex<Vec<String>>>,
        /// While set, the event sink panics on a Resize event.
        sink_fails: Arc<AtomicBool>,
        /// How often the sink has panicked.
        sink_panics: Arc<AtomicUsize>,
        /// RenderFault events the manager emitted.
        render_faults: Arc<AtomicUsize>,
        failures: Vec<String>,
    }

    impl Probe {
        fn new() -> Self {
            let resizes = Arc::new(Mutex::new(Vec::new()));
            let sink_fails = Arc::new(AtomicBool::new(false));
            let sink_panics = Arc::new(AtomicUsize::new(0));
            let render_faults = Arc::new(AtomicUsize::new(0));
            let (log, fails) = (Arc::clone(&resizes), Arc::clone(&sink_fails));
            let (panics, faults) = (Arc::clone(&sink_panics), Arc::clone(&render_faults));
            let manager = NativeTerminalManager::new(move |event| match event {
                NativeTerminalEvent::Resize { cols, rows, .. } => {
                    if fails.load(Ordering::SeqCst) {
                        panics.fetch_add(1, Ordering::SeqCst);
                        panic!("probe: the event sink failed on purpose");
                    }
                    log.lock().unwrap().push(format!("resize {cols}x{rows}"));
                }
                NativeTerminalEvent::RenderFault { .. } => {
                    faults.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            });
            Self {
                manager,
                window: hidden_window(),
                resizes,
                sink_fails,
                sink_panics,
                render_faults,
                failures: Vec::new(),
            }
        }

        fn check(&mut self, name: &str, passed: bool, detail: String) {
            if passed {
                println!("ok   {name}: {detail}");
            } else {
                println!("FAIL {name}: {detail}");
                self.failures.push(name.to_string());
            }
        }

        fn take_resizes(&self) -> Vec<String> {
            pump();
            std::mem::take(&mut *self.resizes.lock().unwrap())
        }

        fn session(&self, cols: usize, rows: usize) -> Uuid {
            let id = Uuid::now_v7();
            self.manager
                .create_session(id, cols, rows, NativeTerminalConfig::default());
            id
        }

        /// How many views the window holds.
        fn view_count(&self) -> usize {
            unsafe {
                let window = self.window as *mut AnyObject;
                let content: *mut AnyObject = msg_send![window, contentView];
                let subviews: *mut AnyObject = msg_send![content, subviews];
                msg_send![subviews, count]
            }
        }

        /// The view added to the window last, or null.
        fn last_view(&self) -> *mut AnyObject {
            unsafe {
                let window = self.window as *mut AnyObject;
                let content: *mut AnyObject = msg_send![window, contentView];
                let subviews: *mut AnyObject = msg_send![content, subviews];
                msg_send![subviews, lastObject]
            }
        }

        /// The view added to the window last: its frame as `[x, y, width,
        /// height]` in the content view's coordinates, whose origin is the
        /// bottom-left corner, and whether it is hidden.
        fn newest_view(&self) -> Option<([f64; 4], bool)> {
            let view = self.last_view();
            if view.is_null() {
                return None;
            }
            unsafe {
                let frame: NSRect = msg_send![view, frame];
                let hidden: bool = msg_send![view, isHidden];
                Some((
                    [
                        frame.origin.x,
                        frame.origin.y,
                        frame.size.width,
                        frame.size.height,
                    ],
                    hidden,
                ))
            }
        }

        /// What the UI sends when a pane is unmounted and mounted again (a
        /// split, an unsplit, a tab move): a real frame, then a hidden 0 x 0
        /// frame measured on the detached element, then a real frame.
        fn frames(&mut self) {
            let id = self.session(120, 40);
            let mut output = numbered_lines('L', 3000);
            output.extend_from_slice(b"$ ");
            self.manager.feed_output(id, &output);

            let first = self.manager.attach_to_window(
                id,
                self.window,
                rect(224.0, 68.0, 608.0, 717.0),
                true,
            );
            pump();
            let before = marked_lines(&self.manager.recent_text(id, 2_000_000), b'L');
            let placed = self.newest_view();
            let unmounted = self.manager.set_frame(id, rect(0.0, 0.0, 0.0, 0.0), false);
            let left = self.newest_view();
            let second = self.manager.attach_to_window(
                id,
                self.window,
                rect(224.0, 40.0, 1216.0, 745.0),
                true,
            );
            let after = marked_lines(&self.manager.recent_text(id, 2_000_000), b'L');
            let resizes = self.take_resizes();

            self.check(
                "frames/hidden-0x0-keeps-grid",
                first.is_ok() && unmounted == first,
                format!("attach {first:?}, set_frame(0x0, hidden) {unmounted:?}"),
            );
            self.check(
                "frames/unmounted-pane-is-only-hidden",
                matches!(
                    (placed, left),
                    (Some((at, false)), Some((still, true))) if at == still
                ),
                format!("view (frame, hidden) {placed:?}, after set_frame(0x0, hidden) {left:?}"),
            );
            self.check(
                "frames/scrollback-survives",
                before == 3000 && after == 3000,
                format!("history lines {before} -> {after}"),
            );
            let real_sizes: Vec<String> = [&first, &second]
                .iter()
                .filter_map(|size| size.as_ref().ok())
                .map(|(cols, rows)| format!("resize {cols}x{rows}"))
                .collect();
            self.check(
                "frames/pty-sees-only-real-sizes",
                resizes == real_sizes,
                format!("Resize events {resizes:?}, real sizes {real_sizes:?}"),
            );

            // The alternate screen has no scrollback to reflow from: rows cut
            // by a shrink are gone for good.
            let alt = self.session(120, 40);
            let frame = rect(224.0, 68.0, 608.0, 717.0);
            let size = self.manager.attach_to_window(alt, self.window, frame, true);
            let rows = size.as_ref().map(|s| s.1 as usize).unwrap_or(0);
            let mut screen = b"\x1b[?1049h\x1b[H".to_vec();
            for i in 0..rows {
                if i > 0 {
                    screen.extend_from_slice(b"\r\n");
                }
                screen.extend_from_slice(format!("A{i:06} alternate screen").as_bytes());
            }
            self.manager.feed_output(alt, &screen);
            let before = marked_lines(&self.manager.recent_text(alt, 1000), b'A');
            let _ = self.manager.set_frame(alt, rect(0.0, 0.0, 0.0, 0.0), false);
            let _ = self.manager.attach_to_window(alt, self.window, frame, true);
            let after = marked_lines(&self.manager.recent_text(alt, 1000), b'A');
            self.check(
                "frames/alternate-screen-survives",
                rows > 1 && before == rows && after == rows,
                format!("alternate screen rows {before} -> {after} of {rows}"),
            );
            let _ = self.take_resizes();
            self.manager.dispose_session(id);
            self.manager.dispose_session(alt);

            // A new view is fitted once before it is in its window. The size
            // it reports must be the one that window gives it, whatever the
            // backing scale of the screen the window is on.
            let mut seen = Vec::new();
            let mut one_real_size_each = true;
            for (window, scale) in hidden_window_per_screen() {
                let fresh = self.session(120, 40);
                let size = self.manager.attach_to_window(fresh, window, frame, true);
                pump();
                let resizes = self.take_resizes();
                let real: Vec<String> = size
                    .iter()
                    .map(|(cols, rows)| format!("resize {cols}x{rows}"))
                    .collect();
                one_real_size_each &= size.is_ok() && resizes == real;
                seen.push(format!(
                    "scale {scale}: attach {size:?}, Resize events {resizes:?}"
                ));
                self.manager.dispose_session(fresh);
            }
            if seen.is_empty() {
                seen.push("no screen is attached".to_string());
            }
            self.check(
                "frames/first-size-is-real-on-every-screen",
                one_real_size_each,
                format!(
                    "a new terminal in a window on each attached screen: {}",
                    seen.join("; ")
                ),
            );
        }

        /// Frames that are not pane sizes, and frames that cannot be trusted.
        fn frame_guard(&mut self) {
            let pane = rect(224.0, 68.0, 608.0, 717.0);

            // A view whose first frame is empty keeps the grid the session
            // was created with, and the PTY hears nothing until a real frame.
            let id = self.session(120, 40);
            self.manager.feed_output(id, &numbered_lines('L', 500));
            let empty_first =
                self.manager
                    .attach_to_window(id, self.window, rect(0.0, 0.0, 0.0, 0.0), false);
            let quiet = self.take_resizes();
            let waiting = self.newest_view();
            let real = self.manager.set_frame(id, pane, true);
            let resizes = self.take_resizes();
            let placed = self.newest_view();
            self.check(
                "frame-guard/empty-first-frame",
                empty_first == Ok((120, 40))
                    && quiet.is_empty()
                    && matches!(waiting, Some((_, true)))
                    && real.is_ok()
                    && real != Ok((120, 40))
                    && resizes.len() == 1
                    && placed == Some(([224.0, 115.0, 608.0, 717.0], false)),
                format!(
                    "attach(0x0, hidden) {empty_first:?} with Resize events {quiet:?}, view \
                     {waiting:?}; then set_frame(608x717) {real:?} with {resizes:?}, view \
                     {placed:?}"
                ),
            );

            // A pane can ask for its view when its terminal is gone already,
            // closed by the user or by the vault's lock. Nothing is made for
            // it: nobody would close that again.
            let closed = self.session(120, 40);
            self.manager.dispose_session(closed);
            pump();
            let late = [closed, Uuid::now_v7()].map(|id| {
                let answer = self.manager.attach_to_window(id, self.window, pane, true);
                (answer.is_err(), self.manager.has_session(id))
            });
            let resizes = self.take_resizes();
            let view = self.newest_view();
            self.check(
                "frame-guard/no-view-for-a-closed-terminal",
                late == [(true, false); 2] && resizes.is_empty() && view == placed,
                format!(
                    "(refused, a session is there) for a closed terminal and an unknown one: \
                     {late:?}; Resize events {resizes:?}, the newest view {view:?}"
                ),
            );

            // The same for one that is closed while the pane's question is on
            // its way to the main thread.
            let closing = self.session(120, 40);
            let before = self.newest_view();
            let (manager, window) = (Arc::clone(&self.manager), self.window);
            let asking =
                std::thread::spawn(move || manager.attach_to_window(closing, window, pane, true));
            std::thread::sleep(Duration::from_millis(100));
            self.manager.dispose_session(closing);
            while !asking.is_finished() {
                pump();
            }
            let answer = asking.join().expect("an answer");
            pump();
            let after = self.newest_view();
            let resizes = self.take_resizes();
            self.check(
                "frame-guard/no-view-for-one-that-closes",
                answer.is_err() && resizes.is_empty() && after == before,
                format!("{answer:?}; Resize events {resizes:?}, the newest view {after:?}"),
            );

            // A visible pane squeezed below one row keeps its grid and clips.
            let squeezed = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 608.0, 12.0), true);
            let resizes = self.take_resizes();
            let lines = marked_lines(&self.manager.recent_text(id, 100_000), b'L');
            let view = self.newest_view();
            self.check(
                "frame-guard/squeezed-pane-keeps-grid",
                squeezed == real
                    && resizes.is_empty()
                    && lines == 500
                    && view == Some(([224.0, 820.0, 608.0, 12.0], false)),
                format!(
                    "set_frame(608x12, visible) {squeezed:?}, Resize events {resizes:?}, \
                     history lines {lines}, view {view:?}"
                ),
            );

            // A hidden pane that is given a real frame still follows it.
            let hidden = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 900.0, 500.0), false);
            let resizes = self.take_resizes();
            self.check(
                "frame-guard/hidden-pane-follows-a-real-frame",
                hidden.is_ok() && hidden != real && resizes.len() == 1,
                format!("set_frame(900x500, hidden) {hidden:?}, Resize events {resizes:?}"),
            );

            // Showing and hiding by itself changes neither the frame nor the
            // grid.
            let frame = [224.0, 332.0, 900.0, 500.0];
            let was = self.newest_view();
            self.manager.set_visible(id, true);
            pump();
            let shown = self.newest_view();
            self.manager.set_visible(id, false);
            pump();
            let hidden_again = self.newest_view();
            let resizes = self.take_resizes();
            let same = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 900.0, 500.0), true);
            let after = self.take_resizes();
            self.check(
                "frame-guard/set-visible-only-shows-and-hides",
                was == Some((frame, true))
                    && shown == Some((frame, false))
                    && hidden_again == Some((frame, true))
                    && resizes.is_empty()
                    && same == hidden
                    && after.is_empty(),
                format!(
                    "view {was:?}, after set_visible(true) {shown:?}, after \
                     set_visible(false) {hidden_again:?}; Resize events {resizes:?}; the \
                     same frame again {same:?} with {after:?}"
                ),
            );

            // A coordinate that is not a finite number is refused, whichever
            // one it is and whichever call carries it.
            let mut refused = Vec::new();
            for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                for field in 0..4 {
                    let mut frame = pane;
                    match field {
                        0 => frame.x = bad,
                        1 => frame.y = bad,
                        2 => frame.width = bad,
                        _ => frame.height = bad,
                    }
                    refused.push(self.manager.set_frame(id, frame, true));
                    refused.push(self.manager.attach_to_window(id, self.window, frame, true));
                    // A session that has no view yet gets none from such a frame.
                    refused.push(self.manager.attach_to_window(
                        Uuid::now_v7(),
                        self.window,
                        frame,
                        true,
                    ));
                }
            }
            let resizes = self.take_resizes();
            let views = self.view_count();
            let view = self.newest_view();
            let unchanged = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 900.0, 500.0), true);
            let after = self.take_resizes();
            self.check(
                "frame-guard/non-finite-frame-is-refused",
                refused.len() == 36
                    && refused.iter().all(|r| {
                        r.as_ref()
                            .is_err_and(|message| message.contains("not a finite number"))
                    })
                    && resizes.is_empty()
                    && views == 1
                    && view == Some((frame, false))
                    && unchanged == hidden
                    && after.is_empty(),
                format!(
                    "{} of {} calls refused, first answer {:?}; Resize events {resizes:?}; \
                     views in the window {views}, the view {view:?}; grid afterwards \
                     {unchanged:?}",
                    refused.iter().filter(|r| r.is_err()).count(),
                    refused.len(),
                    refused.first()
                ),
            );

            // Such a frame is refused before anything else is done with the
            // call: it opens no session, and it does not change whether the
            // pane is meant to be shown. Hiding and showing all views puts
            // each back the way it was last asked for, so that is where a
            // changed answer would show.
            let stranger = Uuid::now_v7();
            let not_a_frame = TerminalRect {
                width: f64::NAN,
                ..pane
            };
            let _ = self
                .manager
                .attach_to_window(stranger, self.window, not_a_frame, true);
            let _ = self.manager.set_frame(id, not_a_frame, false);
            self.manager.set_all_hidden(true);
            pump();
            self.manager.set_all_hidden(false);
            pump();
            let opened = self.manager.has_session(stranger);
            let view = self.newest_view();
            self.check(
                "frame-guard/refused-frame-changes-nothing",
                !opened && view == Some((frame, false)),
                format!(
                    "a session opened by the refused attach: {opened}; the view after a \
                     refused set_frame(hidden) and hiding and showing all views: {view:?}"
                ),
            );

            // A frame larger than the window is cut to the window's content
            // area (1440 x 900 here), so it is the same pane as the one that
            // fills the window from its origin.
            let absurd = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 1e12, 1e12), true);
            let view = self.newest_view();
            let filling = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 1216.0, 832.0), true);
            let resizes = self.take_resizes();
            self.check(
                "frame-guard/oversize-frame-is-cut-to-the-window",
                absurd.is_ok()
                    && absurd == filling
                    && resizes.len() == 1
                    && view == Some(([224.0, 0.0, 1216.0, 832.0], false)),
                format!(
                    "set_frame(1e12 x 1e12) {absurd:?} with the view at {view:?}, \
                     set_frame(1216x832) {filling:?}, Resize events {resizes:?}"
                ),
            );
            self.manager.dispose_session(id);
        }

        /// A pane too short for the scrollbar thumb, scrolled into history by
        /// Find. It is drawn from an AppKit callback when its frame changes
        /// and from a main-queue block when output arrives.
        fn short_pane(&mut self) {
            let id = self.session(120, 40);
            self.manager.feed_output(id, &numbered_lines('L', 400));
            let _ = self.manager.attach_to_window(
                id,
                self.window,
                rect(224.0, 68.0, 608.0, 300.0),
                true,
            );
            let (_, matches) = self.manager.search(id, "L000007", true, true);
            pump();

            let shrunk = catch_unwind(AssertUnwindSafe(|| {
                self.manager
                    .set_frame(id, rect(224.0, 112.0, 608.0, 32.0), true)
            }));
            self.check(
                "short-pane/frame-change-draws",
                matches >= 1 && matches!(shrunk, Ok(Ok(_))),
                format!(
                    "Find matches {matches}, set_frame(608x32) while scrolled up {}",
                    match &shrunk {
                        Ok(size) => format!("returned {size:?}"),
                        Err(_) => "PANICKED in the render path".to_string(),
                    }
                ),
            );

            // Output that does not scroll, fed from another thread the way the
            // output pump does: each redraw runs in a main-queue block. Five
            // of them is more than the fault limit, so a renderer that fails
            // on this pane would have been stopped and reported by the end.
            for _ in 0..5 {
                let manager = Arc::clone(&self.manager);
                std::thread::spawn(move || manager.feed_output(id, b"\x1b[0m"))
                    .join()
                    .unwrap();
                pump();
            }
            let faults = self.render_faults.load(Ordering::SeqCst);
            self.check(
                "short-pane/output-draws",
                faults == 0,
                format!("5 redraws from the main queue, RenderFault events {faults}"),
            );
            let _ = self.take_resizes();
            self.manager.dispose_session(id);
        }

        /// Feeds output that does not scroll, `times` over, from another
        /// thread the way the output pump does. Each one asks for a redraw
        /// in a main-queue block.
        #[cfg(debug_assertions)]
        fn redraw_from_output(&self, id: Uuid, times: usize) {
            for _ in 0..times {
                let manager = Arc::clone(&self.manager);
                std::thread::spawn(move || manager.feed_output(id, b"\x1b[0m"))
                    .join()
                    .unwrap();
                pump();
            }
        }

        /// What a view does about frames that fail: after three in a row it
        /// stops drawing and says so once, output still reaches the terminal,
        /// and it tries again when the pane changes size or the font changes.
        ///
        /// No renderer fault is left to make a frame fail, so the frames are
        /// made to fail, which only a debug build can do.
        #[cfg(debug_assertions)]
        fn render_faults(&mut self) {
            let id = self.session(120, 40);
            let _ = self.manager.attach_to_window(
                id,
                self.window,
                rect(224.0, 68.0, 608.0, 717.0),
                true,
            );
            let before = self.render_faults.load(Ordering::SeqCst);
            let reported = |probe: &Self| probe.render_faults.load(Ordering::SeqCst) - before;

            // Three failed frames stop the view. It then attempts no frame,
            // so the three more it is asked to fail stay unused.
            self.manager.fail_next_frames(id, 3);
            self.redraw_from_output(id, 5);
            let stopped = reported(self);
            self.manager.fail_next_frames(id, 3);
            self.redraw_from_output(id, 5);
            let while_stopped = reported(self);
            self.check(
                "render-faults/stops-and-says-so-once",
                stopped == 1 && while_stopped == 1,
                format!(
                    "RenderFault events after 3 failed frames in 5 redraws: {stopped}; \
                     after 5 more redraws with 3 more frames to fail: {while_stopped}"
                ),
            );

            let manager = Arc::clone(&self.manager);
            std::thread::spawn(move || manager.feed_output(id, b"WHILE-STOPPED\r\n"))
                .join()
                .unwrap();
            pump();
            let text = self.manager.recent_text(id, 1000);
            self.check(
                "render-faults/output-still-arrives",
                text.contains("WHILE-STOPPED"),
                format!("the last lines of the terminal while its view is stopped: {text:?}"),
            );

            // A new pane size is another try. The three frames still waiting
            // to fail are attempted now, so the view stops and says so again.
            let resized = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 700.0, 500.0), true);
            self.redraw_from_output(id, 5);
            let after_resize = reported(self);
            self.check(
                "render-faults/new-size-tries-again",
                resized.is_ok() && after_resize == 2,
                format!("set_frame(700x500) {resized:?}; RenderFault events {after_resize}"),
            );

            // So is a new font, which Settings applies in a main-queue block:
            // a fault can come from the glyphs a view draws.
            self.manager.fail_next_frames(id, 3);
            let manager = Arc::clone(&self.manager);
            std::thread::spawn(move || {
                manager
                    .update_config(NativeTerminalConfig {
                        font_size: 15.0,
                        ..NativeTerminalConfig::default()
                    })
                    .expect("settings");
            })
            .join()
            .unwrap();
            pump();
            self.redraw_from_output(id, 5);
            let after_font = reported(self);
            self.check(
                "render-faults/new-font-tries-again",
                after_font == 3,
                format!("RenderFault events after the font size changed: {after_font}"),
            );

            let _ = self.take_resizes();
            self.manager.dispose_session(id);
            self.manager
                .update_config(NativeTerminalConfig::default())
                .expect("settings");
            pump();
        }

        /// A panic below an AppKit callback or a main-queue block must not
        /// leave this crate: the first is undefined behaviour, the second
        /// aborts the process.
        fn containment(&mut self) {
            let id = self.session(120, 40);
            let _ = self.manager.attach_to_window(
                id,
                self.window,
                rect(224.0, 68.0, 608.0, 717.0),
                true,
            );
            let _ = self.take_resizes();

            // setFrameSize: emits Resize, and the sink panics. That panic stops
            // at the callback, so the call goes on to its own sync, which
            // reports the size again and fails again: two panics, and the
            // caller is told. One panic would mean the first unwound through
            // AppKit and was only stopped by the guard around the whole call.
            self.sink_fails.store(true, Ordering::SeqCst);
            let in_callback = catch_unwind(AssertUnwindSafe(|| {
                self.manager
                    .set_frame(id, rect(224.0, 68.0, 700.0, 500.0), true)
            }));
            let panics = self.sink_panics.load(Ordering::SeqCst);
            self.check(
                "containment/appkit-callback",
                matches!(in_callback, Ok(Err(_))) && panics == 2,
                format!(
                    "the sink panicked {panics} time(s); set_frame {}",
                    match &in_callback {
                        Ok(size) => format!("returned {size:?}"),
                        Err(_) => "let the panic out through AppKit".to_string(),
                    }
                ),
            );

            // A font change from another thread is applied in a main-queue
            // block; the new cell size changes the grid, which emits Resize.
            let manager = Arc::clone(&self.manager);
            std::thread::spawn(move || {
                manager
                    .update_config(NativeTerminalConfig {
                        font_size: 18.0,
                        ..NativeTerminalConfig::default()
                    })
                    .expect("settings");
            })
            .join()
            .unwrap();
            pump();
            let panics = self.sink_panics.load(Ordering::SeqCst);
            self.check(
                "containment/main-queue-block",
                panics == 3,
                format!(
                    "the sink panicked {panics} time(s); the last, inside a main-queue block, \
                     did not abort the process"
                ),
            );

            // A size the sink never took is not a size that was sent. It is
            // reported at the next sync, here the same frame over again,
            // instead of leaving the PTY at the old size until the pane
            // changes once more.
            self.sink_fails.store(false, Ordering::SeqCst);
            let _ = self.take_resizes();
            let again = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 700.0, 500.0), true);
            let resizes = self.take_resizes();
            let reported = again
                .as_ref()
                .is_ok_and(|(cols, rows)| resizes == [format!("resize {cols}x{rows}")]);
            self.check(
                "containment/unsent-size-is-reported-again",
                reported,
                format!(
                    "the same frame with a working sink: set_frame {again:?}, \
                     Resize events {resizes:?}"
                ),
            );

            // The view keeps working afterwards.
            let after = self
                .manager
                .set_frame(id, rect(224.0, 68.0, 608.0, 717.0), true);
            let resizes = self.take_resizes();
            self.check(
                "containment/view-still-works",
                after.is_ok() && resizes.len() == 1,
                format!("set_frame {after:?}, Resize events {resizes:?}"),
            );
            self.manager.dispose_session(id);
            self.manager
                .update_config(NativeTerminalConfig::default())
                .expect("settings");
            pump();
        }
    }

    impl Probe {
        /// A paste goes through the manager the way the app's paste command
        /// and the view's context menu send it.
        fn paste(&mut self) {
            let desk = Desk::new();
            let two_lines = "id\nwhoami\n";
            let bracketed = b"\x1b[200~id\rwhoami\x1b[201~".to_vec();

            // A shell that never asked for bracketed paste, at a prompt that
            // follows output which switched the mode on.
            let id = desk.session();
            desk.prompt_after_hostile_output(id);
            let held = desk.manager.paste_text(id, two_lines, &[]);
            let written = desk.take_input();
            self.check(
                "paste/held-after-hostile-output",
                held == PasteOutcome::NeedsConfirm {
                    text: "id\nwhoami".to_string(),
                    lines: 2,
                    removed: 0,
                    reasons: vec![PasteReason::Multiline],
                } && written.is_empty(),
                format!("paste of 2 lines -> {held:?}; written to the PTY: {written:?}"),
            );
            let agreed = desk
                .manager
                .paste_text(id, two_lines, &[PasteReason::Multiline]);
            let written = desk.take_input();
            self.check(
                "paste/sent-when-agreed",
                agreed
                    == PasteOutcome::Sent {
                        bytes: bracketed.len(),
                    }
                    && written == [bracketed.clone()],
                format!("the same paste, agreed to -> {agreed:?}; written {written:?}"),
            );

            // The clipboard is read when no text is given. What comes back is
            // the cleaned text: no marker, no control code.
            desk.clipboard.set("a \x1b[20\x1b[201~1~\x03\r\nid\r\n");
            let reads = desk.clipboard.reads.load(Ordering::SeqCst);
            let from_clipboard = desk.manager.paste_text(id, "", &[]);
            let written = desk.take_input();
            self.check(
                "paste/clipboard-is-cleaned",
                from_clipboard
                    == PasteOutcome::NeedsConfirm {
                        text: "a \nid".to_string(),
                        lines: 2,
                        removed: 3,
                        reasons: vec![PasteReason::Multiline, PasteReason::ControlsRemoved],
                    }
                    && written.is_empty()
                    && desk.clipboard.reads.load(Ordering::SeqCst) == reads + 1,
                format!("paste of the clipboard -> {from_clipboard:?}; written {written:?}"),
            );

            // With the question switched off several lines go out unasked,
            // but not text that control codes were taken out of.
            desk.manager
                .update_config(NativeTerminalConfig {
                    confirm_multiline_paste: false,
                    ..NativeTerminalConfig::default()
                })
                .expect("settings");
            let unasked = desk.manager.paste_text(id, two_lines, &[]);
            let written = desk.take_input();
            let still_held = desk.manager.paste_text(id, "id\x03\nwhoami\n", &[]);
            let nothing = desk.take_input();
            self.check(
                "paste/setting-off",
                unasked
                    == PasteOutcome::Sent {
                        bytes: bracketed.len(),
                    }
                    && written == [bracketed.clone()]
                    && matches!(
                        &still_held,
                        PasteOutcome::NeedsConfirm { reasons, .. }
                            if reasons == &[PasteReason::ControlsRemoved]
                    )
                    && nothing.is_empty(),
                format!(
                    "confirmMultilinePaste off: 2 lines -> {unasked:?}; 2 lines with a \
                     control code -> {still_held:?}, written {nothing:?}"
                ),
            );
            desk.manager
                .update_config(NativeTerminalConfig::default())
                .expect("settings");

            // A program that asked for bracketed paste itself gets the block
            // unasked. It travels as one message, so nothing that is typed
            // meanwhile can get into the middle of it.
            let editor = desk.session();
            desk.manager.feed_output(editor, b"\x1b[?2004h");
            let long = format!("{}\n{}\n", "中".repeat(2000), "y".repeat(6000));
            let sent = desk.manager.paste_text(editor, &long, &[]);
            let messages = desk.take_input();
            let mut expected = b"\x1b[200~".to_vec();
            expected.extend_from_slice(long.replace('\n', "\r").as_bytes());
            expected.extend_from_slice(b"\x1b[201~");
            self.check(
                "paste/one-message",
                sent == PasteOutcome::Sent {
                    bytes: expected.len(),
                } && messages == [expected],
                format!(
                    "12002 bytes into a program that asked for bracketed paste -> {sent:?} in \
                     messages of {:?} bytes",
                    messages.iter().map(Vec::len).collect::<Vec<_>>()
                ),
            );

            // Text over the limit is refused before it is looked at. Cleaned,
            // this one would be a single line.
            let oversized = format!("{}ls", "\x1b[0m".repeat(16 * 1024 * 1024));
            let refused = desk.manager.paste_text(editor, &oversized, &[]);
            let written = desk.take_input();
            self.check(
                "paste/oversized",
                refused
                    == PasteOutcome::TooLarge {
                        bytes: 64 * 1024 * 1024 + 2,
                    }
                    && written.is_empty(),
                format!("64 MiB of colour codes and `ls` -> {refused:?}; written {written:?}"),
            );

            // A large text takes a while to clean. The output of the session
            // it goes to does not wait for that.
            let large = format!("{}ls", "\x1b[0m".repeat(2 * 1024 * 1024));
            let manager = Arc::clone(&desk.manager);
            let pasting = std::thread::spawn(move || {
                let start = Instant::now();
                let outcome = manager.paste_text(editor, &large, &[]);
                (outcome, start.elapsed())
            });
            let (mut fed, mut longest) = (0, Duration::ZERO);
            while !pasting.is_finished() {
                let start = Instant::now();
                desk.manager.feed_output(editor, b"x");
                longest = longest.max(start.elapsed());
                fed += 1;
            }
            let (cleaned, took) = pasting.join().expect("the pasting thread");
            let written = desk.take_input();
            self.check(
                "paste/output-goes-on",
                cleaned == PasteOutcome::Sent { bytes: 14 }
                    && written == [b"\x1b[200~ls\x1b[201~".to_vec()]
                    && fed >= 10
                    && longest * 2 < took,
                format!(
                    "8 MiB of colour codes and `ls` -> {cleaned:?} after {took:?}; meanwhile \
                     {fed} outputs were fed, and the longest took {longest:?}"
                ),
            );

            // The same program inside a terminal multiplexer: the mode being
            // on says nothing about the pane.
            let pane = desk.session();
            desk.manager.set_multiplexed(pane, true);
            desk.manager.feed_output(pane, b"\x1b[?2004h");
            let in_pane = desk.manager.paste_text(pane, two_lines, &[]);
            let written = desk.take_input();
            let nowhere = desk.manager.paste_text(Uuid::now_v7(), two_lines, &[]);
            self.check(
                "paste/multiplexed",
                matches!(&in_pane, PasteOutcome::NeedsConfirm { reasons, .. }
                    if reasons == &[PasteReason::Multiline])
                    && written.is_empty()
                    && nowhere == PasteOutcome::NoSession,
                format!(
                    "2 lines into a multiplexed session -> {in_pane:?}; into no session -> \
                     {nowhere:?}"
                ),
            );

            // Paste from the view's context menu.
            let attached = desk.manager.attach_to_window(
                id,
                self.window,
                rect(40.0, 40.0, 640.0, 480.0),
                true,
            );
            pump();
            desk.take_input();
            desk.take_actions();
            desk.clipboard.set(two_lines);
            self.menu_paste();
            let (written, actions) = (desk.take_input(), desk.take_actions());
            desk.clipboard.set("ls -la");
            self.menu_paste();
            let (one_line, no_action) = (desk.take_input(), desk.take_actions());
            self.check(
                "paste/context-menu",
                attached.is_ok()
                    && written.is_empty()
                    && actions == ["paste"]
                    && one_line == [b"\x1b[200~ls -la\x1b[201~".to_vec()]
                    && no_action.is_empty(),
                format!(
                    "attach {attached:?}; menu Paste of 2 lines wrote {written:?} and asked the \
                     app for {actions:?}; of one line wrote {one_line:?} and asked for \
                     {no_action:?}"
                ),
            );
            desk.clipboard.set(&oversized);
            self.menu_paste();
            let (written, actions) = (desk.take_input(), desk.take_actions());
            self.check(
                "paste/oversized-context-menu",
                written.is_empty() && actions == ["paste"],
                format!(
                    "menu Paste of a text over the limit wrote {written:?} and asked the app, \
                     which tells the user, for {actions:?}"
                ),
            );
            desk.clipboard.set("ls -la");

            // Command-V with a key typed right behind it. What can go out at
            // once has its place before the key. By way of the menu bar and
            // the app it would come after it.
            desk.manager.focus(id);
            pump();
            desk.take_input();
            let taken = press(self.window, COMMAND, KEY_V, "v");
            press(self.window, 0, KEY_X, "x");
            let (in_turn, no_action) = (desk.take_input(), desk.take_actions());
            self.check(
                "paste/from-the-keyboard",
                taken
                    && in_turn == [b"\x1b[200~ls -la\x1b[201~".to_vec(), b"x".to_vec()]
                    && no_action.is_empty(),
                format!(
                    "Command-V was taken by the view: {taken}; with a key right behind it, what \
                     was written: {in_turn:?}; the app was asked for {no_action:?}"
                ),
            );

            // Which key it is depends on the layout, and what counts is what
            // the key types with Command held. Alone the same key can type
            // another letter, and another key a "v". Its place says nothing.
            let mut layouts = Vec::new();
            for (layout, key, types, alone, pastes) in [
                ("Russian", KEY_V, "v", "\u{43c}", true),
                ("Greek", KEY_V, "v", "\u{3c9}", true),
                ("Dvorak", KEY_V, "k", "k", false),
                ("Dvorak", KEY_PERIOD, "v", "v", true),
                ("Dvorak – QWERTY ⌘", KEY_V, "v", "k", true),
                ("Dvorak – QWERTY ⌘", KEY_PERIOD, ".", "v", false),
            ] {
                let taken = press_on_layout(self.window, COMMAND, key, types, alone);
                let written = desk.take_input();
                let right = taken == pastes && written.len() == usize::from(pastes);
                layouts.push((right, layout, types, alone, taken, written));
            }
            self.check(
                "paste/on-other-layouts",
                layouts.iter().all(|(right, ..)| *right),
                format!(
                    "right, layout, what the key types with Command and alone, taken, what was \
                     written: {layouts:?}"
                ),
            );

            // Everything else about Command-V stays with the menu bar: the
            // app asks about the paste, or says what is wrong with it.
            let mut left = Vec::new();
            for (what, held, text) in [
                ("two lines", COMMAND, Some(two_lines)),
                ("an empty text", COMMAND, Some("")),
                ("no text", COMMAND, None),
                ("with Shift", COMMAND | SHIFT, Some("ls -la")),
            ] {
                *desk.clipboard.text.lock().unwrap() = text.map(str::to_string);
                let taken = press(self.window, held, KEY_V, "v");
                left.push((what, taken, desk.take_input(), desk.take_actions()));
            }
            // The keyboard is elsewhere in the window.
            unsafe {
                let nobody = std::ptr::null_mut::<AnyObject>();
                let _: bool = msg_send![self.window as *mut AnyObject, makeFirstResponder: nobody];
            }
            desk.take_input();
            let taken = press(self.window, COMMAND, KEY_V, "v");
            left.push(("elsewhere", taken, desk.take_input(), desk.take_actions()));
            self.check(
                "paste/left-to-the-menu-bar",
                left.iter().all(|(_, taken, written, actions)| {
                    !taken && written.is_empty() && actions.is_empty()
                }),
                format!("Command-V: taken, what was written, what the app was asked for: {left:?}"),
            );
            desk.manager.dispose_all();
            pump();
        }

        /// A view has the keyboard while it is the first responder of the key
        /// window, and it says when that begins and when it ends.
        fn keyboard(&mut self) {
            let desk = Desk::new();
            let (here, elsewhere) = two_windows_that_can_be_key();
            let pane = rect(40.0, 40.0, 640.0, 480.0);
            let id = desk.session();
            let attached = desk.manager.attach_to_window(id, here, pane, true);
            // Another pane of the same window, which never has the keyboard.
            let beside = desk.session();
            let next_to_it = rect(700.0, 40.0, 640.0, 480.0);
            let split = desk
                .manager
                .attach_to_window(beside, here, next_to_it, true);
            pump();
            // The programs in both asked to hear about focus.
            for pane in [id, beside] {
                desk.manager.feed_output(pane, b"\x1b[?1004h");
            }
            desk.take_keyboard();

            let told = |gone: &(Vec<&'static str>, String), words: &[&str], reports: &str| {
                gone.0 == words && gone.1 == reports
            };
            desk.manager.focus(id);
            let behind = desk.take_keyboard();
            make_key(here);
            let came = desk.take_keyboard();
            make_key(elsewhere);
            let left = desk.take_keyboard();
            make_key(here);
            let back = desk.take_keyboard();
            self.check(
                "keyboard/follows-the-window",
                attached.is_ok()
                    && split.is_ok()
                    && told(&behind, &[], "")
                    && told(&came, &["gained"], "^[I")
                    && told(&left, &["lost"], "^[O")
                    && told(&back, &["gained"], "^[I"),
                format!(
                    "attach {attached:?}; first responder of a window that is not the key \
                     window: {behind:?}; the window becomes key: {came:?}; the user goes to \
                     another window: {left:?}; and comes back: {back:?}"
                ),
            );

            // Moved to a window that is not the key window, the view has the
            // keyboard no longer, and the window it left is nothing to it.
            let moved = desk.manager.attach_to_window(id, elsewhere, pane, true);
            let moved_out = desk.take_keyboard();
            desk.manager.focus(id);
            make_key(0);
            make_key(here);
            let old_window = desk.take_keyboard();
            make_key(elsewhere);
            let new_window = desk.take_keyboard();
            self.check(
                "keyboard/follows-the-view",
                moved.is_ok()
                    && told(&moved_out, &["lost"], "^[O")
                    && told(&old_window, &[], "")
                    && told(&new_window, &["gained"], "^[I"),
                format!(
                    "moved to another window: {moved_out:?}; the old window loses and gains the \
                     keyboard: {old_window:?}; the new one gains it: {new_window:?}"
                ),
            );

            // A frame that is never closed is drawn when its time is up, also
            // where the user is looking on from another window.
            make_key(0);
            desk.take_keyboard();
            desk.manager.feed_output(id, b"\x1b[?2026hoverdue");
            let held = desk.manager.recent_text(id, 200);
            for _ in 0..20 {
                pump();
            }
            let drawn = desk.manager.recent_text(id, 200);
            self.check(
                "keyboard/open-frame-in-the-background",
                held.is_empty() && drawn == "overdue",
                format!("an open frame shows {held:?} at once and {drawn:?} a second later"),
            );

            // The pane with the keyboard is closed. Taking its view away
            // takes the keyboard from it, but its program is sent nothing:
            // the session is gone by then.
            make_key(here);
            desk.manager.focus(beside);
            let before = desk.take_keyboard();
            desk.manager.dispose_session(beside);
            let closed = desk.take_keyboard();
            let gone = std::mem::take(&mut *desk.gone.lock().unwrap());
            desk.manager.dispose_session(beside);
            let again = std::mem::take(&mut *desk.gone.lock().unwrap());
            self.check(
                "keyboard/closing-a-pane",
                told(&before, &["gained"], "^[I")
                    && told(&closed, &["lost"], "")
                    && gone == [beside]
                    && again.is_empty(),
                format!(
                    "a pane with the keyboard: {before:?}; it is closed: {closed:?}; sessions \
                     said to be gone: {}, and {} when it is closed again",
                    gone.len(),
                    again.len()
                ),
            );

            desk.manager.dispose_all();
            pump();
            make_key(here);
            make_key(0);
            let after = desk.take_keyboard();
            let gone = std::mem::take(&mut *desk.gone.lock().unwrap());
            self.check(
                "keyboard/disposed",
                told(&after, &[], "") && gone == [id],
                format!(
                    "windows come and go after the view is gone: {after:?}; sessions said to be \
                     gone: {}",
                    gone.len()
                ),
            );
        }

        /// What says that somebody is there: the app keeps the vault open
        /// for it. A person's keys, clicks, scrolls and pastes do. Nothing
        /// that a program can bring about does, however much it makes the
        /// terminal write, and nothing that the app or the system does.
        fn activity(&mut self) {
            let desk = Desk::new();
            let (here, elsewhere) = two_windows_that_can_be_key();
            let id = desk.session();
            let pane = rect(40.0, 40.0, 640.0, 480.0);
            let attached = desk.manager.attach_to_window(id, here, pane, true);
            pump();
            make_key(here);
            desk.manager.focus(id);
            let view: *mut AnyObject = unsafe {
                let content: *mut AnyObject = msg_send![here as *mut AnyObject, contentView];
                let subviews: *mut AnyObject = msg_send![content, subviews];
                msg_send![subviews, lastObject]
            };
            let on_the_view = |action: Sel, event: usize| {
                let event = mouse_event(here, event);
                let _: *mut AnyObject =
                    unsafe { msg_send![view, performSelector: action, withObject: event] };
            };
            let left_click = || {
                on_the_view(sel!(mouseDown:), NS_EVENT_TYPE_LEFT_MOUSE_DOWN);
                on_the_view(sel!(mouseUp:), NS_EVENT_TYPE_LEFT_MOUSE_UP);
            };
            desk.clipboard.set("pasted");
            desk.take_input();
            desk.take_activity();

            // With what the program in the terminal got of it.
            let mut used = Vec::new();
            let mut note = |what: &'static str| {
                let typed =
                    String::from_utf8_lossy(&desk.take_input().concat()).replace('\x1b', "^");
                used.push((what, desk.take_activity(), typed));
            };
            press(here, 0, KEY_X, "x");
            note("a key");
            press(here, COMMAND, KEY_V, "v");
            note("Command-V");
            // For the menu bar. The app's window does not see this key either.
            press(here, COMMAND, KEY_T, "t");
            note("Command-T");
            left_click();
            note("a click");
            scroll(view, 2);
            note("a scroll");
            let nobody = std::ptr::null_mut::<AnyObject>();
            let _: () = unsafe { msg_send![view, tethraMenuPaste: nobody] };
            note("Paste in the menu");
            // The program hears of the mouse now.
            desk.manager.feed_output(id, b"\x1b[?1000h\x1b[?1006h");
            left_click();
            note("a click for the program");
            on_the_view(sel!(rightMouseDown:), NS_EVENT_TYPE_RIGHT_MOUSE_DOWN);
            note("a right click for the program");
            scroll(view, -1);
            note("a scroll for the program");
            self.check(
                "activity/a-person",
                attached.is_ok()
                    && used.len() == 9
                    && used.iter().all(|(_, times, _)| *times == 1)
                    && used.iter().filter(|(.., typed)| !typed.is_empty()).count() == 6,
                format!("what was done, how often it was told, what was typed: {used:?}"),
            );

            // Nobody is there. A program asks whatever it can think of, over
            // and over, and gets answers.
            desk.set_osc52("read-write");
            desk.take_activity();
            for _ in 0..20 {
                desk.feed_off_main(
                    id,
                    b"\x1b[6n\x1b[5n\x1b[c\x1b[>c\x1b[?2004$p\x1b]52;c;?\x07\x1b[?2026h\x1b[6n",
                    true,
                );
            }
            let answers = desk.take_input().concat().len();
            let asked = desk.take_activity();
            // The program hears of focus, and the windows change places.
            desk.manager.feed_output(id, b"\x1b[?1004h");
            for window in [elsewhere, here, 0, here] {
                make_key(window);
            }
            let reports = desk.take_input().concat().len();
            let windows = desk.take_activity();
            // What the app does with a terminal. It has seen for itself who
            // asked for it.
            let _ = desk.manager.paste_text(id, "by the app", &[]);
            desk.manager.focus(id);
            desk.manager.set_visible(id, false);
            desk.manager.set_visible(id, true);
            let resized = desk
                .manager
                .set_frame(id, rect(40.0, 40.0, 500.0, 300.0), true);
            desk.manager.clear(id);
            desk.manager.reset(id);
            let by_the_app = desk.take_input().concat().len();
            let app = desk.take_activity();
            self.check(
                "activity/nobody",
                answers > 400
                    && reports > 0
                    && by_the_app > 0
                    && resized.is_ok()
                    && (asked, windows, app) == (0, 0, 0),
                format!(
                    "{answers} bytes of answers: told {asked} times; {reports} of focus \
                     reports: {windows}; {by_the_app} by the app: {app}"
                ),
            );
            make_key(0);
            desk.manager.dispose_all();
            pump();
        }

        /// What a program gets for the questions it asks the terminal.
        fn replies(&mut self) {
            let desk = Desk::new();
            let id = desk.session();
            let shown = |messages: &[Vec<u8>]| -> Vec<String> {
                let text =
                    |message: &Vec<u8>| String::from_utf8_lossy(message).replace('\x1b', "^");
                messages.iter().map(text).collect()
            };

            // One write asks four things: what the terminal is, how it does,
            // where the cursor is, and whether bracketed paste is on.
            desk.feed_off_main(id, b"ab\x1b[c\x1b[5n\x1b[6n\x1b[?2004$p", false);
            let messages = shown(&desk.take_input());
            self.check(
                "replies/one-message",
                messages == ["^[?6c^[0n^[1;3R^[?2004;2$y"],
                format!("four questions in one piece of output: {messages:?}"),
            );

            // A program asks inside a frame of synchronized output and does
            // not close it: it waits for the reply. The frame's time is up
            // soon, and its questions are answered then and not with the
            // output that comes next.
            let pane = rect(40.0, 40.0, 640.0, 480.0);
            let attached = desk.manager.attach_to_window(id, self.window, pane, true);
            desk.clipboard.set("secret");
            desk.set_osc52("readWrite");
            let _ = desk.take_input();
            const ASKS: &[u8] = b"\x1b[?2026h\x1b[5n\x1b]52;c;?\x07\x1b[c";
            desk.feed_off_main(id, ASKS, false);
            let at_once = shown(&desk.take_input_so_far());
            for _ in 0..20 {
                pump();
            }
            let when_due = shown(&desk.take_input()).concat();
            desk.feed_off_main(id, b"x", false);
            let later = shown(&desk.take_input());
            self.check(
                "replies/open-frame",
                attached.is_ok()
                    && at_once.is_empty()
                    && when_due == "^[0n^]52;c;c2VjcmV0\u{7}^[?6c"
                    && later.is_empty(),
                format!(
                    "questions in a frame that stays open: answered at once {at_once:?}, a \
                     second later {when_due:?}, with the next output {later:?}"
                ),
            );

            // Nobody has to be looking: the program waits for its reply in a
            // hidden pane as well, and in a terminal that has no view. Nor
            // does it wait for the main thread, which a menu or a drag can
            // keep busy for long. Here it does nothing at all.
            let hidden = desk.session();
            let attached = desk
                .manager
                .attach_to_window(hidden, self.window, pane, false);
            let without_a_view = desk.session();
            desk.take_input();
            let mut waits = Vec::new();
            for (place, id) in [
                ("a pane that is shown", id),
                ("a hidden pane", hidden),
                ("no view", without_a_view),
            ] {
                let asked = Instant::now();
                // The frame begins in the read that ends the one before it.
                desk.feed_off_main(id, b"\x1b[?2026h\x1b[Hone", false);
                desk.feed_off_main(id, b"\x1b[?2026l\x1b[?2026h\x1b[5n", false);
                let replies = loop {
                    let replies = desk.take_input_so_far();
                    if !replies.is_empty() || asked.elapsed() > Duration::from_secs(1) {
                        break shown(&replies);
                    }
                    std::thread::sleep(Duration::from_millis(2));
                };
                waits.push((place, replies, asked.elapsed().as_millis()));
            }
            self.check(
                "replies/open-frame-nobody-sees",
                attached.is_ok()
                    && waits.iter().all(|(_, replies, after)| {
                        replies == &["^[0n"] && (150..400).contains(after)
                    }),
                format!("where, answered, after how many ms: {waits:?}"),
            );
            desk.manager.dispose_session(hidden);
            desk.manager.dispose_session(without_a_view);
            desk.take_input();

            // So are those in a frame that is cut short by a clear or a
            // reset. The program copied something before it read the
            // clipboard, and that is what it reads.
            const COPIES_AND_ASKS: &[u8] =
                b"\x1b[?2026h\x1b[5n\x1b]52;c;bWluZQ==\x07\x1b]52;c;?\x07\x1b[c";
            let mut cut_short = Vec::new();
            for way in ["clear", "reset", "the menu's clear"] {
                desk.clipboard.set("secret");
                desk.feed_off_main(id, COPIES_AND_ASKS, false);
                match way {
                    "clear" => desk.manager.clear(id),
                    "reset" => desk.manager.reset(id),
                    _ => self.menu_clear(),
                }
                let answered = shown(&desk.take_input_so_far()).concat();
                desk.feed_off_main(id, b"x", false);
                cut_short.push((way, answered, shown(&desk.take_input())));
            }
            self.check(
                "replies/frame-cut-short",
                cut_short.iter().all(|(_, answered, later)| {
                    answered == "^[0n^]52;c;bWluZQ==\u{7}^[?6c" && later.is_empty()
                }),
                format!(
                    "what cut the frame short, its answers, with the next output: {cut_short:?}"
                ),
            );

            // A prompt cuts it short as well, but the program that asked is
            // gone by then: a reply would be typed at the prompt.
            desk.feed_off_main(id, b"\x1b[?2026h\x1b[5n\x1b[c\x1b]133;D;0\x07", true);
            desk.feed_off_main(id, b"$ ", false);
            let typed = shown(&desk.take_input());
            let screen = desk.manager.recent_text(id, 200);
            self.check(
                "replies/frame-ended-by-a-prompt",
                typed.is_empty() && screen.ends_with("$"),
                format!("typed at the prompt: {typed:?}; the screen ends with {screen:?}"),
            );

            // The main thread lets go of frames while the output pump feeds
            // more: every reply keeps its turn. The column of each cursor
            // report tells which question it answers.
            let column_of = |n: usize| n % 61 + 1;
            let manager = Arc::clone(&desk.manager);
            let feeding = Arc::new(AtomicBool::new(true));
            let fed = Arc::clone(&feeding);
            let pump_thread = std::thread::spawn(move || {
                for n in 0..20_000usize {
                    let asks = format!("\x1b[?2026h\x1b[{}G\x1b[6n", column_of(n));
                    manager.feed_output(id, asks.as_bytes());
                    if n % 2 == 0 {
                        manager.feed_output(id, b"\x1b[?2026l");
                    }
                }
                fed.store(false, Ordering::SeqCst);
            });
            while feeding.load(Ordering::SeqCst) {
                desk.manager.clear(id);
            }
            pump_thread.join().expect("the feeding thread");
            desk.manager.clear(id);
            let columns: Vec<usize> = desk
                .take_replies()
                .iter()
                .filter_map(|reply| {
                    let text = String::from_utf8_lossy(reply);
                    let column = text.strip_suffix('R')?.rsplit(';').next()?;
                    column.parse().ok()
                })
                .collect();
            let swapped = columns
                .iter()
                .enumerate()
                .filter(|(n, column)| **column != column_of(*n))
                .count();
            self.check(
                "replies/two-threads",
                columns.len() == 20_000 && swapped == 0,
                format!(
                    "20000 questions, in frames that two threads let go of: {} replies, \
                     {swapped} out of their turn",
                    columns.len()
                ),
            );
            desk.manager.dispose_all();
            pump();
        }

        /// What a program may do with the clipboard through OSC 52: from the
        /// bytes it writes to what reaches the clipboard, the PTY and the app.
        fn osc52(&mut self) {
            use base64::Engine as _;
            let write = |selection: &str, payload: &[u8]| -> Vec<u8> {
                let encoded = base64::engine::general_purpose::STANDARD.encode(payload);
                format!("\x1b]52;{selection};{encoded}\x07").into_bytes()
            };
            let is_cursor_report =
                |bytes: &Vec<u8>| bytes.starts_with(b"\x1b[") && bytes.ends_with(b"R");
            // A cursor report is asked for before the clipboard and after it.
            const QUERY: &[u8] = b"\x1b[6n\x1b]52;c;?\x07\x1b[6n";
            let reads = |desk: &Desk| desk.clipboard.reads.load(Ordering::SeqCst);
            let writes = |desk: &Desk| desk.clipboard.writes.load(Ordering::SeqCst);
            let held = |desk: &Desk| desk.clipboard.text.lock().unwrap().clone();

            let desk = Desk::new();
            let id = desk.session();

            // As a new session is set: a program may write, not read.
            let text = "h\u{e9}llo \u{1f600}";
            desk.manager.feed_output(id, &write("c", text.as_bytes()));
            let told = desk.take_notices();
            self.check(
                "osc52/write",
                held(&desk).as_deref() == Some(text)
                    && writes(&desk) == 1
                    && told
                        == [ClipboardNotice::Written {
                            // The emoji is one character, as it is in what
                            // the xterm.js terminal says about a copy.
                            chars: 7,
                            bytes: 11,
                        }],
                format!(
                    "write of {text:?}: the clipboard holds {:?} after {} write(s); the app \
                     was told {told:?}",
                    held(&desk),
                    writes(&desk)
                ),
            );

            desk.manager
                .feed_output(id, &write("c", &vec![b'x'; 10 * 1000 * 1000]));
            let too_large = desk.take_notices();
            desk.manager
                .feed_output(id, &write("c", &vec![b'y'; 1024 * 1024]));
            let at_cap = desk.take_notices();
            let cap_text = held(&desk).map(|t| t.len());
            desk.clipboard.set("kept");
            desk.manager.feed_output(id, &write("p", b"primary"));
            desk.manager.feed_output(id, b"\x1b]52;c;\x07");
            let ignored = desk.take_notices();
            self.check(
                "osc52/write-cap",
                too_large == [ClipboardNotice::WriteTooLarge { bytes: 10_000_000 }]
                    && at_cap
                        == [ClipboardNotice::Written {
                            chars: 1024 * 1024,
                            bytes: 1024 * 1024,
                        }]
                    && cap_text == Some(1024 * 1024)
                    && ignored.is_empty()
                    && held(&desk).as_deref() == Some("kept")
                    && writes(&desk) == 2,
                format!(
                    "10 MB write -> {too_large:?}; 1 MiB write -> {at_cap:?}, the clipboard \
                     then held {cap_text:?} bytes; a write to the primary selection and an \
                     empty write -> {ignored:?}, the clipboard still holds {:?}; {} writes \
                     in all",
                    held(&desk),
                    writes(&desk)
                ),
            );

            desk.clipboard.set("secret");
            let (reads_before, _) = (reads(&desk), desk.take_replies());
            desk.feed_off_main(id, QUERY, false);
            let (written, told) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/read-refused",
                written.len() == 2
                    && written.iter().all(is_cursor_report)
                    && reads(&desk) == reads_before
                    && told == [ClipboardNotice::ReadRefused],
                format!(
                    "read under `write`: {} replies to the PTY, all cursor reports: {}; \
                     clipboard reads {}; the app was told {told:?}",
                    written.len(),
                    written.iter().all(is_cursor_report),
                    reads(&desk) - reads_before
                ),
            );

            desk.set_osc52("off");
            desk.manager.feed_output(id, &write("c", b"nope!"));
            desk.manager.feed_output(id, b"\x1b]52;c;?\x07");
            let (written, told) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/off",
                written.is_empty()
                    && reads(&desk) == reads_before
                    && held(&desk).as_deref() == Some("secret")
                    && told
                        == [
                            ClipboardNotice::WriteRefused { bytes: 5 },
                            ClipboardNotice::ReadRefused,
                        ],
                format!(
                    "under `off` a write and a read: written to the PTY {written:?}; the \
                     clipboard holds {:?}; the app was told {told:?}",
                    held(&desk)
                ),
            );

            // A value that is not one of the three is `write`.
            desk.set_osc52("everything");
            desk.manager.feed_output(id, b"\x1b]52;c;?\x07");
            let (written, told) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/unknown-setting",
                written.is_empty()
                    && reads(&desk) == reads_before
                    && told == [ClipboardNotice::ReadRefused],
                format!("read under an unknown setting: written {written:?}, told {told:?}"),
            );

            desk.set_osc52("readWrite");
            desk.feed_off_main(id, QUERY, false);
            let (written, told) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/read-allowed",
                written.len() == 3
                    && is_cursor_report(&written[0])
                    && written[1] == b"\x1b]52;c;c2VjcmV0\x07"
                    && is_cursor_report(&written[2])
                    && reads(&desk) == reads_before + 1
                    && told == [ClipboardNotice::Read { bytes: 6 }],
                format!(
                    "read under `readWrite`: {} replies, the second {:?}; clipboard reads \
                     {}; the app was told {told:?}",
                    written.len(),
                    written
                        .get(1)
                        .map(|reply| String::from_utf8_lossy(reply).into_owned()),
                    reads(&desk) - reads_before
                ),
            );

            desk.clipboard.set(&"z".repeat(1024 * 1024 + 1));
            desk.manager.feed_output(id, b"\x1b]52;c;?\x07");
            let (written, told) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/read-too-large",
                written == [b"\x1b]52;c;\x07".to_vec()]
                    && told
                        == [ClipboardNotice::ReadTooLarge {
                            bytes: 1024 * 1024 + 1,
                        }],
                format!(
                    "read of a clipboard of 1 MiB + 1: replies {:?}; the app was told {told:?}",
                    written
                        .iter()
                        .map(|reply| String::from_utf8_lossy(reply).into_owned())
                        .collect::<Vec<_>>()
                ),
            );

            // The reply is made on the main queue. A prompt that begins
            // first, or the setting being taken back first, cancels it.
            desk.clipboard.set("secret");
            let reads_before = reads(&desk);
            desk.feed_off_main(id, b"\x1b]52;c;?\x07\x1b]133;D;0\x07", true);
            let (after_prompt, told_prompt) = (desk.take_replies(), desk.take_notices());
            desk.feed_off_main(id, b"\x1b]52;c;?\x07", false);
            desk.set_osc52("write");
            let (after_change, told_change) = (desk.take_replies(), desk.take_notices());
            self.check(
                "osc52/read-overtaken",
                after_prompt.is_empty()
                    && told_prompt.is_empty()
                    && after_change.is_empty()
                    && told_change.is_empty()
                    && reads(&desk) == reads_before,
                format!(
                    "a read overtaken by a prompt: written {after_prompt:?}, told \
                     {told_prompt:?}; by the setting going back to `write`: written \
                     {after_change:?}, told {told_change:?}; clipboard reads {}",
                    reads(&desk) - reads_before
                ),
            );

            // A program can ask far faster than the main thread, which owns
            // the clipboard, carries it out. Of copies that wait in a row
            // only the newest is made, and a refusal is told once.
            let busy = desk.session();
            let writes_before = writes(&desk);
            desk.feed_all_off_main(
                busy,
                (0..2000)
                    .map(|n| write("c", format!("copy {n}").as_bytes()))
                    .collect(),
            );
            let told = desk.take_notices();
            self.check(
                "osc52/many-writes",
                writes(&desk) - writes_before == 1
                    && held(&desk).as_deref() == Some("copy 1999")
                    && told == [ClipboardNotice::Written { chars: 9, bytes: 9 }],
                format!(
                    "2000 copies while the main thread was busy: {} write(s), the clipboard \
                     holds {:?}, the app was told {} time(s)",
                    writes(&desk) - writes_before,
                    held(&desk),
                    told.len()
                ),
            );

            desk.feed_all_off_main(busy, vec![b"\x1b]52;c;?\x07".to_vec(); 2000]);
            let refused = desk.take_notices();
            self.check(
                "osc52/many-refused",
                refused == [ClipboardNotice::ReadRefused],
                format!(
                    "2000 refused reads: the app was told {} time(s), first {:?}",
                    refused.len(),
                    refused.first()
                ),
            );

            // Allowed reads: each answer can be as large as the clipboard, so
            // few wait at a time. The replies around them all go out.
            desk.set_osc52("readWrite");
            let reads_before = reads(&desk);
            let _ = desk.take_replies();
            desk.feed_all_off_main(busy, vec![QUERY.to_vec(); 2000]);
            let written = desk.take_replies();
            let reports = written.iter().filter(|w| is_cursor_report(w)).count();
            let answered = written.len() - reports;
            let _ = desk.take_notices();
            self.check(
                "osc52/many-reads",
                reports == 4000 && answered == 8 && reads(&desk) - reads_before == 8,
                format!(
                    "2000 allowed reads with 4000 cursor reports: {reports} reports, \
                     {answered} answers, {} reads of the clipboard",
                    reads(&desk) - reads_before
                ),
            );

            // A read gets what the program had put there before it asked.
            desk.feed_all_off_main(
                busy,
                vec![
                    write("c", b"first"),
                    b"\x1b]52;c;?\x07".to_vec(),
                    write("c", b"second"),
                ],
            );
            let written = desk.take_replies();
            let told = desk.take_notices();
            self.check(
                "osc52/copy-read-copy",
                written == [b"\x1b]52;c;Zmlyc3Q=\x07".to_vec()]
                    && held(&desk).as_deref() == Some("second")
                    && told.len() == 3,
                format!(
                    "copy `first`, read, copy `second`: answered {:?}, the clipboard holds \
                     {:?}, told {told:?}",
                    written
                        .iter()
                        .map(|reply| String::from_utf8_lossy(reply).into_owned())
                        .collect::<Vec<_>>(),
                    held(&desk)
                ),
            );
            desk.clipboard.set("secret");

            // So does one that asks in the same breath, which is how a script
            // finds out whether a terminal speaks OSC 52.
            let mut in_one = write("c", b"third");
            in_one.extend_from_slice(b"\x1b]52;c;?\x07");
            in_one.extend_from_slice(&write("c", b"fourth"));
            desk.feed_all_off_main(busy, vec![in_one]);
            let written = desk.take_replies();
            let _ = desk.take_notices();
            self.check(
                "osc52/copy-read-copy-in-one-write",
                written == [b"\x1b]52;c;dGhpcmQ=\x07".to_vec()]
                    && held(&desk).as_deref() == Some("fourth"),
                format!(
                    "the same in one write, `third` then `fourth`: answered {:?}, the \
                     clipboard holds {:?}",
                    written
                        .iter()
                        .map(|reply| String::from_utf8_lossy(reply).into_owned())
                        .collect::<Vec<_>>(),
                    held(&desk)
                ),
            );

            // Replies go out in the order they were asked for: a program asks
            // for the clipboard, then for a report every terminal answers, to
            // know that there is nothing more to wait for.
            desk.feed_all_off_main(busy, vec![b"\x1b]52;c;?\x07".to_vec(), b"\x1b[6n".to_vec()]);
            let written = desk.take_replies();
            let _ = desk.take_notices();
            self.check(
                "osc52/report-after-read",
                written.len() == 2
                    && written[0].starts_with(b"\x1b]52;c;")
                    && is_cursor_report(&written[1]),
                format!(
                    "a read, then a cursor report in a later write: {:?}",
                    written
                        .iter()
                        .map(|reply| String::from_utf8_lossy(reply).into_owned())
                        .collect::<Vec<_>>()
                ),
            );
            desk.clipboard.set("secret");

            // A copy the system does not carry out is not passed over in
            // silence: the user would paste something else without knowing.
            desk.clipboard.write_fails.store(true, Ordering::SeqCst);
            desk.feed_all_off_main(busy, vec![b"\x1b]52;c;bmV3\x07".to_vec()]);
            let told = desk.take_notices();
            desk.clipboard.write_fails.store(false, Ordering::SeqCst);
            self.check(
                "osc52/write-fails",
                told == [ClipboardNotice::WriteFailed { bytes: 3 }],
                format!("a copy of 3 bytes that the system refused: the app was told {told:?}"),
            );

            // An answer that fails holds up nothing: neither the replies that
            // wait for it nor those that come later.
            desk.clipboard.read_fails.store(true, Ordering::SeqCst);
            desk.feed_all_off_main(busy, vec![QUERY.to_vec(), b"\x1b[6n".to_vec()]);
            let waited = desk.take_replies();
            desk.clipboard.read_fails.store(false, Ordering::SeqCst);
            desk.manager.feed_output(busy, b"\x1b[6n");
            let later = desk.take_replies();
            let _ = desk.take_notices();
            self.check(
                "osc52/answer-fails",
                waited.len() == 3
                    && waited.iter().all(is_cursor_report)
                    && later.len() == 1
                    && later.iter().all(is_cursor_report),
                format!(
                    "reading the clipboard panicked: of 3 cursor reports {} came, and {} of 1 \
                     asked for later",
                    waited.len(),
                    later.len()
                ),
            );

            desk.manager.dispose_all();

            // A session takes the setting it is created with, at a desk where
            // none has been changed yet.
            let desk = Desk::new();
            desk.clipboard.set("secret");
            let closed = Uuid::now_v7();
            desk.manager.create_session(
                closed,
                80,
                24,
                NativeTerminalConfig {
                    osc52: "off".to_string(),
                    ..NativeTerminalConfig::default()
                },
            );
            desk.manager.feed_output(closed, &write("c", b"nope!"));
            let told = desk.take_notices();
            self.check(
                "osc52/created-off",
                told == [ClipboardNotice::WriteRefused { bytes: 5 }]
                    && held(&desk).as_deref() == Some("secret"),
                format!(
                    "a session created under `off`: a write -> {told:?}; the clipboard \
                     holds {:?}",
                    held(&desk)
                ),
            );
            desk.manager.dispose_all();
            pump();
        }

        /// A theme reaches every terminal there is, whether or not it has a
        /// view, and those that are made later.
        fn palette(&mut self) {
            const ASK: &[u8] = b"\x1b]11;?\x07";
            let background = |color: &str| {
                let mut palette = dark();
                palette.background = color.to_string();
                NativeTerminalConfig {
                    palette: Some(palette),
                    ..NativeTerminalConfig::default()
                }
            };
            let desk = Desk::new();
            let says = |id: Uuid| {
                desk.manager.feed_output(id, ASK);
                String::from_utf8_lossy(&desk.take_replies().concat())
                    .trim_start_matches("\x1b]11;rgb:")
                    .trim_end_matches('\x07')
                    .to_string()
            };
            let (shown, unseen) = (Uuid::now_v7(), Uuid::now_v7());
            for id in [shown, unseen] {
                desk.manager
                    .create_session(id, 80, 24, background("#fafafa"));
            }
            let pane = rect(0.0, 0.0, 400.0, 300.0);
            let attached = desk
                .manager
                .attach_to_window(shown, self.window, pane, true);
            let opened = [says(shown), says(unseen)];
            self.check(
                "palette/opened-with",
                attached.is_ok() && opened == ["fafa/fafa/fafa", "fafa/fafa/fafa"],
                format!("opened with #fafafa, programs are told {opened:?}"),
            );

            // A program's own color goes when the theme does, and stays when
            // another setting changes.
            desk.manager.feed_output(shown, b"\x1b]11;#123456\x07");
            let told = desk.manager.update_config(NativeTerminalConfig {
                font_size: 15.0,
                ..background("#fafafa")
            });
            let kept = says(shown);
            let changed = desk.manager.update_config(background("#223344"));
            let now = [says(shown), says(unseen)];
            self.check(
                "palette/changed",
                told.is_ok()
                    && changed.is_ok()
                    && kept == "1212/3434/5656"
                    && now == ["2222/3333/4444", "2222/3333/4444"],
                format!("a color of its own: {kept}; after a change to #223344: {now:?}"),
            );

            let refused = desk.manager.update_config(NativeTerminalConfig {
                osc52: "off".to_string(),
                ..background("url(x)")
            });
            let late = Uuid::now_v7();
            // It was asked for before the theme changed.
            desk.manager
                .create_session(late, 80, 24, background("#fafafa"));
            let after = [says(shown), says(late)];
            // What else was set holds: programs may not use the clipboard now.
            for id in [shown, late] {
                desk.manager.feed_output(id, b"\x1b]52;c;c2VjcmV0\x07");
            }
            pump();
            let copied = desk.clipboard.text.lock().unwrap().clone();
            self.check(
                "palette/refused",
                refused.is_err()
                    && after == ["2222/3333/4444", "2222/3333/4444"]
                    && copied.is_none(),
                format!(
                    "a color that is none: {refused:?}; then {after:?}; a program's copy with \
                     the clipboard set to off left {copied:?} there"
                ),
            );

            let odd = Desk::new();
            let id = Uuid::now_v7();
            odd.manager.create_session(id, 80, 24, background("red"));
            odd.manager.feed_output(id, ASK);
            let replies = odd.take_replies();
            self.check(
                "palette/opened-with-none",
                replies == [b"\x1b]11;rgb:0d0d/0d0d/0d0d\x07".to_vec()],
                "a terminal opens also when its colors cannot be read".to_string(),
            );
            desk.manager.dispose_all();
            odd.manager.dispose_all();
            pump();
        }

        /// Chooses Paste in the context menu of the view added last.
        fn menu_paste(&self) {
            let (view, nobody) = (self.last_view(), std::ptr::null_mut::<AnyObject>());
            if !view.is_null() {
                let _: () = unsafe { msg_send![view, tethraMenuPaste: nobody] };
            }
        }

        /// Chooses Clear there.
        fn menu_clear(&self) {
            let (view, nobody) = (self.last_view(), std::ptr::null_mut::<AnyObject>());
            if !view.is_null() {
                let _: () = unsafe { msg_send![view, tethraMenuClear: nobody] };
            }
        }
    }

    pub fn run() {
        if !terminal_metal::is_available() {
            println!("skipped: no Metal device");
            return;
        }
        if !has_window_server() {
            println!("skipped: no window server session");
            return;
        }
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: bool = msg_send![
                app,
                setActivationPolicy: NS_APPLICATION_ACTIVATION_POLICY_PROHIBITED
            ];
        }

        // Flags meant for the standard test harness are not names.
        let wanted: Vec<String> = std::env::args()
            .skip(1)
            .filter(|arg| !arg.starts_with('-'))
            .collect();
        let selected = |name: &str| wanted.is_empty() || wanted.iter().any(|w| name.contains(w));

        let mut probe = Probe::new();
        let mut groups = 0;
        if selected("frames") {
            probe.frames();
            groups += 1;
        }
        if selected("frame-guard") {
            probe.frame_guard();
            groups += 1;
        }
        if selected("short-pane") {
            probe.short_pane();
            groups += 1;
        }
        #[cfg(debug_assertions)]
        if selected("render-faults") {
            probe.render_faults();
            groups += 1;
        }
        if selected("containment") {
            probe.containment();
            groups += 1;
        }
        if selected("paste") {
            probe.paste();
            groups += 1;
        }
        if selected("replies") {
            probe.replies();
            groups += 1;
        }
        if selected("osc52") {
            probe.osc52();
            groups += 1;
        }
        if selected("palette") {
            probe.palette();
            groups += 1;
        }
        if selected("keyboard") {
            probe.keyboard();
            groups += 1;
        }
        if selected("activity") {
            probe.activity();
            groups += 1;
        }

        if groups == 0 {
            println!("view probe: no check is named like {wanted:?}");
        } else if probe.failures.is_empty() {
            println!("view probe: all checks passed");
        } else {
            println!(
                "view probe: {} failed: {:?}",
                probe.failures.len(),
                probe.failures
            );
            std::process::exit(1);
        }
    }
}
