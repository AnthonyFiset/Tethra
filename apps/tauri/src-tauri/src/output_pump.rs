//! Shared terminal output batching and backpressure for SSH and local PTYs.
//!
//! Raw bytes are forwarded unchanged. The shell's marks (OSC 133, 7 and 7701)
//! and attention signals (BEL / OSC 9 / OSC 777) are parsed in parallel and
//! emitted as structured events beside the stream. Waiting never comes from
//! output silence — only those explicit agent signals (same path as desktop
//! notifications).
//!
//! A mark's event is sent after every byte up to the end of the mark and
//! before any byte after it, and marks keep their order.
//!
//! Events are broadcast on the app event bus so any OS window can attach to a
//! session (multi-window presentation layer).

mod flow;

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use ssh_client_core::terminal::{
    AttentionKind, AttentionParser, MarkKey, Segment, ShellMark, ShellMarkParser, segment,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use terminal_metal::NativeTerminalManager;
use tokio::sync::mpsc;
use uuid::Uuid;

use self::flow::{Flow, Registration};
use crate::terminal_event::{TerminalEnd, TerminalEvent, TerminalEventEnvelope};
use crate::{AgentAttentionState, AppState, LocalSessions, Sessions, parse_uuid};

const FLUSH_INTERVAL: Duration = Duration::from_millis(6);
const MAX_CHUNK: usize = 64 * 1024;

fn encode_b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// Forwards one session's output until it ends.
///
/// `mark_key` is the key this session's shell integration was given, if it
/// was given one. Marks that carry it are trusted; without a key every mark
/// gets the legacy treatment (see [`ShellMarkParser`]).
///
/// The session can be acknowledged as soon as this returns, before the future
/// it returns has run.
pub fn forward_output(
    session_id: Uuid,
    receiver: mpsc::Receiver<Bytes>,
    mark_key: Option<MarkKey>,
    app: AppHandle,
    native: Arc<NativeTerminalManager>,
) -> impl Future<Output = ()> + Send {
    let sink = AppSink {
        app,
        native,
        session: session_id,
        session_id: session_id.to_string(),
    };
    forward(session_id, receiver, mark_key, sink)
}

/// The window that calls has dealt with `bytes` more of a session's output:
/// the bytes of its data events, decoded, as they were sent.
///
/// The first call, which may be one of 0 bytes, says that the window
/// acknowledges at all. From then on the pump takes no more output while more
/// than 4 MiB are unacknowledged, and goes on below 1 MiB; until then it takes
/// everything there is. More bytes than were sent stand for all of them, and a
/// session that is not there, or not any more, is no error.
#[tauri::command]
pub fn terminal_ack(window: WebviewWindow, session_id: String, bytes: u64) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    flow::acknowledge(session_id, window.label(), bytes);
    Ok(())
}

/// Moves a session's output to `sink` until it ends.
fn forward(
    session: Uuid,
    mut receiver: mpsc::Receiver<Bytes>,
    mark_key: Option<MarkKey>,
    mut sink: impl Sink + Send + Sync,
) -> impl Future<Output = ()> + Send {
    let mut pump = Pump::new(mark_key);
    let registration = Registration::new(session, Arc::clone(&pump.flow));
    async move {
        let _registration = registration;
        let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            if pump.flow.is_full() {
                // What was taken goes out, and no more is taken until the UI
                // has caught up. The session's channel fills up behind it.
                pump.flush_all(&mut sink);
                pump.flow.room(|window| sink.is_shown_in(window)).await;
            }
            tokio::select! {
                message = receiver.recv() => {
                    match message {
                        Some(data) => pump.push(&data, &mut sink),
                        None => {
                            pump.close(TerminalEnd::Closed, &mut sink);
                            break;
                        }
                    }
                }
                _ = ticker.tick(), if pump.has_pending() => pump.flush_one(&mut sink),
            }
        }
    }
}

/// Where one session's output goes.
trait Sink {
    /// Whether the native engine draws this session.
    fn is_native(&self) -> bool;
    /// Raw bytes for the native engine.
    fn feed_native(&mut self, data: &[u8]);
    /// A mark for the native engine, which has been fed every byte before it
    /// and none after it.
    fn native_mark(&mut self, mark: &ShellMark);
    /// One event for the UI.
    fn emit(&mut self, event: TerminalEvent);
    /// Whether the session is still open and `window` there to show it.
    /// Without either nobody acknowledges its output. `None`: nobody can say
    /// now.
    fn is_shown_in(&self, window: &str) -> Option<bool>;
}

/// The app's event bus and the native engine.
struct AppSink {
    app: AppHandle,
    native: Arc<NativeTerminalManager>,
    session: Uuid,
    session_id: String,
}

impl Sink for AppSink {
    fn is_native(&self) -> bool {
        self.native.has_session(self.session)
    }

