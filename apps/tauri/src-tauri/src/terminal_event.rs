//! What a terminal session sends to the UI: its output and the events read
//! from it, in stream order.

use serde::Serialize;
use ts_rs::TS;

use crate::AgentAttentionState;

#[derive(Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) enum TerminalEvent {
    /// PTY bytes as standard base64 (JSON number arrays are too slow for PTY).
    Data { data: String, dropped: bool },
    /// OSC 133 command-block marker (beside raw bytes, never instead of them).
    Block {
        phase: TerminalBlockPhase,
        exit_code: Option<i32>,
    },
    /// Agent attention / lifecycle hint (BEL, OSC notify, silence, or command end).
    Attention {
        state: AgentAttentionState,
        message: Option<String>,
        /// bel | osc | silence | exit | tmux
        source: String,
    },
    /// The session's output ended. Nothing follows.
    Closed { end: TerminalEnd },
}

/// App-wide terminal stream envelope so any OS window can attach to a session.
#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) struct TerminalEventEnvelope {
    pub session_id: String,
    pub event: TerminalEvent,
}

#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) enum TerminalBlockPhase {
    PromptStart,
    CommandStart,
    OutputStart,
    CommandEnd,
}

/// Why a session's output ended.
#[derive(Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
#[allow(dead_code)] // The output pump is not told the reason, so it only sends `Closed`.
pub(crate) enum TerminalEnd {
    /// The connection went away under the session.
    Lost,
    /// The remote or local process ended.
    Exited {
        status: Option<u32>,
        signal: Option<String>,
        /// Whether the tmux session behind it is still there. `null`: there
        /// is none, or it could not be asked.
        mux_alive: Option<bool>,
    },
    /// The app closed the session.
    Closed,
}

#[allow(dead_code)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    TerminalEvent::export_all(cfg).unwrap();
    TerminalEventEnvelope::export_all(cfg).unwrap();
    TerminalBlockPhase::export_all(cfg).unwrap();
    TerminalEnd::export_all(cfg).unwrap();
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn wire(event: TerminalEvent) -> serde_json::Value {
        serde_json::to_value(event).unwrap()
    }

    #[test]
    fn every_end_reason_has_its_wire_shape() {
        assert_eq!(
            wire(TerminalEvent::Closed {
                end: TerminalEnd::Closed
            }),
            json!({"kind": "closed", "end": {"kind": "closed"}})
        );
        assert_eq!(
            wire(TerminalEvent::Closed {
                end: TerminalEnd::Lost
            }),
            json!({"kind": "closed", "end": {"kind": "lost"}})
        );
        assert_eq!(
            wire(TerminalEvent::Closed {
                end: TerminalEnd::Exited {
                    status: Some(3),
                    signal: None,
                    mux_alive: Some(false),
                },
            }),
            json!({
                "kind": "closed",
                "end": {"kind": "exited", "status": 3, "signal": null, "mux_alive": false},
            })
        );
    }
}
