//! Terminal stream helpers shared by local and SSH PTYs.
//!
//! Parsers here observe the raw byte stream and never rewrite it. Only the
//! [`KeyCutter`] does: it takes the key of a session's marks out.
//! [`tmux_control`] reads the text protocol of `tmux -CC` and is applied
//! before those parsers, so they still see a pane's own bytes.

mod attention;
mod key_cutter;
mod mark_key;
mod osc133;
mod shell_integration;
mod shell_marks;
mod shell_startup;
pub mod tmux_control;

pub use attention::{AttentionKind, AttentionParser};
pub use key_cutter::KeyCutter;
pub use mark_key::{LineOp, MarkKey, SessionSecret, fill_mark_key};
pub use osc133::{BlockEvent, Osc133Parser};
pub use shell_integration::{
    BASH_INTEGRATION, PWSH_HOOK, TMUX_INTEGRATION_VERSION, ZSH_INTEGRATION, is_start_dir,
    ssh_bash_wrapper_command, ssh_default_wrapper_command, ssh_default_wrapper_script,
    ssh_persistent_plain_command, ssh_persistent_plain_script, ssh_persistent_wrapper_command,
    ssh_persistent_wrapper_script, ssh_plain_script, ssh_pwsh_wrapper_command,
    ssh_zsh_wrapper_command, stage0_encode, with_prompt_row, with_start_dir,
};
pub use shell_marks::{
    CommandLine, Integration, MAX_MARK_BODY, Segment, ShellMark, ShellMarkParser, segment,
};
pub use shell_startup::{
    HookShell, LocalShellPlan, hook_for_program, local_shell_plan, plain_shell_name,
};
