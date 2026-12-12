//! Coding-agent catalog (M11.2).

mod byok;
mod catalog;
mod private_file;

pub use byok::{ByokEnvHandle, build_byok_env_map, prepare_byok_for_project, prepare_project_byok};
pub use catalog::{
    AgentInstallHints, AgentPreset, AgentPresetStatus, agent_preset_by_command, agent_preset_by_id,
    bundled_agent_presets, resolve_agent_for_launch,
};
pub use private_file::{LaunchFile, discard_launch_files, write_launch_script};