    fn feed_native(&mut self, data: &[u8]) {
        self.native.feed_output(self.session, data);
    }

    fn native_mark(&mut self, mark: &ShellMark) {
        on_shell_mark(&self.native, self.session, mark);
    }

    fn emit(&mut self, event: TerminalEvent) {
        let _ = self.app.emit(
            "terminal-event",
            TerminalEventEnvelope {
                session_id: self.session_id.clone(),
                event,
            },
        );
    }

    fn is_shown_in(&self, window: &str) -> Option<bool> {
        if self.app.get_webview_window(window).is_none() {
            return Some(false);
        }
        let state = self.app.state::<AppState>();
        is_open(self.session, &state.sessions, &state.local_sessions)
    }
}

/// What the native engine does at a mark of the shell. This is the one place
/// to tell it, so it needs no parser of its own for marks.
///
/// It is called for every mark of a session the engine draws, in the order of
/// the output:
///
/// - right after [`NativeTerminalManager::feed_output`] got the bytes up to
///   the end of the mark, and before it gets any byte after them. The cursor
///   and the modes are those the shell printed the mark with, unless the
///   engine holds a synchronized frame back;
/// - before the UI hears of the mark;
/// - with nothing but verified marks from the first one on that carries the
///   session's key (see [`ShellMarkParser`]).
///
/// All the engine can be told today is that the shell is back at a prompt. It
/// reads the working directory and the branch from the bytes itself, for
/// display only: any program can print those.
fn on_shell_mark(native: &NativeTerminalManager, session: Uuid, mark: &ShellMark) {
    if back_at_a_prompt(mark) {
        native.recover_at_prompt_boundary(session);
    }
}

/// Whether the app still has the session. Whoever closes one takes it out of
/// its table first and waits for its end after that. `None`: the session may
/// be in a table that is in use.
fn is_open(session: Uuid, remote: &Sessions, local: &LocalSessions) -> Option<bool> {
    let remote = remote.try_lock().map(|table| table.contains_key(&session));
    let local = local.try_lock().map(|table| table.contains_key(&session));
    match (remote, local) {
        (Ok(true), _) | (_, Ok(true)) => Some(true),
        (Ok(false), Ok(false)) => Some(false),
        _ => None,
    }
}

/// One session's output on its way to the UI: what was read and not yet
/// sent, and the parsers that watch the stream.
struct Pump {
    pending: Vec<u8>,
    marks: ShellMarkParser,
    attention: AttentionParser,
    flow: Arc<Flow>,
}

impl Pump {
    fn new(mark_key: Option<MarkKey>) -> Self {
        Self {
            pending: Vec::with_capacity(MAX_CHUNK),
            marks: ShellMarkParser::with_key(mark_key),
            attention: AttentionParser::new(),
            flow: Arc::default(),
        }
    }

    fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// One chunk read from the session.
    fn push(&mut self, data: &[u8], sink: &mut impl Sink) {
        // Native Metal path: raw PTY bytes go straight into the Rust VT
        // engine (no base64 / JSON / WKWebView hops). WebView xterm.js path:
        // they wait here for the next flush.
        let native = sink.is_native();
        for part in segment(&mut self.marks, data) {
            match part {
                Segment::Data(range) if native => sink.feed_native(&data[range]),
                Segment::Data(range) => {
                    self.pending.extend_from_slice(&data[range]);
                }
                Segment::Mark(mark) => {
                    // Everything that came before the mark goes out before
                    // its event, however much is waiting, so the UI applies
                    // the event at the right place.
                    self.flush_all(sink);
                    if native {
                        sink.native_mark(&mark);
                    }
                    sink.emit(mark.into());
                }
            }
        }
        // Less than a chunk is left to wait for the tick, however much came.
        while self.pending.len() >= MAX_CHUNK {
            self.flush_one(sink);
        }

        for mut signal in self.attention.push(data) {
            if let AttentionKind::Notify { message } = &mut signal {
                // Only the text is withheld: the program did ask for attention.
                message.take_if(|text| self.marks.shows_key(text));
            }
            sink.emit(attention_event(signal));
        }
    }

    /// The session ended: send what is left, then say so.
    fn close(&mut self, end: TerminalEnd, sink: &mut impl Sink) {
        self.flush_all(sink);
        sink.emit(TerminalEvent::Closed { end });
    }

    /// Sends everything that is pending, a chunk at a time.
    fn flush_all(&mut self, sink: &mut impl Sink) {
        while !self.pending.is_empty() {
            self.flush_one(sink);
        }
    }

    /// Sends up to one chunk of what is pending.
    fn flush_one(&mut self, sink: &mut impl Sink) {
        let split = self.pending.len().min(MAX_CHUNK);
        let remainder = self.pending.split_off(split);
        let data = std::mem::replace(&mut self.pending, remainder);
        self.flow.sending(data.len());
        sink.emit(TerminalEvent::Data {
            data: encode_b64(&data),
            dropped: false,
        });
    }
}

