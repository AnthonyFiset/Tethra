//! Assist: NL → shell command (or explain), never auto-execute (M9).

#[cfg(feature = "sync-http")]
mod builtin;
#[cfg(feature = "sync-http")]
mod catalog;
mod danger;
mod endpoint;
#[cfg(feature = "sync-http")]
mod http;
mod prompt;
mod redact;
#[cfg(feature = "sync-http")]
mod stream;

#[cfg(feature = "sync-http")]
pub use builtin::{
    BuiltinFailure, BuiltinProbe, complete as builtin_complete, probe as builtin_probe,
    request_body as builtin_request_body,
};

use async_trait::async_trait;

use crate::model::{ApiKey, AssistProviderKind};
use crate::ssh::{Action, ApprovalGate};
use crate::{Error, Result};

pub use danger::destructive_warning;
pub use endpoint::{chat_endpoint, is_azure_base, model_list};
pub use prompt::{strip_command_fences, system_explain, system_fix, system_propose};
pub use redact::redact_secrets;

#[cfg(feature = "sync-http")]
pub use catalog::{
    AuthHeaderKind, ProviderPreset, auth_for_base_url, bundled_presets, preset_by_id,
};
#[cfg(feature = "sync-http")]
pub use http::{TestProviderRequest, TestProviderResult, test_provider};

/// Session context sent with an Assist request.
#[derive(Debug, Clone, Default)]
pub struct AssistContext {
    pub cwd: Option<String>,
    pub host_label: String,
    pub is_local: bool,
    /// `bash`, `zsh`, `pwsh`, `powershell`, `cmd`, or whatever the shell reported.
    pub shell: Option<String>,
    /// `macos`, `linux`, `windows`, or `unknown`. The machine the shell runs on.
    pub os: Option<String>,
    pub transcript_tail: String,
    /// When false, recent output is left out. Propose defaults to that.
    pub include_output: bool,
    pub last_command: Option<String>,
    pub last_exit_code: Option<i32>,
    /// Text the user selected in the terminal.
    pub selection: Option<String>,
}

/// Pluggable model backend.
#[async_trait]
pub trait AssistProvider: Send + Sync {
    async fn complete(&self, system: &str, user: &str) -> Result<String>;

    /// Stream the reply. The default waits for the whole answer and reports it once.
    async fn complete_stream(
        &self,
        system: &str,
        user: &str,
        on_delta: &(dyn Fn(String) + Send + Sync),
    ) -> Result<String> {
        let text = self.complete(system, user).await?;
        if !text.is_empty() {
            on_delta(text.clone());
        }
        Ok(text)
    }
}

/// Run propose through the approval gate, then return a single command string.
pub async fn propose_command(
    provider: &dyn AssistProvider,
    gate: &dyn ApprovalGate,
    ctx: &AssistContext,
    user_prompt: &str,
) -> Result<String> {
    let user = build_user_message(ctx, user_prompt, false);
    let raw = provider.complete(system_propose(), &user).await?;
    let command = strip_command_fences(&raw);
    if command.is_empty() {
        return Err(Error::InvalidArgument(
            "model returned an empty command".into(),
        ));
    }
    gate.approve(&Action::AssistInsert {
        command: command.clone(),
    })
    .await?;
    Ok(command)
}

/// What the user asked Assist to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssistMode {
    Propose,
    Explain,
    Fix,
}

/// The model's reply, after fences are stripped from a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssistReply {
    pub text: String,
    /// Set for propose and fix: the command the user may insert or run.
    pub command: Option<String>,
    pub warning: Option<&'static str>,
}

/// Stream a reply. Propose and fix go through the approval gate and are not executed.
pub async fn ask(
    provider: &dyn AssistProvider,
    gate: &dyn ApprovalGate,
    ctx: &AssistContext,
    mode: AssistMode,
    user_prompt: &str,
    on_delta: &(dyn Fn(String) + Send + Sync),
) -> Result<AssistReply> {
    let explain_mode = mode == AssistMode::Explain;
    let system = match mode {
        AssistMode::Propose => system_propose(),
        AssistMode::Explain => system_explain(),
        AssistMode::Fix => prompt::system_fix(),
    };
    let user = build_user_message(ctx, user_prompt, explain_mode);
    let raw = provider.complete_stream(system, &user, on_delta).await?;
    finish_reply(gate, mode, raw).await
}

/// Turn a streamed reply into a command or an explanation. Propose and fix
/// still pass the approval gate and are not executed.
pub async fn finish_reply(
    gate: &dyn ApprovalGate,
    mode: AssistMode,
    raw: String,
) -> Result<AssistReply> {
    if mode == AssistMode::Explain {
        let text = raw.trim().to_string();
        if text.is_empty() {
            return Err(Error::InvalidArgument(
                "model returned an empty explanation".into(),
            ));
        }
        return Ok(AssistReply {
            text,
            command: None,
            warning: None,
        });
    }
    let command = strip_command_fences(&raw);
    if command.is_empty() {
        return Err(Error::InvalidArgument(
            "model returned an empty command".into(),
        ));
    }
    gate.approve(&Action::AssistInsert {
        command: command.clone(),
    })
    .await?;
    Ok(AssistReply {
        warning: destructive_warning(&command),
        text: command.clone(),
        command: Some(command),
    })
}

