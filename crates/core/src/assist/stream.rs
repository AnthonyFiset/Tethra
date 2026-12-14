//! Server-sent events from an OpenAI-compatible chat stream.
//!
//! The parser does not open a socket. Callers feed it the body as it arrives.

use serde_json::Value;

#[derive(Debug, Default)]
pub struct SseParser {
    buf: String,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Text pieces from the complete lines in `chunk`. A partial line stays buffered.
    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        self.buf.push_str(chunk);
        let mut deltas = Vec::new();
        while let Some(at) = self.buf.find('\n') {
            let line: String = self.buf.drain(..=at).collect();
            if let Some(text) = delta_from_line(line.trim_end_matches(['\n', '\r'])) {
                deltas.push(text);
            }
        }
        deltas
    }

    /// A stream that ended without a trailing newline, or a provider that
    /// ignored `stream: true` and sent one JSON object.
    pub fn finish(&mut self) -> Option<String> {
        let rest = self.buf.trim();
        if rest.is_empty() {
            return None;
        }
        let text = delta_from_line(rest).or_else(|| json_text(rest));
        self.buf.clear();
        text
    }
}

fn delta_from_line(line: &str) -> Option<String> {
    let rest = line.trim_start().strip_prefix("data:")?;
    let rest = rest.trim();
    if rest.is_empty() || rest == "[DONE]" {
        return None;
    }
    json_text(rest)
}

fn json_text(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    if value.get("error").is_some() {
        return None;
    }
    let content = value
        .pointer("/choices/0/delta/content")
        .or_else(|| value.pointer("/choices/0/message/content"))?;
    text_of(content)
}

fn text_of(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        };
    }
    let parts = content.as_array()?;
    let mut out = String::new();
    for part in parts {
        if let Some(text) = part
            .as_str()
            .or_else(|| part.get("text").and_then(|v| v.as_str()))
        {
            out.push_str(text);
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_deltas_across_chunks_and_stops_at_done() {
        let mut parser = SseParser::new();
        assert!(parser.push("data: {\"choices\":[{\"del").is_empty());
        let first = parser.push("ta\":{\"content\":\"du \"}}]}\n");
        assert_eq!(first, vec!["du ".to_string()]);
        let rest = parser
            .push("data: {\"choices\":[{\"delta\":{\"content\":\"-ah\"}}]}\n\ndata: [DONE]\n");
        assert_eq!(rest, vec!["-ah".to_string()]);
        assert_eq!(parser.finish(), None);
    }

    #[test]
    fn a_non_stream_body_is_still_read() {
        let mut parser = SseParser::new();
        assert!(
            parser
                .push("{\"choices\":[{\"message\":{\"content\":\"ls\"}}]}")
                .is_empty()
        );
        assert_eq!(parser.finish().as_deref(), Some("ls"));
    }
}