/// A command ended or a prompt starts: whatever a program left behind (an
/// alternate screen, say) is over.
fn back_at_a_prompt(mark: &ShellMark) -> bool {
    matches!(
        mark,
        ShellMark::CommandEnd { .. } | ShellMark::PromptStart { .. }
    )
}

fn attention_event(signal: AttentionKind) -> TerminalEvent {
    match signal {
        AttentionKind::Bell => TerminalEvent::Attention {
            state: AgentAttentionState::Waiting,
            message: None,
            source: "bel".into(),
        },
        AttentionKind::Notify { message } => TerminalEvent::Attention {
            state: AgentAttentionState::Waiting,
            message,
            source: "osc".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    /// A sink that keeps what it is given, in order.
    #[derive(Default)]
    struct Recorder {
        native: bool,
        /// The output handed on so far: to the UI in data events, or to the
        /// native engine.
        output: Vec<u8>,
        /// The size of each data event.
        data_events: Vec<usize>,
        /// Every other event, with how much output had been handed on before
        /// it.
        events: Vec<(usize, serde_json::Value)>,
        /// Every mark the native engine was given, with how much output it
        /// had been fed before.
        native_marks: Vec<(usize, ShellMark)>,
        /// How many marks the UI was told of.
        ui_marks: usize,
    }

    impl Recorder {
        fn native() -> Self {
            Self {
                native: true,
                ..Self::default()
            }
        }

        /// The events read from marks, without the attention signals.
        fn marks(&self) -> Vec<(usize, serde_json::Value)> {
            self.events
                .iter()
                .filter(|(_, event)| event["kind"] != "attention")
                .cloned()
                .collect()
        }

        /// The block events as `(output before the event, phase)`.
        fn phases(&self) -> Vec<(usize, String)> {
            self.events
                .iter()
                .filter(|(_, event)| event["kind"] == "block")
                .map(|(at, event)| (*at, event["phase"].as_str().unwrap().to_string()))
                .collect()
        }
    }

    impl Sink for Recorder {
        fn is_native(&self) -> bool {
            self.native
        }

        fn feed_native(&mut self, data: &[u8]) {
            assert!(!data.is_empty(), "the engine is not woken for nothing");
            self.output.extend_from_slice(data);
        }

        fn native_mark(&mut self, mark: &ShellMark) {
            self.native_marks.push((self.output.len(), mark.clone()));
        }

        fn emit(&mut self, event: TerminalEvent) {
            use base64::Engine;
            let event = serde_json::to_value(&event).unwrap();
            if event["kind"] == "data" {
                let data = base64::engine::general_purpose::STANDARD
                    .decode(event["data"].as_str().unwrap())
                    .unwrap();
                assert!(!data.is_empty(), "no empty data event");
                assert!(data.len() <= MAX_CHUNK);
                assert_eq!(event["dropped"], false, "no output is dropped");
                self.data_events.push(data.len());
                self.output.extend_from_slice(&data);
            } else {
                if !["attention", "closed"].contains(&event["kind"].as_str().unwrap()) {
                    self.ui_marks += 1;
                    if self.native {
                        assert_eq!(
                            self.native_marks.len(),
                            self.ui_marks,
                            "the engine is told of a mark before the UI"
                        );
                    }
                }
                self.events.push((self.output.len(), event));
            }
        }

        fn is_shown_in(&self, _window: &str) -> Option<bool> {
            Some(true)
        }
    }

    const COMMAND_END: &[u8] = b"\x1b]133;D;0\x07";

    #[test]
    fn a_mark_never_overtakes_the_output_before_it() {
        // 40 KiB are waiting for the next tick when a read brings 30 KiB more
        // and then a mark: more than one data event comes before the mark.
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(&vec![b'a'; 40 * 1024], &mut ui);
        assert!(ui.output.is_empty(), "nothing is sent before the tick");

        let mut read = vec![b'b'; 30 * 1024];
        read.extend_from_slice(COMMAND_END);
        let mark_end = 40 * 1024 + read.len();
        read.extend_from_slice(b"after");
        pump.push(&read, &mut ui);

        assert_eq!(ui.phases(), [(mark_end, "commandEnd".to_string())]);
        assert_eq!(ui.data_events, [MAX_CHUNK, mark_end - MAX_CHUNK]);
        assert!(ui.output.ends_with(COMMAND_END));

        // What follows the mark waits for the tick, as any output does.
        pump.flush_one(&mut ui);
        assert!(ui.output.ends_with(b"after"));
        assert_eq!(ui.output.len(), mark_end + 5);
    }

    #[test]
    fn a_mark_comes_after_all_of_a_large_read() {
        let mut read = vec![b'x'; 300 * 1024];
        read.extend_from_slice(COMMAND_END);
        read.extend_from_slice(b"\x1b]133;A\x07");
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(&read, &mut ui);

        let end = 300 * 1024 + COMMAND_END.len();
        assert_eq!(
            ui.phases(),
            [
                (end, "commandEnd".to_string()),
                (read.len(), "promptStart".to_string()),
            ]
        );
        // Four full data events and the rest before the first mark, then the
        // second mark's own bytes.
        assert_eq!(
            ui.data_events,
            [
                MAX_CHUNK,
                MAX_CHUNK,
                MAX_CHUNK,
                MAX_CHUNK,
                end - 4 * MAX_CHUNK,
                read.len() - end,
            ]
        );
        assert_eq!(ui.output, read);
    }

    #[test]
    fn the_end_of_a_session_comes_after_its_last_output() {
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(&vec![b'z'; 100 * 1024], &mut ui);
        pump.push(b"bye", &mut ui);
        assert!(pump.has_pending());
        pump.close(TerminalEnd::Closed, &mut ui);
        assert!(!pump.has_pending());
        assert_eq!(
            ui.events,
            [(
                100 * 1024 + 3,
                serde_json::json!({"kind": "closed", "end": {"kind": "closed"}})
            )]
        );
        assert!(ui.output.ends_with(b"zbye"));
    }

    #[test]
    fn the_end_of_a_session_sends_every_chunk_that_waits() {
        // One read of several chunks: the full ones go out at once, the rest
        // waits for a tick that never comes because the session ends.
        let read = vec![b'q'; 300 * 1024];
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(&read, &mut ui);
        assert_eq!(ui.data_events, [MAX_CHUNK; 4]);

        pump.close(TerminalEnd::Closed, &mut ui);
        assert!(!pump.has_pending());
        assert_eq!(ui.output, read);
        assert_eq!(ui.data_events.len(), 5);
        assert_eq!(ui.events.len(), 1);
        assert_eq!(ui.events[0].0, read.len(), "the end comes last");
    }

    #[test]
    fn output_is_batched_until_the_tick_or_a_full_chunk() {
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(b"one", &mut ui);
        pump.push(b"two", &mut ui);
        assert!(ui.data_events.is_empty());
        pump.flush_one(&mut ui);
        assert_eq!(ui.data_events, [6]);
        assert!(!pump.has_pending());

        // A full chunk does not wait for the tick.
        pump.push(&vec![b'x'; MAX_CHUNK + 10], &mut ui);
        assert_eq!(ui.data_events, [6, MAX_CHUNK]);
        assert!(pump.has_pending());
    }

    #[test]
    fn a_read_of_any_size_goes_out_whole() {
        let line = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd\r\n";
        for size in [
            MAX_CHUNK - 1,
            MAX_CHUNK,
            MAX_CHUNK + 1,
            3 * MAX_CHUNK,
            50 * MAX_CHUNK + 7,
        ] {
            let mut read = line.repeat(size / line.len() + 1);
            read.truncate(size);
            let mut pump = Pump::new(None);
            let mut ui = Recorder::default();
            pump.push(&read, &mut ui);
            // Full chunks go out at once. Less than one waits for the tick.
            assert_eq!(ui.data_events, vec![MAX_CHUNK; size / MAX_CHUNK]);
            assert_eq!(pump.pending.len(), size % MAX_CHUNK);

            // With marks behind it all of it goes out, and each mark comes
            // right after its own bytes.
            let end = read.len() + COMMAND_END.len();
            read.extend_from_slice(COMMAND_END);
            read.extend_from_slice(b"\x1b]133;A\x07$ ");
            let mut pump = Pump::new(None);
            let mut ui = Recorder::default();
            pump.push(&read, &mut ui);
            pump.close(TerminalEnd::Closed, &mut ui);
            assert!(ui.output == read, "{size} bytes do not arrive as sent");
            assert_eq!(
                ui.phases(),
                [
                    (end, "commandEnd".to_string()),
                    (read.len() - 2, "promptStart".to_string()),
                ]
            );
        }
    }

    #[test]
    fn the_native_engine_is_fed_directly_and_told_each_mark_in_place() {
        let mut read = b"out".to_vec();
        read.extend_from_slice(COMMAND_END);
        read.extend_from_slice(b"\x1b]7;file://h/srv\x07\x1b]133;G;main\x07\x1b]133;A\x07$ ");
        let mut pump = Pump::new(None);
        let mut engine = Recorder::native();
        pump.push(&read, &mut engine);

        assert!(engine.data_events.is_empty(), "nothing goes through the UI");
        assert!(!pump.has_pending());
        assert_eq!(engine.output, read);
        let at = |needle: &[u8]| {
            read.windows(needle.len())
                .position(|window| window == needle)
                .unwrap()
                + needle.len()
        };
        assert_eq!(
            engine.native_marks,
            [
                (
                    at(COMMAND_END),
                    ShellMark::CommandEnd { exit_code: Some(0) }
                ),
                (
                    at(b"/srv\x07"),
                    ShellMark::Cwd {
                        host: "h".into(),
                        path: "/srv".into(),
                        verified: false,
                    }
                ),
                (
                    at(b"main\x07"),
                    ShellMark::Branch {
                        name: Some("main".into()),
                        detached: false,
                        verified: false,
                    }
                ),
                (
                    at(b"133;A\x07"),
                    ShellMark::PromptStart { integration: None }
                ),
            ]
        );
        // The UI gets the same events at the same places.
        let places: Vec<usize> = engine.marks().iter().map(|(at, _)| *at).collect();
        let told: Vec<usize> = engine.native_marks.iter().map(|(at, _)| *at).collect();
        assert_eq!(places, told);
        assert_eq!(engine.marks()[1].1["kind"], "cwd");
    }

    #[test]
    fn what_the_native_engine_draws_needs_no_acknowledgement() {
        let session = Uuid::now_v7();
        let mut pump = Pump::new(None);
        let _registration = Registration::new(session, Arc::clone(&pump.flow));
        flow::acknowledge(session, "main", 0);
        let output = vec![b'x'; 5 * 1024 * 1024];
        pump.push(&output, &mut Recorder::native());
        assert!(!pump.flow.is_full(), "no window is sent this");
        pump.push(&output, &mut Recorder::default());
        assert!(pump.flow.is_full());
    }

    #[test]
    fn only_a_prompt_boundary_makes_the_native_engine_recover() {
        assert!(back_at_a_prompt(&ShellMark::CommandEnd { exit_code: None }));
        assert!(back_at_a_prompt(&ShellMark::PromptStart {
            integration: None
        }));
        for mark in [
            ShellMark::CommandStart,
            ShellMark::OutputStart { command: None },
            ShellMark::Cwd {
                host: String::new(),
                path: "/".into(),
                verified: true,
            },
            ShellMark::Branch {
                name: None,
                detached: false,
                verified: true,
            },
            ShellMark::LineReport { body: "L".into() },
        ] {
            assert!(!back_at_a_prompt(&mark), "{mark:?}");
        }
    }

    /// A session of the native engine itself, with no window to draw in.
    #[cfg(target_os = "macos")]
    struct Engine {
        native: Arc<NativeTerminalManager>,
        session: Uuid,
    }

    #[cfg(target_os = "macos")]
    impl Engine {
        fn open(native: &Arc<NativeTerminalManager>) -> Self {
            let session = Uuid::now_v7();
            native.create_session(session, 40, 10, Default::default());
            Self {
                native: Arc::clone(native),
                session,
            }
        }

        /// What its screen shows.
        fn text(&self) -> String {
            self.native.recent_text(self.session, 10)
        }
    }

    #[cfg(target_os = "macos")]
    impl Sink for Engine {
        fn is_native(&self) -> bool {
            self.native.has_session(self.session)
        }

        fn feed_native(&mut self, data: &[u8]) {
            self.native.feed_output(self.session, data);
        }

        fn native_mark(&mut self, mark: &ShellMark) {
            on_shell_mark(&self.native, self.session, mark);
        }

        fn emit(&mut self, event: TerminalEvent) {
            assert!(
                !matches!(event, TerminalEvent::Data { .. }),
                "the engine draws this session"
            );
        }

        fn is_shown_in(&self, _window: &str) -> Option<bool> {
            Some(true)
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_engine_is_ready_for_the_prompt_before_it_gets_it() {
        // What programs that were stopped leave behind: the alternate screen,
        // or a frame that says it goes on. The prompt comes in the same read.
        let native = NativeTerminalManager::new(|_| {});
        for (left, shown) in [
            ("\x1b[?1049h\x1b[?25lgone", "one\n$ two"),
            ("\x1b[?2026hlast\r\n", "one\nlast\n$ two"),
        ] {
            let stream = format!("one\r\n{left}\x1b]133;D;0\x07\x1b]133;A\x1b\\$ two");
            for cut in 0..=stream.len() {
                let mut pump = Pump::new(None);
                let mut engine = Engine::open(&native);
                let (first, second) = stream.as_bytes().split_at(cut);
                pump.push(first, &mut engine);
                pump.push(second, &mut engine);
                assert_eq!(engine.text(), shown, "{stream:?}, cut at {cut}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn no_other_mark_ends_what_is_on_the_engines_screen() {
        let native = NativeTerminalManager::new(|_| {});
        for (mark, shown) in [
            ("133;A", "normal"),
            ("133;D;0", "normal"),
            ("133;D", "normal"),
            ("133;B", "full screen"),
            ("133;C", "full screen"),
            ("133;G;main", "full screen"),
            ("7;file://h/srv", "full screen"),
            ("7701;L", "full screen"),
            ("0;a title", "full screen"),
        ] {
            let mut pump = Pump::new(None);
            let mut engine = Engine::open(&native);
            let stream = format!("normal\x1b[?1049h\x1b[Hfull screen\x1b]{mark}\x07");
            pump.push(stream.as_bytes(), &mut engine);
            assert_eq!(engine.text(), shown, "{mark}");
        }
    }

    #[test]
    fn attention_signals_are_still_reported() {
        let mut pump = Pump::new(None);
        let mut ui = Recorder::default();
        pump.push(b"ding\x07 \x1b]9;Need input\x07", &mut ui);
        let kinds: Vec<(&str, &str)> = ui
            .events
            .iter()
            .map(|(_, event)| {
                (
                    event["kind"].as_str().unwrap(),
                    event["source"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(kinds, [("attention", "bel"), ("attention", "osc")]);
        assert_eq!(ui.events[1].1["message"], "Need input");
        assert!(ui.marks().is_empty());
    }

    #[test]
    fn a_long_mark_is_a_mark_and_no_bell() {
        // The BEL that ends a command mark ends it, however long the command
        // line in it is. Read as a bell it would say that the program that is
        // just starting waits for an answer.
        for length in [100, 500, 4000] {
            let mut read = b"\x1b]133;C;cmdline_url=".to_vec();
            read.extend(std::iter::repeat_n(b'a', length));
            read.push(0x07);
            let mut pump = Pump::new(None);
            let mut ui = Recorder::default();
            pump.push(&read, &mut ui);
            let kinds: Vec<&str> = ui
                .events
                .iter()
                .map(|(_, event)| event["kind"].as_str().unwrap())
                .collect();
            assert_eq!(kinds, ["block"], "{length} characters of command line");
        }
    }

    // The shared vector file: what the pump emits for each stream, and where.

    const VECTORS: &str =
        include_str!("../../../../crates/core/tests/data/shell_marks_vectors.json");

    struct Vector {
        name: String,
        keyed: bool,
        bytes: Vec<u8>,
        reads: Option<Vec<usize>>,
        events: Vec<(usize, serde_json::Value)>,
    }

    fn vectors() -> (String, Vec<Vector>) {
        let file: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        let vectors = file["vectors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|vector| Vector {
                name: vector["name"].as_str().unwrap().to_string(),
                keyed: vector["keyed"].as_bool().unwrap(),
                bytes: vector["bytes"]
                    .as_str()
                    .unwrap()
                    .chars()
                    .map(|c| u8::try_from(u32::from(c)).expect("one byte per character"))
                    .collect(),
                reads: vector["reads"].as_array().map(|reads| {
                    reads
                        .iter()
                        .map(|read| read.as_u64().unwrap() as usize)
                        .collect()
                }),
                events: vector["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|e| (e["at"].as_u64().unwrap() as usize, e["event"].clone()))
                    .collect(),
            })
            .collect();
        (file["key"].as_str().unwrap().to_string(), vectors)
    }

    fn pump_for(keyed: bool, key: &str) -> Pump {
        Pump::new(keyed.then(|| MarkKey::from_hex(key).expect("the file's key is a key")))
    }

    /// Cuts `bytes` into reads of the given lengths.
    fn cut<'a>(bytes: &'a [u8], lengths: &[usize]) -> Vec<&'a [u8]> {
        let mut rest = bytes;
        let mut reads = Vec::new();
        for length in lengths {
            let (read, tail) = rest.split_at(*length);
            reads.push(read);
            rest = tail;
        }
        assert!(rest.is_empty(), "the reads cover the stream");
        reads
    }

    #[test]
    fn the_pump_emits_what_the_vector_file_says() {
        let (key, vectors) = vectors();
        assert!(vectors.len() > 100, "{}", vectors.len());
        let mut events = 0;
        for vector in &vectors {
            let name = &vector.name;
            let bytes = &vector.bytes[..];
            let mut ways = vec![vec![bytes], bytes.chunks(1).collect()];
            if let Some(reads) = &vector.reads {
                ways.push(cut(bytes, reads));
            }
            for reads in ways {
                for native in [false, true] {
                    let mut pump = pump_for(vector.keyed, &key);
                    let mut sink = Recorder {
                        native,
                        ..Recorder::default()
                    };
                    for read in &reads {
                        pump.push(read, &mut sink);
                    }
                    pump.close(TerminalEnd::Closed, &mut sink);
                    let (_, closed) = sink.events.pop().expect("the session closes");
                    assert_eq!(closed["kind"], "closed", "{name}");

                    assert_eq!(
                        sink.output, bytes,
                        "{name}: the output is handed on unchanged"
                    );
                    assert_eq!(sink.marks(), vector.events, "{name}");
                    assert_eq!(
                        sink.native_marks.len(),
                        if native { vector.events.len() } else { 0 }
                    );
                    for ((told, _), (at, _)) in sink.native_marks.iter().zip(&vector.events) {
                        assert_eq!(told, at, "{name}: the engine is told at the same place");
                    }
                    events += vector.events.len();
                }
            }
        }
        assert!(events > 1000, "{events}");
    }

    #[test]
    fn no_event_carries_the_key() {
        let (key, vectors) = vectors();
        let mut keyed_events = 0;
        for vector in vectors.iter().filter(|vector| vector.keyed) {
            let mut pump = pump_for(true, &key);
            let mut ui = Recorder::default();
            pump.push(&vector.bytes, &mut ui);
            pump.close(TerminalEnd::Closed, &mut ui);
            for (_, event) in &ui.events {
                assert!(
                    !event.to_string().contains(&key),
                    "{}: {event}",
                    vector.name
                );
                keyed_events += 1;
            }
        }
        assert!(keyed_events > 100, "{keyed_events}");
    }

    #[test]
    fn no_event_carries_the_key_wherever_other_bytes_land() {
        // One write to a terminal is not atomic. A string that another
        // program leaves open inside what the hook writes goes on to the end
        // of the hook's mark, and that is where the key is.
        let (key, _) = vectors();
        let halves = key.split_at(key.len() / 2);
        let mark = |content: &str| format!("\x1b]133;{content};k={key}\x07");
        let prompt = format!(
            "\x1b]7;file://web1/srv/app\x07{}{}$ {}",
            mark("G;main;cwd=file://web1/srv/app"),
            mark("A;v=2;sh=zsh;bp=1"),
            mark("B"),
        );
        let mut without_text = 0;
        // The first prompt of a session, and one after a command.
        for earlier in [String::new(), mark("D;0")] {
            for opening in ["7;file://x/", "7;file://", "133;G;", "9;", "777;notify;x;"] {
                for at in 0..=prompt.len() {
                    let (head, tail) = prompt.split_at(at);
                    let stream = format!("{earlier}{head}\x07\x1b]{opening}{tail}");
                    let mut pump = pump_for(true, &key);
                    let mut ui = Recorder::default();
                    pump.push(stream.as_bytes(), &mut ui);
                    for (_, event) in &ui.events {
                        let shown = event.to_string();
                        assert!(
                            !shown.contains(halves.0) && !shown.contains(halves.1),
                            "{opening} at {at}: {shown}"
                        );
                        without_text +=
                            usize::from(event["source"] == "osc" && event["message"].is_null());
                    }
                }
            }
        }
        assert!(
            without_text > 100,
            "the signal itself is kept: {without_text}"
        );
    }

    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    /// A long stream made of the vector file's streams, in random order, with
    /// stretches of plain and of random output between them.
    fn random_stream(rng: &mut Rng, vectors: &[Vector]) -> Vec<u8> {
        let mut stream = Vec::new();
        for _ in 0..1 + rng.below(24) {
            match rng.below(8) {
                0 => {
                    let length = rng.below(150 * 1024);
                    stream.extend(std::iter::repeat_n(b'.', length));
                }
                1 => {
                    for _ in 0..rng.below(4096) {
                        stream.push(rng.next() as u8);
                    }
                }
                _ => stream.extend_from_slice(&vectors[rng.below(vectors.len())].bytes),
            }
        }
        stream
    }

    #[test]
    fn any_chunking_gives_the_same_output_and_the_same_events_in_place() {
        let (key, vectors) = vectors();
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let (mut marks_seen, mut large) = (0, 0);
        for round in 0..300 {
            let stream = random_stream(&mut rng, &vectors);
            let keyed = round % 2 == 0;

            // What the marks are and where, from one pass over the stream.
            let mut parser = ShellMarkParser::with_key(
                keyed.then(|| MarkKey::from_hex(&key).expect("the file's key is a key")),
            );
            let want: Vec<(usize, serde_json::Value)> = parser
                .push_indexed(&stream)
                .into_iter()
                .map(|(at, mark)| (at, serde_json::to_value(TerminalEvent::from(mark)).unwrap()))
                .collect();
            marks_seen += want.len();

            for native in [false, true] {
                let mut pump = pump_for(keyed, &key);
                let mut sink = Recorder {
                    native,
                    ..Recorder::default()
                };
                let mut rest = &stream[..];
                while !rest.is_empty() {
                    let longest = [1, 7, 300, 4096, MAX_CHUNK, 3 * MAX_CHUNK][rng.below(6)];
                    let (read, tail) = rest.split_at(rng.below(longest + 1).min(rest.len()));
                    rest = tail;
                    large += usize::from(pump.pending.len() + read.len() > MAX_CHUNK);
                    pump.push(read, &mut sink);
                    // The tick comes at any time.
                    if pump.has_pending() && rng.below(3) == 0 {
                        pump.flush_one(&mut sink);
                    }
                }
                pump.close(TerminalEnd::Closed, &mut sink);
                sink.events.pop();

                assert!(sink.output == stream, "round {round}: the output changed");
                assert_eq!(sink.marks(), want, "round {round}");
                assert_eq!(sink.native_marks.len(), if native { want.len() } else { 0 });
            }
        }
        assert!(marks_seen > 5000, "{marks_seen}");
        assert!(large > 200, "{large}");
    }

    // The loop as the app runs it: output comes through a channel, and the
    // clock decides what goes out together.

    /// The UI, as a channel that says when each event was sent.
    struct Ui(mpsc::UnboundedSender<(Instant, TerminalEvent)>);

    impl Sink for Ui {
        fn is_native(&self) -> bool {
            false
        }

        fn feed_native(&mut self, _data: &[u8]) {
            unreachable!("the UI draws this session")
        }

        fn native_mark(&mut self, _mark: &ShellMark) {
            unreachable!("the UI draws this session")
        }

        fn emit(&mut self, event: TerminalEvent) {
            let _ = self.0.send((Instant::now(), event));
        }

        fn is_shown_in(&self, _window: &str) -> Option<bool> {
            Some(true)
        }
    }

    /// A session whose output the test sends, and what the UI gets of it.
    struct Session {
        output: Option<mpsc::Sender<Bytes>>,
        events: mpsc::UnboundedReceiver<(Instant, TerminalEvent)>,
    }

    impl Session {
        fn new(mark_key: Option<MarkKey>) -> Self {
            let (output, receiver) = mpsc::channel(128);
            let (sender, events) = mpsc::unbounded_channel();
            tokio::spawn(forward(Uuid::now_v7(), receiver, mark_key, Ui(sender)));
            Self {
                output: Some(output),
                events,
            }
        }

        async fn print(&self, read: &[u8]) {
            let output = self.output.as_ref().expect("the session goes on");
            output.send(Bytes::copy_from_slice(read)).await.unwrap();
        }

        /// The next event. `None` when there will be none.
        async fn next(&mut self) -> Option<(Instant, TerminalEvent)> {
            let event = tokio::time::timeout(Duration::from_secs(20), self.events.recv());
            event.await.expect("no event comes")
        }

        /// Ends the session and collects everything the UI gets of it.
        async fn end(mut self) -> Recorder {
            self.output = None;
            let mut ui = Recorder::default();
            while let Some((_, event)) = self.next().await {
                ui.emit(event);
            }
            ui
        }
    }

    #[tokio::test]
    async fn what_comes_after_a_pause_goes_out_at_once() {
        // A key is echoed without a wait for the next tick, and without more
        // output behind it. The quickest of many tries counts: any one of
        // them can be late on a busy machine.
        let mut session = Session::new(None);
        let mut quickest = Duration::MAX;
        for _ in 0..50 {
            tokio::time::sleep(2 * FLUSH_INTERVAL).await;
            let printed = Instant::now();
            session.print(b"x").await;
            let (sent, _) = session.next().await.unwrap();
            quickest = quickest.min(sent - printed);
        }
        assert!(quickest < FLUSH_INTERVAL / 3, "{quickest:?}");
    }

    #[tokio::test]
    async fn what_comes_close_together_goes_out_together() {
        let session = Session::new(None);
        let started = Instant::now();
        let mut printed = Vec::new();
        for line in 0..5000 {
            let line = format!("{line}\n");
            session.print(line.as_bytes()).await;
            printed.extend_from_slice(line.as_bytes());
        }
        let ui = session.end().await;
        assert!(ui.output == printed, "the output changed");
        // One event for each tick there was, and one for the end.
        let ticks = started.elapsed().as_millis() / FLUSH_INTERVAL.as_millis() + 1;
        let sent = ui.data_events.len();
        assert!(sent as u128 <= ticks + 1, "{sent} events in {ticks} ticks");
    }

    #[tokio::test]
    async fn the_loop_emits_what_the_vector_file_says() {
        let (key, vectors) = vectors();
        for vector in &vectors {
            let name = &vector.name;
            let key = vector.keyed.then(|| MarkKey::from_hex(&key).unwrap());
            let session = Session::new(key);
            for read in vector.bytes.chunks(3) {
                session.print(read).await;
            }
            let mut ui = session.end().await;
            let (at, closed) = ui.events.pop().expect("the session closes");
            assert_eq!(closed["kind"], "closed", "{name}");
            assert_eq!(at, vector.bytes.len(), "{name}: the end comes last");
            assert!(ui.output == vector.bytes, "{name}: the output changed");
            assert_eq!(ui.marks(), vector.events, "{name}");
        }
    }
}
