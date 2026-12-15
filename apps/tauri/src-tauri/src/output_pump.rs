//! Shared terminal output batching and backpressure for SSH and local PTYs.
//!
//! Raw bytes are forwarded unchanged, but for one string: the key of the
//! session's marks is taken out, so nothing that shows or keeps the output can
//! hold it. The shell's marks (OSC 133, 7 and 7701)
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
#[cfg(all(test, unix))]
mod shells;

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use platform::PtyEnd;
use ssh_client_core::terminal::{
    AttentionKind, AttentionParser, KeyCutter, MarkKey, Segment, SessionSecret, ShellMark,
    ShellMarkParser, segment,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use terminal_metal::NativeTerminalManager;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use self::flow::{Flow, Registration};
use crate::terminal_event::{TerminalEnd, TerminalEvent, TerminalEventEnvelope};
use crate::tmux_cc::ControlFeed;
use crate::{AgentAttentionState, AppState, LocalSessions, Sessions, parse_uuid, shell_line};

const FLUSH_INTERVAL: Duration = Duration::from_millis(6);
const MAX_CHUNK: usize = 64 * 1024;
/// How long after the output the reason why it ended may come. The SSH layer
/// first waits for the host to report it and to say whether the tmux session is
/// still there, and gives both up within this time.
const END_LIMIT: Duration = Duration::from_secs(6);

fn encode_b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// Forwards one session's output until it ends, and then says why it did:
/// that is what `end` is for.
///
/// `secret` is what this session's shell integration was given, if it was
/// given one. Marks that carry its key are trusted; without a key every mark
/// gets the legacy treatment (see [`ShellMarkParser`]). The key itself goes no
/// further than this: neither the UI nor the native engine gets it, in the
/// output or in an event (see [`KeyCutter`]). Its token can be used through
/// [`shell_line`] for as long as the session lasts.
///
/// The session can be acknowledged as soon as this returns, before the future
/// it returns has run.
///
/// `control` is set for a session opened with `tmux -CC`. It turns the
/// protocol into the pane's bytes before the marks are read. `None` is the
/// client that draws the screen: those bytes are forwarded as they arrive.
pub fn forward_output(
    session_id: Uuid,
    receiver: mpsc::Receiver<Bytes>,
    end: Option<oneshot::Receiver<PtyEnd>>,
    secret: Option<SessionSecret>,
    app: AppHandle,
    native: Arc<NativeTerminalManager>,
    control: Option<ControlFeed>,
) -> impl Future<Output = ()> + Send {
    let mark_key = secret.as_ref().map(|secret| secret.mark_key().clone());
    let sink = AppSink {
        app,
        native,
        session: session_id,
        session_id: session_id.to_string(),
        line: secret.map(|secret| shell_line::Registration::new(session_id, secret)),
    };
    forward(session_id, receiver, end, mark_key, sink, control)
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
    end: Option<oneshot::Receiver<PtyEnd>>,
    mark_key: Option<MarkKey>,
    mut sink: impl Sink + Send + Sync,
    control: Option<ControlFeed>,
) -> impl Future<Output = ()> + Send {
    let mut pump = Pump::new(mark_key);
    pump.control = control;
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
                            // The last output does not wait for the reason.
                            pump.flush_all(&mut sink);
                            pump.close(why_it_ended(end).await, &mut sink);
                            break;
                        }
                    }
                }
                _ = ticker.tick(), if pump.has_pending() => pump.tick(&mut sink),
            }
        }
    }
}

/// If nobody says why, the session is taken for one whose shell has ended in a
/// way that is not known.
async fn why_it_ended(end: Option<oneshot::Receiver<PtyEnd>>) -> TerminalEnd {
    if let Some(end) = end
        && let Ok(Ok(end)) = tokio::time::timeout(END_LIMIT, end).await
    {
        return end.into();
    }
    TerminalEnd::Exited {
        status: None,
        signal: None,
        mux_alive: None,
    }
}

