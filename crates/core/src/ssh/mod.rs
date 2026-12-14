//! SSH session management: PTY, exec, and SFTP paths.

mod agent_forward;
mod approval;
mod fingerprint;
mod handler;
mod kept_history;
mod links;
#[cfg(all(test, unix))]
mod links_tests;
#[cfg(all(test, unix))]
mod mark_key_tests;
mod mux_client;
#[cfg(all(test, unix))]
mod real_server_tests;
mod session;
#[cfg(all(test, unix))]
mod session_end_tests;
mod sftp;
#[cfg(all(test, unix))]
pub(crate) mod test_server;
mod tunnel;

pub use agent_forward::AgentForwardStatus;
pub use approval::{Action, AlwaysApprove, AlwaysDeny, ApprovalGate};
pub use fingerprint::{PresentedHostKey, fingerprint_sha256, presented_from_public_key};
pub use kept_history::{HISTORY_MAX, KeptHistory, KeptRows, kept_rows_script, parse_kept_rows};
pub use links::UnlockedTime;
pub use mux_client::{MuxClient, PARENT_OF};
pub use platform::PtyEnd;
pub use session::{
    AuthProvider, ExecResult, HostKeyDecision, HostKeyPolicy, HostStore, InMemoryHostStore,
    PATH_PRELUDE, ProbeAnswer, PtyExec, PtyHandle, PtyOpenResult, PtyProbe, SessionManager,
    StaticAuthProvider, TofuHostKeyPolicy, parse_private_key_bytes, private_key_appears_encrypted,
};
pub use sftp::{
    RemoteDirEntry, RemoteFileStat, RemoteFileType, SftpSession, TransferControl, TransferProgress,
    TreeTransferProgress, TreeTransferResult,
};
pub use tunnel::{TunnelHandle, TunnelOpener, TunnelState};
