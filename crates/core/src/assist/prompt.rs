//! System prompts and response cleanup for Assist.

pub fn system_propose() -> &'static str {
    "You are a shell assistant inside Tethra, an SSH/SFTP client. \
     The context names the shell (bash, zsh, PowerShell, pwsh, or cmd) and the \
     operating system of the machine that shell is on. Reply with exactly one \
     command for that shell and nothing else — no markdown fences, no explanation, \
     no leading prompt characters. Use that shell's syntax. When the shell or OS \
     is unknown, use a POSIX command. Never include a password, token, or private key."
}

pub fn system_explain() -> &'static str {
    "You are a shell assistant inside Tethra. Explain the selected command, \
     failure, or output briefly in plain text (2–6 sentences) for the shell and \
     OS in the context. Do not invent a command to run unless asked. \
     Do not wrap the answer in markdown fences. Never repeat a password, token, \
     or private key."
}

pub fn system_fix() -> &'static str {
    "You are a shell assistant inside Tethra. The last command failed. \
     Reply with exactly one command for the shell and OS in the context that \
     is a reasonable next attempt, and nothing else — no markdown fences, \
     no explanation. Never include a password, token, or private key."
}

/// Strip accidental markdown fences / quotes from a model command reply.
pub fn strip_command_fences(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    if text.starts_with("```") {
        let mut lines: Vec<&str> = text.lines().collect();
        if lines.first().is_some_and(|line| line.starts_with("```")) {
            lines.remove(0);
        }
        if lines.last().is_some_and(|line| line.trim() == "```") {
            lines.pop();
        }
        text = lines.join("\n").trim().to_string();
    }
    text.trim_matches(|c| c == '`' || c == '"' || c == '\'')
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_bash_fence() {
        assert_eq!(strip_command_fences("```bash\npwd\n```"), "pwd");
    }
}
