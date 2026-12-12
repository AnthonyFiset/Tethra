//! What a terminal session sends to the UI: its output and the events read
//! from it, in stream order.
//!
//! Variant names are camelCase on the wire and field names stay snake_case.

use platform::PtyEnd;
use serde::Serialize;
use ssh_client_core::terminal::{CommandLine, Integration, ShellMark};
use ts_rs::TS;

use crate::AgentAttentionState;

#[derive(Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) enum TerminalEvent {
    /// PTY bytes as standard base64 (JSON number arrays are too slow for PTY).
    /// The shell's marks stay in these bytes; the events below are read from
    /// them and sent beside them, never instead of them. `dropped` is always
    /// `false`: no output is thrown away on this side.
    Data { data: String, dropped: bool },
    /// OSC 133 A, B, C or D. It is sent after every byte up to the end of its
    /// mark and before any byte after it.
    Block {
        phase: TerminalBlockPhase,
        /// `commandEnd` only. `null` there: the status is unknown.
        exit_code: Option<i32>,
        /// `outputStart` of a mark that carried the session's key and a
        /// command line.
        command: Option<TerminalCommand>,
        /// `promptStart` of a mark that carried the session's key and a
        /// version. `null`: an older or foreign shell integration.
        integration: Option<TerminalIntegration>,
    },
    /// The working directory, percent-decoded. `verified`: it came in an OSC
    /// 133 G that carried the session's key, and that mark's `branch` follows.
    /// Otherwise it came in an OSC 7, which any program can send. None of
    /// those is reported once a mark has carried the key.
    Cwd {
        host: String,
        path: String,
        verified: bool,
    },
    /// OSC 133 G. `name` is `null` outside a repository; with `detached` it is
    /// a short commit id. `verified`: the mark carried the session's key.
    Branch {
        name: Option<String>,
        detached: bool,
        verified: bool,
    },
    /// OSC 7701, a report from the shell's line editor: the text after
    /// `7701;` as sent, without the key. Only sent for marks that carried the
    /// session's key.
    LineReport { body: String },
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

/// The command line the shell reported when it started a command.
#[derive(Clone, Serialize, TS)]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) struct TerminalCommand {
    pub text: String,
    /// The shell integration cut the text at its length limit.
    pub truncated: bool,
    /// The shell could only report part of the line.
    pub partial: bool,
    /// Reported at the next prompt, after the command had already run.
    pub late: bool,
}

/// Which shell integration is talking.
#[derive(Clone, Serialize, TS)]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub(crate) struct TerminalIntegration {
    pub version: u32,
    /// `zsh` or `bash`; empty when the integration named something else.
    pub shell: String,
    /// Whether the shell's line editor has bracketed paste on. `null`: the
    /// integration did not say.
    pub bracketed_paste: Option<bool>,
}

/// Why a session's output ended.
#[derive(Clone, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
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

impl From<PtyEnd> for TerminalEnd {
    fn from(end: PtyEnd) -> Self {
        match end {
            PtyEnd::Lost => Self::Lost,
            PtyEnd::Exited {
                status,
                signal,
                mux_alive,
            } => Self::Exited {
                status,
                signal,
                mux_alive,
            },
            PtyEnd::Closed => Self::Closed,
        }
    }
}

impl From<ShellMark> for TerminalEvent {
    fn from(mark: ShellMark) -> Self {
        match mark {
            ShellMark::PromptStart { integration } => Self::Block {
                phase: TerminalBlockPhase::PromptStart,
                exit_code: None,
                command: None,
                integration: integration.map(TerminalIntegration::from),
            },
            // Only the start of a prompt says which hook is talking. One that
            // has the key is of version 2 at least.
            ShellMark::CommandStart { keyed } => Self::Block {
                phase: TerminalBlockPhase::CommandStart,
                exit_code: None,
                command: None,
                integration: keyed.then(|| TerminalIntegration {
                    version: 2,
                    shell: String::new(),
                    bracketed_paste: None,
                }),
            },
            ShellMark::OutputStart { command } => Self::Block {
                phase: TerminalBlockPhase::OutputStart,
                exit_code: None,
                command: command.map(TerminalCommand::from),
                integration: None,
            },
            ShellMark::CommandEnd { exit_code } => Self::Block {
                phase: TerminalBlockPhase::CommandEnd,
                exit_code,
                command: None,
                integration: None,
            },
            ShellMark::Cwd {
                host,
                path,
                verified,
            } => Self::Cwd {
                host,
                path,
                verified,
            },
            ShellMark::Branch {
                name,
                detached,
                verified,
            } => Self::Branch {
                name,
                detached,
                verified,
            },
            ShellMark::LineReport { body } => Self::LineReport { body },
        }
    }
}

