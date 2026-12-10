//! Shared terminal output batching and backpressure for SSH and local PTYs.
//!
//! Raw bytes are forwarded unchanged. OSC 133 markers and attention signals
//! (BEL / OSC 9 / OSC 777) are parsed in parallel and emitted as structured
//! events beside the stream. Waiting never comes from output silence — only
//! those explicit agent signals (same path as desktop notifications).
//!
//! Events are broadcast on the app event bus so any OS window can attach to a
//! session (multi-window presentation layer).

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use ssh_client_core::terminal::{AttentionKind, AttentionParser, BlockEvent, Osc133Parser};
use tauri::{AppHandle, Emitter};
use terminal_metal::NativeTerminalManager;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::AgentAttentionState;
use crate::terminal_event::{
    TerminalBlockPhase, TerminalEnd, TerminalEvent, TerminalEventEnvelope,
};

const FLUSH_INTERVAL: Duration = Duration::from_millis(6);
const MAX_CHUNK: usize = 64 * 1024;
const MAX_PENDING: usize = 1024 * 1024;
const DROPPED_MARKER: &[u8] =
    b"\r\n\x1b[0m\x1b[33m[output dropped: terminal fell behind]\x1b[0m\r\n";

fn encode_b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub async fn forward_output(
    session_id: Uuid,
    mut receiver: mpsc::Receiver<Bytes>,
    app: AppHandle,
    native: Arc<NativeTerminalManager>,
) {
    let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut pump = Pump::new();
    let mut sink = AppSink {
        app,
        native,
        session: session_id,
        session_id: session_id.to_string(),
    };

    loop {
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

/// Where one session's output goes.
trait Sink {
    /// Whether the native engine draws this session.
    fn is_native(&self) -> bool;
    /// Raw bytes for the native engine.
    fn feed_native(&mut self, data: &[u8]);
    /// Tells the native engine that the shell is back at a prompt.
    fn recover_native(&mut self);
    /// One event for the UI.
    fn emit(&mut self, event: TerminalEvent);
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

    fn recover_native(&mut self) {
        self.native.recover_at_prompt_boundary(self.session);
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
}

/// One session's output on its way to the UI: what was read and not yet
/// sent, and the parsers that watch the stream.
struct Pump {
    pending: Vec<u8>,
    dropped: bool,
    osc133: Osc133Parser,
    attention: AttentionParser,
}

impl Pump {
    fn new() -> Self {
        Self {
            pending: Vec::with_capacity(MAX_CHUNK),
            dropped: false,
            osc133: Osc133Parser::new(),
            attention: AttentionParser::new(),
        }
    }

    fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// One chunk read from the session.
    fn push(&mut self, data: &[u8], sink: &mut impl Sink) {
        if sink.is_native() {
            // Zero-copy native Metal path: feed raw PTY bytes straight
            // into the Rust VT engine (no base64 / JSON / WKWebView hops).
            let mut cursor = 0usize;
            for (end, event) in self.osc133.push_indexed(data) {
                if end > cursor {
                    sink.feed_native(&data[cursor..end]);
                    cursor = end;
                }
                if matches!(
                    event,
                    BlockEvent::CommandEnd { .. } | BlockEvent::PromptStart
                ) {
                    sink.recover_native();
                }
                sink.emit(block_event(event));
            }
            if cursor < data.len() {
                sink.feed_native(&data[cursor..]);
            }
        } else {
            // WebView xterm.js path: everything that came before an OSC 133
            // marker goes out before the marker's event, however much is
            // waiting, so the UI applies the event at the right place.
            let mut cursor = 0usize;
            for (end, event) in self.osc133.push_indexed(data) {
                if end > cursor {
                    self.pending.extend_from_slice(&data[cursor..end]);
                    cursor = end;
                }
                self.flush_all(sink);
                sink.emit(block_event(event));
            }
            if cursor < data.len() {
                self.pending.extend_from_slice(&data[cursor..]);
            }
            if self.pending.len() > MAX_PENDING {
                drop_middle(&mut self.pending);
                self.dropped = true;
            }
            if self.pending.len() >= MAX_CHUNK {
                self.flush_one(sink);
            }
        }

        for signal in self.attention.push(data) {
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
        sink.emit(TerminalEvent::Data {
            data: encode_b64(&data),
            dropped: std::mem::take(&mut self.dropped),
        });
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

fn block_event(event: BlockEvent) -> TerminalEvent {
    match event {
        BlockEvent::PromptStart => TerminalEvent::Block {
            phase: TerminalBlockPhase::PromptStart,
            exit_code: None,
        },
        BlockEvent::CommandStart => TerminalEvent::Block {
            phase: TerminalBlockPhase::CommandStart,
            exit_code: None,
        },
        BlockEvent::OutputStart => TerminalEvent::Block {
            phase: TerminalBlockPhase::OutputStart,
            exit_code: None,
        },
        BlockEvent::CommandEnd { exit_code } => TerminalEvent::Block {
            phase: TerminalBlockPhase::CommandEnd,
            exit_code,
        },
    }
}

fn drop_middle(pending: &mut Vec<u8>) {
    let edge = (MAX_PENDING.saturating_sub(DROPPED_MARKER.len())) / 2;
    let raw_head_end = edge.min(pending.len());
    let head_end = safe_head_end(pending, raw_head_end);

    let raw_tail_start = pending.len().saturating_sub(edge).max(head_end);
    let tail_start = safe_tail_start(pending, raw_tail_start);

    let tail = pending[tail_start..].to_vec();
    pending.truncate(head_end);
    pending.extend_from_slice(DROPPED_MARKER);
    pending.extend_from_slice(&tail);
}

/// Trim `limit` backwards so we never slice in the middle of a UTF-8 codepoint
/// or leave an unfinished ESC sequence dangling right before the drop marker.
fn safe_head_end(buf: &[u8], mut limit: usize) -> usize {
    if limit >= buf.len() {
        return buf.len();
    }
    // Step back across UTF-8 continuation bytes (10xxxxxx) and their lead byte
    // if the codepoint spans `limit`.
    let mut back = 0usize;
    while limit > 0 && back < 4 && (buf[limit] & 0b1100_0000) == 0b1000_0000 {
        limit -= 1;
        back += 1;
    }
    // If an ESC appeared right before `limit`, trim before it so we never split
    // a CSI/OSC sequence in half.
    let scan_from = limit.saturating_sub(32);
    if let Some(rel_esc) = buf[scan_from..limit].iter().rposition(|&b| b == 0x1b) {
        let esc_idx = scan_from + rel_esc;
        // If there is no newline after that ESC, drop back to before the ESC.
        if !buf[esc_idx..limit].contains(&b'\n') {
            limit = esc_idx;
        }
    }
    limit
}

/// Advance `start` forward to the next clean line boundary (when nearby) or a
/// valid UTF-8 lead byte so the terminal never parses half of an ANSI sequence
/// or half of a multi-byte character after a backpressure drop.
fn safe_tail_start(buf: &[u8], mut start: usize) -> usize {
    if start >= buf.len() {
        return buf.len();
    }
    let search_end = (start + 4096).min(buf.len());
    if let Some(rel_nl) = buf[start..search_end].iter().position(|&b| b == b'\n') {
        return start + rel_nl + 1;
    }
    while start < buf.len() && (buf[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    start
}

#[cfg(test)]
mod tests {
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
        /// How much output the native engine had been fed each time it was
        /// told that the shell is back at a prompt.
        recoveries: Vec<usize>,
    }

    impl Recorder {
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
            self.output.extend_from_slice(data);
        }

        fn recover_native(&mut self) {
            self.recoveries.push(self.output.len());
        }

        fn emit(&mut self, event: TerminalEvent) {
            use base64::Engine;
            let event = serde_json::to_value(&event).unwrap();
            if event["kind"] == "data" {
                let data = base64::engine::general_purpose::STANDARD
                    .decode(event["data"].as_str().unwrap())
                    .unwrap();
                self.data_events.push(data.len());
                self.output.extend_from_slice(&data);
            } else {
                self.events.push((self.output.len(), event));
            }
        }
    }

    const COMMAND_END: &[u8] = b"\x1b]133;D;0\x07";

    #[test]
    fn a_mark_never_overtakes_the_output_before_it() {
        // 40 KiB are waiting for the next tick when a read brings 30 KiB more
        // and then a mark: more than one data event comes before the mark.
        let mut pump = Pump::new();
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
        let mut pump = Pump::new();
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
        let mut pump = Pump::new();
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
    fn middle_drop_is_bounded_and_marked() {
        let mut bytes = vec![b'a'; MAX_PENDING + 1024];
        drop_middle(&mut bytes);
        assert!(bytes.len() <= MAX_PENDING);
        assert!(
            bytes
                .windows(DROPPED_MARKER.len())
                .any(|window| window == DROPPED_MARKER)
        );
    }

    #[test]
    fn middle_drop_preserves_utf8_and_ansi_boundaries() {
        let line = "hello \x1b[38;2;120;200;255m🚀漢字\x1b[0m world\r\n";
        let mut bytes = Vec::with_capacity(MAX_PENDING + 4096);
        while bytes.len() <= MAX_PENDING + 2048 {
            bytes.extend_from_slice(line.as_bytes());
        }
        drop_middle(&mut bytes);
        assert!(bytes.len() <= MAX_PENDING);
        assert!(
            std::str::from_utf8(&bytes).is_ok(),
            "dropped output must remain valid UTF-8"
        );
        let text = String::from_utf8(bytes).expect("utf8");
        assert!(text.contains("[output dropped: terminal fell behind]"));
    }
}
