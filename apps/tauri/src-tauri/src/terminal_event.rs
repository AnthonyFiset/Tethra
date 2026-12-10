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
    Data {
        data: String,
        dropped: bool,
    },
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
    Closed,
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

#[allow(dead_code)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    TerminalEvent::export_all(cfg).unwrap();
    TerminalEventEnvelope::export_all(cfg).unwrap();
    TerminalBlockPhase::export_all(cfg).unwrap();
}