impl From<CommandLine> for TerminalCommand {
    fn from(command: CommandLine) -> Self {
        Self {
            text: command.text,
            truncated: command.truncated,
            partial: command.partial,
            late: command.late,
        }
    }
}

impl From<Integration> for TerminalIntegration {
    fn from(integration: Integration) -> Self {
        Self {
            version: integration.version,
            shell: integration.shell,
            bracketed_paste: integration.bracketed_paste,
        }
    }
}

#[allow(dead_code)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    TerminalEvent::export_all(cfg).unwrap();
    TerminalEventEnvelope::export_all(cfg).unwrap();
    TerminalBlockPhase::export_all(cfg).unwrap();
    TerminalCommand::export_all(cfg).unwrap();
    TerminalIntegration::export_all(cfg).unwrap();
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
    fn events_keep_their_wire_shape() {
        assert_eq!(
            wire(TerminalEvent::Data {
                data: "aGk=".into(),
                dropped: false,
            }),
            json!({"kind": "data", "data": "aGk=", "dropped": false})
        );
        assert_eq!(
            wire(
                ShellMark::PromptStart {
                    integration: Some(Integration {
                        version: 2,
                        shell: "zsh".into(),
                        bracketed_paste: Some(true),
                    }),
                }
                .into()
            ),
            json!({
                "kind": "block",
                "phase": "promptStart",
                "exit_code": null,
                "command": null,
                "integration": {"version": 2, "shell": "zsh", "bracketed_paste": true},
            })
        );
        assert_eq!(
            wire(ShellMark::PromptStart { integration: None }.into()),
            json!({
                "kind": "block",
                "phase": "promptStart",
                "exit_code": null,
                "command": null,
                "integration": null,
            })
        );
        assert_eq!(
            wire(ShellMark::CommandStart { keyed: false }.into()),
            json!({
                "kind": "block",
                "phase": "commandStart",
                "exit_code": null,
                "command": null,
                "integration": null,
            })
        );
        assert_eq!(
            wire(ShellMark::CommandStart { keyed: true }.into())["integration"],
            json!({"version": 2, "shell": "", "bracketed_paste": null})
        );
        assert_eq!(
            wire(
                ShellMark::OutputStart {
                    command: Some(CommandLine {
                        text: "git status".into(),
                        truncated: false,
                        partial: true,
                        late: false,
                    }),
                }
                .into()
            ),
            json!({
                "kind": "block",
                "phase": "outputStart",
                "exit_code": null,
                "command": {
                    "text": "git status",
                    "truncated": false,
                    "partial": true,
                    "late": false,
                },
                "integration": null,
            })
        );
        assert_eq!(
            wire(
                ShellMark::CommandEnd {
                    exit_code: Some(130)
                }
                .into()
            ),
            json!({
                "kind": "block",
                "phase": "commandEnd",
                "exit_code": 130,
                "command": null,
                "integration": null,
            })
        );
        assert_eq!(
            wire(
                ShellMark::Cwd {
                    host: "web1".into(),
                    path: "/srv/sp ace".into(),
                    verified: true,
                }
                .into()
            ),
            json!({"kind": "cwd", "host": "web1", "path": "/srv/sp ace", "verified": true})
        );
        assert_eq!(
            wire(
                ShellMark::Branch {
                    name: None,
                    detached: false,
                    verified: false,
                }
                .into()
            ),
            json!({"kind": "branch", "name": null, "detached": false, "verified": false})
        );
        assert_eq!(
            wire(
                ShellMark::LineReport {
                    body: "L;3;abc".into()
                }
                .into()
            ),
            json!({"kind": "lineReport", "body": "L;3;abc"})
        );
        assert_eq!(
            wire(TerminalEvent::Attention {
                state: AgentAttentionState::Waiting,
                message: None,
                source: "bel".into(),
            }),
            json!({"kind": "attention", "state": "waiting", "message": null, "source": "bel"})
        );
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

    #[test]
    fn the_envelope_names_its_session() {
        let envelope = TerminalEventEnvelope {
            session_id: "s1".into(),
            event: ShellMark::CommandStart { keyed: true }.into(),
        };
        let value = serde_json::to_value(envelope).unwrap();
        assert_eq!(value["sessionId"], "s1");
        assert_eq!(value["event"]["phase"], "commandStart");
    }
}
