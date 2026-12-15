//! Strip obvious secrets before any text is sent to a model.
//!
//! This is a last line, not a reason to put a secret in the terminal. It
//! catches private keys, well-known token shapes, and `name=value` assignments
//! for passwords and API keys. It does not try to understand the shell.

const TOKEN_PREFIXES: &[&str] = &[
    "github_pat_",
    "sk-ant-",
    "sk-or-",
    "sk-proj-",
    "sk-",
    "ghp_",
    "gho_",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "AKIA",
];

const ASSIGNMENTS: &[&str] = &[
    "password",
    "passwd",
    "secret",
    "api_key",
    "apikey",
    "api-key",
    "token",
    "authorization",
];

/// `text` with private keys and obvious tokens replaced by `[redacted]`.
pub fn redact_secrets(text: &str) -> String {
    let without_keys = redact_pem(text);
    let mut out = String::with_capacity(without_keys.len());
    let chars: Vec<char> = without_keys.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if let Some(end) = token_end(&chars, i) {
            out.push_str("[redacted]");
            i = end;
            continue;
        }
        if let Some(end) = assignment_end(&chars, i) {
            out.push_str("[redacted]");
            i = end;
            continue;
        }
        if starts_with_ignore_ascii(&chars[i..], "bearer ") {
            let value = i + "bearer ".len();
            if let Some(end) = take_token(&chars, value)
                && end - value >= 8
            {
                out.push_str("Bearer [redacted]");
                i = end;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn redact_pem(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("-----BEGIN ") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let private = after.starts_with("-----BEGIN ")
            && after
                .get(..80)
                .unwrap_or(after)
                .contains("PRIVATE KEY-----");
        if private && let Some(end_rel) = after.find("-----END ") {
            let tail = &after[end_rel + "-----END ".len()..];
            if let Some(close) = tail.find("-----") {
                let consumed = end_rel + "-----END ".len() + close + "-----".len();
                out.push_str("[redacted private key]");
                rest = &after[consumed..];
                continue;
            }
        }
        out.push_str("-----BEGIN ");
        rest = &after["-----BEGIN ".len()..];
    }
    out.push_str(rest);
    out
}

fn token_end(chars: &[char], i: usize) -> Option<usize> {
    let rest = &chars[i..];
    for prefix in TOKEN_PREFIXES {
        if starts_with(rest, prefix) {
            let value = i + prefix.chars().count();
            let end = take_token(chars, value).unwrap_or(value);
            // A short tail is not a token: `sk-` alone, or `AKIA` in a word.
            if end - value >= 8 {
                return Some(end);
            }
        }
    }
    None
}

fn assignment_end(chars: &[char], i: usize) -> Option<usize> {
    if i > 0 && chars[i - 1].is_ascii_alphanumeric() {
        return None;
    }
    let rest = &chars[i..];
    for name in ASSIGNMENTS {
        if !starts_with_ignore_ascii(rest, name) {
            continue;
        }
        let mut at = i + name.chars().count();
        if at < chars.len() && (chars[at].is_ascii_alphanumeric() || chars[at] == '_') {
            continue;
        }
        while at < chars.len() && chars[at].is_whitespace() {
            at += 1;
        }
        if at >= chars.len() || (chars[at] != '=' && chars[at] != ':') {
            continue;
        }
        at += 1;
        while at < chars.len() && chars[at].is_whitespace() {
            at += 1;
        }
        let value = take_value(chars, at)?;
        if value == at {
            continue;
        }
        let word: String = chars[at..value].iter().collect();
        if word
            .trim_matches(['"', '\''])
            .eq_ignore_ascii_case("bearer")
        {
            let mut next = value;
            while next < chars.len() && chars[next].is_whitespace() {
                next += 1;
            }
            if let Some(end) = take_token(chars, next)
                && end - next >= 8
            {
                return Some(end);
            }
        }
        return Some(value);
    }
    None
}

fn take_token(chars: &[char], start: usize) -> Option<usize> {
    let mut at = start;
    while at < chars.len() && is_token(chars[at]) {
        at += 1;
    }
    if at == start { None } else { Some(at) }
}

fn take_value(chars: &[char], start: usize) -> Option<usize> {
    if start >= chars.len() {
        return None;
    }
    let mut at = start;
    if chars[at] == '"' || chars[at] == '\'' {
        let quote = chars[at];
        at += 1;
        while at < chars.len() && chars[at] != quote {
            at += 1;
        }
        if at < chars.len() {
            at += 1;
        }
        return Some(at);
    }
    while at < chars.len() && !chars[at].is_whitespace() && chars[at] != ';' && chars[at] != '&' {
        at += 1;
    }
    if at == start { None } else { Some(at) }
}

fn is_token(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'
}

fn starts_with(chars: &[char], prefix: &str) -> bool {
    let prefix: Vec<char> = prefix.chars().collect();
    chars.len() >= prefix.len() && chars[..prefix.len()] == prefix[..]
}

fn starts_with_ignore_ascii(chars: &[char], prefix: &str) -> bool {
    let prefix: Vec<char> = prefix.chars().collect();
    if chars.len() < prefix.len() {
        return false;
    }
    chars[..prefix.len()]
        .iter()
        .zip(prefix.iter())
        .all(|(got, want)| got.eq_ignore_ascii_case(want))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_shell_text_is_left_alone() {
        let text = "find the 10 biggest files\nls -la /var/log";
        assert_eq!(redact_secrets(text), text);
    }

    #[test]
    fn private_keys_and_token_shapes_are_removed() {
        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";
        assert_eq!(redact_secrets(pem), "[redacted private key]");
        let line = "export OPENAI_API_KEY=sk-live-secret-value-1234";
        let cleaned = redact_secrets(line);
        assert!(!cleaned.contains("sk-live"), "{cleaned}");
        assert!(cleaned.contains("[redacted]"), "{cleaned}");
        assert!(!redact_secrets("aws AKIAIOSFODNN7EXAMPLE").contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(
            !redact_secrets("Authorization: Bearer abcdefghijklmnop").contains("abcdefghijklmnop")
        );
    }

    #[test]
    fn password_assignments_lose_the_value_only() {
        let cleaned = redact_secrets("mysql -p password=hunter2 -h db");
        assert!(cleaned.contains("mysql"), "{cleaned}");
        assert!(!cleaned.contains("hunter2"), "{cleaned}");
        assert!(cleaned.contains("[redacted]"), "{cleaned}");
    }
}
