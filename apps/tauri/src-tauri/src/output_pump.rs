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
use crate::terminal_event::{TerminalBlockPhase, TerminalEvent, TerminalEventEnvelope};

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
    let mut pending = Vec::with_capacity(MAX_CHUNK);
    let mut dropped = false;
    let mut osc133 = Osc133Parser::new();
    let mut attention = AttentionParser::new();
    let session_uuid = session_id;
    let session_id = session_id.to_string();

    loop {
        tokio::select! {
            message = receiver.recv() => {
                match message {
                    Some(data) => {
                        if native.has_session(session_uuid) {
                            // Zero-copy native Metal path: feed raw PTY bytes straight
                            // into the Rust VT engine (no base64 / JSON / WKWebView hops).
                            let mut cursor = 0usize;
                            for (end, event) in osc133.push_indexed(&data) {
                                if end > cursor {
                                    native.feed_output(session_uuid, &data[cursor..end]);
                                    cursor = end;
                                }
                                if matches!(
                                    event,
                                    BlockEvent::CommandEnd { .. } | BlockEvent::PromptStart
                                ) {
                                    native.recover_at_prompt_boundary(session_uuid);
                                }
                                emit(&app, &session_id, block_event(event));
                            }
                            if cursor < data.len() {
                                native.feed_output(session_uuid, &data[cursor..]);
                            }
                        } else {
                            // WebView xterm.js path: emit data segments before each OSC 133
                            // marker so the UI places gutter markers after the right lines.
                            let mut cursor = 0usize;
                            for (end, event) in osc133.push_indexed(&data) {
                                if end > cursor {
                                    pending.extend_from_slice(&data[cursor..end]);
                                    cursor = end;
                                }
                                if !pending.is_empty() {
                                    flush_one(&mut pending, &app, &session_id, &mut dropped);
                                }
                                emit(&app, &session_id, block_event(event));
                            }
                            if cursor < data.len() {
                                pending.extend_from_slice(&data[cursor..]);
                            }
                            if pending.len() > MAX_PENDING {
                                drop_middle(&mut pending);
                                dropped = true;
                            }
                            if pending.len() >= MAX_CHUNK {
                                flush_one(&mut pending, &app, &session_id, &mut dropped);
                            }
                        }

                        for signal in attention.push(&data) {
                            emit(
                                &app,
                                &session_id,
                                attention_event(signal),
                            );
                        }
                    }
                    None => {
                        while !pending.is_empty() {
                            flush_one(&mut pending, &app, &session_id, &mut dropped);
                        }
                        emit(&app, &session_id, TerminalEvent::Closed);
                        break;
                    }
                }
            }
            _ = ticker.tick(), if !pending.is_empty() => {
                flush_one(&mut pending, &app, &session_id, &mut dropped);
            }
        }
    }
}

fn emit(app: &AppHandle, session_id: &str, event: TerminalEvent) {
    let _ = app.emit(
        "terminal-event",
        TerminalEventEnvelope {
            session_id: session_id.to_string(),
            event,
        },
    );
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

fn flush_one(pending: &mut Vec<u8>, app: &AppHandle, session_id: &str, dropped: &mut bool) {
    let split = pending.len().min(MAX_CHUNK);
    let remainder = pending.split_off(split);
    let data = std::mem::replace(pending, remainder);
    emit(
        app,
        session_id,
        TerminalEvent::Data {
            data: encode_b64(&data),
            dropped: std::mem::take(dropped),
        },
    );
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
