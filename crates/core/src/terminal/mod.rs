//! Terminal stream helpers shared by local and SSH PTYs.
//!
//! Parsers here observe the raw byte stream and never rewrite it.

mod attention;
mod mark_key;
mod osc133;
mod shell_integration;
mod shell_marks;
mod shell_startup;

pub use attention::{AttentionKind, AttentionParser};
pub use mark_key::MarkKey;
pub use osc133::{BlockEvent, Osc133Parser};
pub use shell_integration::{
    BASH_INTEGRATION, TMUX_INTEGRATION_VERSION, ZSH_INTEGRATION, ssh_bash_wrapper_command,
    ssh_default_wrapper_command, ssh_persistent_plain_command, ssh_persistent_wrapper_command,
    ssh_zsh_wrapper_command,
};
pub use shell_marks::{
    CommandLine, Integration, MAX_MARK_BODY, Segment, ShellMark, ShellMarkParser, segment,
};
pub use shell_startup::{HookShell, LocalShellPlan, local_shell_plan};