/// Explain failure / output using the same context; no ApprovalGate (not executed).
pub async fn explain(
    provider: &dyn AssistProvider,
    ctx: &AssistContext,
    user_prompt: &str,
) -> Result<String> {
    let user = build_user_message(ctx, user_prompt, true);
    let text = provider.complete(system_explain(), &user).await?;
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        return Err(Error::InvalidArgument(
            "model returned an empty explanation".into(),
        ));
    }
    Ok(trimmed)
}

const OUTPUT_LIMIT: usize = 4_000;
const SELECTION_LIMIT: usize = 2_000;

fn bounded(text: &str, limit: usize) -> String {
    let text = redact::redact_secrets(text).trim().to_string();
    let text = text.as_str();
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    let skip = count - limit;
    text.chars().skip(skip).collect()
}

fn build_user_message(ctx: &AssistContext, prompt: &str, explain_mode: bool) -> String {
    let location = if ctx.is_local { "local" } else { "remote" };
    let mut parts = vec![
        format!(
            "Host: {} ({location})",
            redact::redact_secrets(&ctx.host_label)
        ),
        format!("Shell: {}", ctx.shell.as_deref().unwrap_or("unknown")),
        format!("OS: {}", ctx.os.as_deref().unwrap_or("unknown")),
        format!(
            "CWD: {}",
            redact::redact_secrets(ctx.cwd.as_deref().unwrap_or("(unknown)"))
        ),
    ];
    if let Some(command) = ctx.last_command.as_deref().filter(|c| !c.trim().is_empty()) {
        parts.push(format!(
            "Last command:\n{}",
            bounded(command, SELECTION_LIMIT)
        ));
    }
    if let Some(code) = ctx.last_exit_code {
        parts.push(format!("Last exit code: {code}"));
    }
    if let Some(selection) = ctx.selection.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!(
            "Selected text:\n```\n{}\n```",
            bounded(selection, SELECTION_LIMIT)
        ));
    }
    if ctx.include_output {
        let tail = bounded(&ctx.transcript_tail, OUTPUT_LIMIT);
        if !tail.is_empty() {
            parts.push(format!("Recent terminal output:\n```\n{tail}\n```"));
        }
    }
    let prompt = redact::redact_secrets(prompt);
    let task = if explain_mode {
        format!("Explain / help with:\n{prompt}")
    } else {
        format!("User request:\n{prompt}")
    };
    parts.push(task);
    parts.join("\n\n")
}

/// Build an HTTP provider from a vault API key.
#[cfg(feature = "sync-http")]
pub fn provider_from_api_key(key: &ApiKey) -> Result<Box<dyn AssistProvider>> {
    http::provider_from_api_key(key)
}

#[cfg(not(feature = "sync-http"))]
pub fn provider_from_api_key(_key: &ApiKey) -> Result<Box<dyn AssistProvider>> {
    Err(Error::InvalidArgument(
        "Assist HTTP requires the sync-http feature".into(),
    ))
}

pub fn default_model(provider: AssistProviderKind) -> &'static str {
    match provider {
        AssistProviderKind::Anthropic => "claude-sonnet-4-5",
        AssistProviderKind::OpenAi | AssistProviderKind::OpenAiCompat => "gpt-4.1-mini",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::AlwaysApprove;

    #[tokio::test]
    async fn propose_strips_and_approves() {
        struct FenceProvider;
        #[async_trait]
        impl AssistProvider for FenceProvider {
            async fn complete(&self, _system: &str, _user: &str) -> Result<String> {
                Ok("```bash\nls -la\n```".into())
            }
        }
        let cmd = propose_command(
            &FenceProvider,
            &AlwaysApprove,
            &AssistContext {
                host_label: "local".into(),
                is_local: true,
                ..Default::default()
            },
            "list files",
        )
        .await
        .unwrap();
        assert_eq!(cmd, "ls -la");
    }

    #[test]
    fn context_names_the_shell_and_skips_output_unless_asked() {
        let message = build_user_message(
            &AssistContext {
                host_label: "local".into(),
                is_local: true,
                shell: Some("pwsh".into()),
                os: Some("windows".into()),
                cwd: Some("C:\\work".into()),
                transcript_tail: "secret-looking output".into(),
                include_output: false,
                ..Default::default()
            },
            "list the files",
            false,
        );
        assert!(message.contains("Shell: pwsh"), "{message}");
        assert!(message.contains("OS: windows"), "{message}");
        assert!(message.contains("C:\\work"), "{message}");
        assert!(!message.contains("secret-looking output"), "{message}");
        let with_output = build_user_message(
            &AssistContext {
                host_label: "box".into(),
                is_local: false,
                include_output: true,
                transcript_tail: "nginx failed".into(),
                ..Default::default()
            },
            "why",
            true,
        );
        assert!(with_output.contains("nginx failed"), "{with_output}");
        assert!(with_output.contains("Shell: unknown"), "{with_output}");
    }

    #[test]
    fn a_secret_in_the_output_is_not_sent() {
        let message = build_user_message(
            &AssistContext {
                host_label: "local".into(),
                is_local: true,
                include_output: true,
                transcript_tail: "OPENAI_API_KEY=sk-live-secret-value-1234\nok".into(),
                ..Default::default()
            },
            "what happened",
            true,
        );
        assert!(!message.contains("sk-live"), "{message}");
        assert!(message.contains("[redacted]"), "{message}");
        assert!(message.contains("ok"), "{message}");
    }
}