/// Where one session's output goes.
trait Sink {
    /// Whether the native engine draws this session.
    fn is_native(&self) -> bool;
    /// Output for the native engine: the same bytes the UI would get.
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
    /// The line at the shell's prompt, if the app can ask the shell about it.
    line: Option<shell_line::Registration>,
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
        // First: the UI may ask the shell something because of it.
        if let Some(line) = &self.line {
            line.heard(&event);
        }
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
/// The engine takes the working directory and the branch from it, and that the
/// shell is back at a prompt.
fn on_shell_mark(native: &NativeTerminalManager, session: Uuid, mark: &ShellMark) {
    native.on_shell_mark(session, mark);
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
    /// Takes the session's key out of what goes to `pending` or to the native
    /// engine. `None`: the session has no key, and nothing is taken out.
    key: Option<KeyCutter>,
    marks: ShellMarkParser,
    attention: AttentionParser,
    flow: Arc<Flow>,
    /// `tmux -CC`, when this session was opened that way. Absent, `push`
    /// forwards the pty unchanged.
    control: Option<ControlFeed>,
}

impl Pump {
    fn new(mark_key: Option<MarkKey>) -> Self {
        Self {
            pending: Vec::with_capacity(MAX_CHUNK),
            key: mark_key.as_ref().map(KeyCutter::new),
            marks: ShellMarkParser::with_key(mark_key),
            attention: AttentionParser::new(),
            flow: Arc::default(),
            control: None,
        }
    }

    /// Whether the next tick has something to send.
    fn has_pending(&self) -> bool {
        !self.pending.is_empty() || self.key.as_ref().is_some_and(KeyCutter::has_held)
    }

    /// One chunk read from the session.
    fn push(&mut self, data: &[u8], sink: &mut impl Sink) {
        if let Some(control) = &self.control {
            let view = control.read(data);
            if !view.is_empty() {
                self.push_view(&view, sink);
            }
            return;
        }
        self.push_view(data, sink);
    }

    /// `data` is what the terminal draws: the pty, or the pane's own bytes.
    fn push_view(&mut self, data: &[u8], sink: &mut impl Sink) {
        let native = sink.is_native();
        for part in segment(&mut self.marks, data) {
            match part {
                Segment::Data(range) => {
                    let pending = &mut self.pending;
                    match &mut self.key {
                        Some(key) => key.push(&data[range], |piece| {
                            hand_on(piece, native, pending, sink);
                        }),
                        None => hand_on(&data[range], native, pending, sink),
                    }
                }
                Segment::Mark(mark) => {
                    // Everything that came before the mark goes out before
                    // its event, however much is waiting, so the UI applies
                    // the event at the right place. Nothing is held back as
                    // the possible start of the key: the byte that ended the
                    // mark decided that.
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

    /// No more output came for a moment: what waits for company goes out.
    fn tick(&mut self, sink: &mut impl Sink) {
        self.release(sink);
        if !self.pending.is_empty() {
            self.flush_one(sink);
        }
    }

    /// Gives up what was held back as the possible start of the key. It may be
    /// a character somebody has just typed.
    fn release(&mut self, sink: &mut impl Sink) {
        let native = sink.is_native();
        if let Some(key) = &mut self.key {
            key.release(|piece| hand_on(piece, native, &mut self.pending, sink));
        }
    }

    /// The session ended: send what is left, then say so.
    fn close(&mut self, end: TerminalEnd, sink: &mut impl Sink) {
        self.release(sink);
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

/// Output on its way to whoever draws the session. The native engine gets it
/// straight (no base64 / JSON / WKWebView hops). For xterm.js in the WebView it
/// waits in `pending` for the next flush.
fn hand_on(piece: &[u8], native: bool, pending: &mut Vec<u8>, sink: &mut impl Sink) {
    if native {
        sink.feed_native(piece);
    } else {
        pending.extend_from_slice(piece);
    }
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
    fn the_end_of_a_session_gives_up_what_may_be_the_start_of_the_key() {
        let key = "0011223344556677c8d9eafb0c1d2e3f";
        // The last one: the connection broke in the middle of a mark.
        let broken = format!("bye;k={}", &key[..31]);
        for (last, shown) in [
            ("bye;", "bye;"),
            ("bye;k=0011", "bye;k=0011"),
            (&broken, "bye"),
        ] {
            for native in [false, true] {
                let mut pump = Pump::new(MarkKey::from_hex(key));
                let mut sink = Recorder {
                    native,
                    ..Recorder::default()
                };
                pump.push(last.as_bytes(), &mut sink);
                pump.close(TerminalEnd::Closed, &mut sink);
                assert_eq!(String::from_utf8_lossy(&sink.output), shown);
                assert_eq!(sink.events.len(), 1, "the end, and after the output");
                assert_eq!(sink.events[0].0, shown.len());
            }
        }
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
    fn the_key_reaches_neither_the_ui_nor_the_native_engine() {
        let key = "0011223344556677c8d9eafb0c1d2e3f";
        let read = format!(
            "out\r\n\x1b]133;D;0;k={key}\x07{}\x1b]133;A;v=2;sh=zsh;k={key}\x07% ;",
            enclosed(key, "G", "main;cwd=file://h/srv")
        );
        let shown: &[u8] = b"out\r\n\x1b]133;D;0\x07\
            \x1b]133;G;n=000021;main;cwd=file://h/srv\x07\x1b]133;A;v=2;sh=zsh\x07% ";
        for native in [false, true] {
            // In one read, in two, and byte by byte.
            for size in [read.len(), 40, 1] {
                let mut pump = Pump::new(MarkKey::from_hex(key));
                let mut sink = Recorder {
                    native,
                    ..Recorder::default()
                };
                for part in read.as_bytes().chunks(size) {
                    pump.push(part, &mut sink);
                }
                // The last character may be the start of a key, so it waits for
                // the tick, for the engine as for the UI.
                assert!(pump.has_pending());
                assert!(!sink.output.ends_with(b";"));
                pump.tick(&mut sink);
                assert!(!pump.has_pending());
                assert_eq!(sink.output, [shown, b";"].concat(), "reads of {size}");
                assert_eq!(sink.marks().len(), 4);
            }
            // What the UI counts and acknowledges is what it was sent.
            let mut pump = Pump::new(MarkKey::from_hex(key));
            let session = Uuid::now_v7();
            let _registration = Registration::new(session, Arc::clone(&pump.flow));
            flow::acknowledge(session, "main", 0);
            let marks = format!("\x1b]133;B;k={key}\x07").repeat(5 * 1024 * 1024 / 44);
            pump.push(marks.as_bytes(), &mut Recorder::default());
            assert!(!pump.flow.is_full(), "1 MiB of it went out");
        }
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
    fn the_engine_neither_shows_nor_reports_the_key() {
        // What another program prints can end a mark before its time. The rest
        // of it is text on the screen then, and the screen is what the native
        // engine copies, searches and hands to the assistant.
        let key = "0011223344556677c8d9eafb0c1d2e3f";
        let halves = key.split_at(key.len() / 2);
        let told = Arc::new(std::sync::Mutex::new(String::new()));
        let listener = Arc::clone(&told);
        let native = NativeTerminalManager::new(move |event| {
            listener.lock().unwrap().push_str(&format!("{event:?}"));
        });
        let prompt = format!(
            "{}\x1b]133;A;v=2;sh=zsh;k={key}\x07% ",
            enclosed(key, "G", "main;cwd=file://h/srv")
        );
        let mut rest_shown = 0;
        for foreign in [
            "\x07",
            "\x18",
            "\x1b]0;",
            "\x1b]9;",
            "\x1b]133;G;",
            "\x1b]7;file://h/",
        ] {
            for at in 0..=prompt.len() {
                let mut pump = Pump::new(MarkKey::from_hex(key));
                let mut engine = Engine::open(&native);
                let (head, tail) = prompt.split_at(at);
                pump.push(format!("{head}{foreign}{tail}").as_bytes(), &mut engine);
                let shown = engine.text().replace('\n', "");
                assert!(
                    !shown.contains(halves.0) && !shown.contains(halves.1),
                    "{foreign:?} at {at}: {shown}"
                );
                rest_shown += usize::from(shown.contains("cwd=file"));
            }
        }
        assert!(rest_shown > 50, "marks are shown as text: {rest_shown}");
        let told = told.lock().unwrap();
        assert!(!told.is_empty());
        assert!(!told.contains(halves.0) && !told.contains(halves.1));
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

    #[cfg(target_os = "macos")]
    #[test]
    fn the_engine_reports_the_directory_and_the_branch_of_the_shell() {
        use terminal_metal::NativeTerminalEvent;

        let told = Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = Arc::clone(&told);
        let native = NativeTerminalManager::new(move |event| match event {
            NativeTerminalEvent::Cwd { cwd, .. } => listener.lock().unwrap().push(cwd),
            NativeTerminalEvent::GitBranch { branch, .. } => {
                listener.lock().unwrap().push(format!("on {branch}"));
            }
            _ => {}
        });
        let key = "0123456789abcdef0123456789abcdef";
        let keyed = |body: &str| format!("\x1b]{body};k={key}\x07");

        let mut pump = Pump::new(MarkKey::from_hex(key));
        let mut engine = Engine::open(&native);
        let shell = [
            enclosed(key, "G", "main;cwd=file://h/srv"),
            keyed("133;A"),
            // What a program prints is not the shell's.
            "\x1b]7;file://h/etc\x07\x1b]133;G;fake\x07".into(),
            // Out of the repository.
            enclosed(key, "G", ";cwd=file://h/home/me"),
        ];
        for text in shell {
            pump.push(text.as_bytes(), &mut engine);
        }
        assert_eq!(
            told.lock().unwrap()[..],
            ["/srv", "on main", "/home/me", "on "]
        );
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

    /// A `G` or a `C` as a shell with `key` writes it.
    fn enclosed(key: &str, letter: &str, text: &str) -> String {
        let length = text.len();
        format!("\x1b]133;{letter};k={key};n={length:06};k={key};{text};k={key}\x07")
    }

    fn pump_for(keyed: bool, key: &str) -> Pump {
        Pump::new(keyed.then(|| MarkKey::from_hex(key).expect("the file's key is a key")))
    }

    /// What goes out of a session for `stream`, and how much of it has gone
    /// out after each number of bytes of the stream.
    ///
    /// A tick may come while one half of the key is still arriving. It gives
    /// up what may be text, which is that half's first seven digits at most,
    /// so that much is left of a half that a tick comes into. `ticks`: how
    /// many bytes of the stream had come at each tick.
    fn handed_on(stream: &[u8], key: Option<&str>, ticks: &[usize]) -> (Vec<u8>, Vec<usize>) {
        let pieces = key.map_or_else(Vec::new, |key| {
            let (first, second) = key.split_at(key.len() / 2);
            // Each with how much of it a tick may show.
            vec![
                (format!(";k={first}"), 10),
                (first.into(), 7),
                (second.into(), 7),
            ]
        });
        let (mut out, mut places) = (Vec::new(), vec![0]);
        while places.len() <= stream.len() {
            let at = places.len() - 1;
            let piece = pieces
                .iter()
                .find(|(piece, _)| stream[at..].starts_with(piece.as_bytes()));
            let (length, left) = piece.map_or((1, 1), |(piece, most)| {
                let shown = ticks.iter().filter_map(|tick| tick.checked_sub(at));
                let shown = shown.filter(|shown| shown <= most).max();
                (piece.len(), shown.unwrap_or(0))
            });
            for (n, byte) in stream[at..at + length].iter().enumerate() {
                if n < left {
                    out.push(*byte);
                }
                places.push(out.len());
            }
        }
        (out, places)
    }

    /// Each event with how much had gone out before it, not how much had come.
    fn placed(
        events: &[(usize, serde_json::Value)],
        places: &[usize],
    ) -> Vec<(usize, serde_json::Value)> {
        let place = |(at, event): &(usize, serde_json::Value)| (places[*at], event.clone());
        events.iter().map(place).collect()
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
            let (output, places) = handed_on(bytes, vector.keyed.then_some(&key[..]), &[]);
            let want = placed(&vector.events, &places);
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
                        sink.output, output,
                        "{name}: the output is handed on without the key"
                    );
                    assert_eq!(sink.marks(), want, "{name}");
                    assert_eq!(
                        sink.native_marks.len(),
                        if native { vector.events.len() } else { 0 }
                    );
                    for ((told, _), (at, _)) in sink.native_marks.iter().zip(&want) {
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
            "\x1b]7;file://web1/srv/app\x07{}{}$ {}{}",
            enclosed(&key, "G", "main;cwd=file://web1/srv/app"),
            mark("A;v=2;sh=zsh;bp=1"),
            mark("B"),
            enclosed(&key, "C", "cmdline_url=ls"),
        );
        let mut without_text = 0;
        // The first prompt of a session, and one after a command.
        for earlier in [String::new(), mark("D;0")] {
            for opening in [
                "7;file://x/",
                "7;file://",
                "133;G;",
                "133;G",
                "133;C",
                "133;A;v=2;sh=",
                "7701;",
                "9;",
                "777;notify;x;",
            ] {
                for at in 0..=prompt.len() {
                    let (head, tail) = prompt.split_at(at);
                    let stream = format!("{earlier}{head}\x07\x1b]{opening}{tail}");
                    let mut pump = pump_for(true, &key);
                    let mut ui = Recorder::default();
                    pump.push(stream.as_bytes(), &mut ui);
                    pump.close(TerminalEnd::Closed, &mut ui);
                    let output = String::from_utf8_lossy(&ui.output);
                    assert!(
                        !output.contains(halves.0) && !output.contains(halves.1),
                        "{opening} at {at}: {output:?}"
                    );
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
        let (mut marks_seen, mut keys_seen, mut large) = (0, 0, 0);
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
                let mut ticks = Vec::new();
                let mut rest = &stream[..];
                while !rest.is_empty() {
                    let longest = [1, 7, 300, 4096, MAX_CHUNK, 3 * MAX_CHUNK][rng.below(6)];
                    let (read, tail) = rest.split_at(rng.below(longest + 1).min(rest.len()));
                    rest = tail;
                    large += usize::from(pump.pending.len() + read.len() > MAX_CHUNK);
                    pump.push(read, &mut sink);
                    // The tick comes at any time.
                    if pump.has_pending() && rng.below(3) == 0 {
                        pump.tick(&mut sink);
                        ticks.push(stream.len() - rest.len());
                    }
                }
                pump.close(TerminalEnd::Closed, &mut sink);
                sink.events.pop();

                let (output, places) = handed_on(&stream, keyed.then_some(&key[..]), &ticks);
                assert!(sink.output == output, "round {round}: the output changed");
                if keyed {
                    keys_seen += (stream.len() - output.len()) / (key.len() + 3);
                } else {
                    assert!(output == stream, "round {round}: nothing is taken out");
                }
                assert_eq!(sink.marks(), placed(&want, &places), "round {round}");
                assert_eq!(sink.native_marks.len(), if native { want.len() } else { 0 });
            }
        }
        assert!(marks_seen > 5000, "{marks_seen}");
        assert!(keys_seen > 5000, "{keys_seen}");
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
            let session = Uuid::now_v7();
            tokio::spawn(forward(session, receiver, None, mark_key, Ui(sender), None));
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
    async fn a_possible_start_of_the_key_waits_for_the_tick_and_no_longer() {
        let (key, _) = vectors();
        let mut session = Session::new(MarkKey::from_hex(&key));
        // Somebody types a command with a semicolon, and waits for it.
        for typed in [";", "k", "=", "0", ";k=0001020", "x"] {
            session.print(typed.as_bytes()).await;
            let mut shown = String::new();
            while shown.len() < typed.len() {
                let (_, event) = session.next().await.unwrap();
                let mut ui = Recorder::default();
                ui.emit(event);
                shown += str::from_utf8(&ui.output).unwrap();
            }
            assert_eq!(shown, typed);
        }
        // Nobody waits for eight digits of the key: the shell is writing it.
        session.print(format!(";k={}", &key[..31]).as_bytes()).await;
        tokio::time::sleep(5 * FLUSH_INTERVAL).await;
        session
            .print(format!("{}\x07$ ", &key[31..]).as_bytes())
            .await;
        assert_eq!(session.end().await.output, b"\x07$ ");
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
        let (file_key, vectors) = vectors();
        for vector in &vectors {
            let name = &vector.name;
            let key = vector.keyed.then(|| MarkKey::from_hex(&file_key).unwrap());
            let session = Session::new(key);
            // With a key, where the clock comes in between the reads can show
            // in the output.
            let reads = if vector.keyed { vector.bytes.len() } else { 3 };
            for read in vector.bytes.chunks(reads) {
                session.print(read).await;
            }
            let mut ui = session.end().await;
            let (at, closed) = ui.events.pop().expect("the session closes");
            assert_eq!(closed["kind"], "closed", "{name}");
            let file_key = file_key.as_str();
            let (output, places) = handed_on(&vector.bytes, vector.keyed.then_some(file_key), &[]);
            assert_eq!(at, output.len(), "{name}: the end comes last");
            assert!(ui.output == output, "{name}: the output changed");
            assert_eq!(ui.marks(), placed(&vector.events, &places), "{name}");
        }
    }

    /// What the UI gets of a session that prints its last words and ends, and
    /// then says why, if there is anybody to say so.
    async fn told(end: Option<PtyEnd>) -> serde_json::Value {
        let (output, receiver) = mpsc::channel(8);
        let (sender, mut events) = mpsc::unbounded_channel();
        let (tell, why) = oneshot::channel();
        tokio::spawn(forward(
            Uuid::now_v7(),
            receiver,
            Some(why),
            None,
            Ui(sender),
            None,
        ));
        output
            .send(Bytes::from_static(b"last words"))
            .await
            .unwrap();
        drop(output);
        // They do not wait for the reason.
        let last_words = events.recv().await.expect("the output").1;
        assert!(matches!(last_words, TerminalEvent::Data { .. }));
        match end {
            Some(end) => assert!(tell.send(end).is_ok(), "nobody listens"),
            None => drop(tell),
        }
        let closed = events.recv().await.expect("the end").1;
        serde_json::to_value(closed).expect("it can be sent")
    }

    #[tokio::test]
    async fn the_ui_is_told_why_a_session_ended() {
        let unknown = serde_json::json!({
            "kind": "exited", "status": null, "signal": null, "mux_alive": null
        });
        let ends = [
            (Some(PtyEnd::Lost), serde_json::json!({ "kind": "lost" })),
            (
                Some(PtyEnd::Closed),
                serde_json::json!({ "kind": "closed" }),
            ),
            (
                Some(PtyEnd::Exited {
                    status: Some(3),
                    signal: None,
                    mux_alive: Some(false),
                }),
                serde_json::json!({
                    "kind": "exited", "status": 3, "signal": null, "mux_alive": false
                }),
            ),
            // The reader of a session may die without a word.
            (None, unknown.clone()),
        ];
        for (end, want) in ends {
            let want = serde_json::json!({ "kind": "closed", "end": want });
            assert_eq!(told(end).await, want);
        }
        // And where the platform cannot tell there is nobody to ask.
        let end = serde_json::to_value(why_it_ended(None).await).expect("it can be sent");
        assert_eq!(end, unknown);
    }
}
