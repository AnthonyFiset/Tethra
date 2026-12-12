//! The four OSC 133 block phases, for callers that need nothing else from
//! the marks.
//!
//! - `OSC 133 ; A`: prompt start
//! - `OSC 133 ; B`: command start (user input region)
//! - `OSC 133 ; C`: output start (command executed)
//! - `OSC 133 ; D [; <exit>]`: command finished
//!
//! The scanning is done by [`ShellMarkParser`], which also reports the
//! working directory, the branch and what a keyed hook adds to these four.

use super::shell_marks::{ShellMark, ShellMarkParser};

/// Structured block markers emitted beside the raw PTY stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockEvent {
    PromptStart,
    CommandStart,
    OutputStart,
    CommandEnd { exit_code: Option<i32> },
}

/// Incremental scanner. Feed every outbound byte chunk; collect events.
#[derive(Debug, Default)]
pub struct Osc133Parser {
    marks: ShellMarkParser,
}

impl Osc133Parser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, data: &[u8]) -> Vec<BlockEvent> {
        self.push_indexed(data)
            .into_iter()
            .map(|(_, event)| event)
            .collect()
    }

    /// Like [`push`](Self::push), but each event is paired with the exclusive
    /// end offset in `data` where the OSC sequence finished (after BEL / ST).
    pub fn push_indexed(&mut self, data: &[u8]) -> Vec<(usize, BlockEvent)> {
        self.marks
            .push_indexed(data)
            .into_iter()
            .filter_map(|(end, mark)| Some((end, block_event(mark)?)))
            .collect()
    }
}

fn block_event(mark: ShellMark) -> Option<BlockEvent> {
    match mark {
        ShellMark::PromptStart { .. } => Some(BlockEvent::PromptStart),
        ShellMark::CommandStart { .. } => Some(BlockEvent::CommandStart),
        ShellMark::OutputStart { .. } => Some(BlockEvent::OutputStart),
        ShellMark::CommandEnd { exit_code } => Some(BlockEvent::CommandEnd { exit_code }),
        ShellMark::Cwd { .. } | ShellMark::Branch { .. } | ShellMark::LineReport { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bel(payload: &str) -> Vec<u8> {
        let mut out = b"\x1b]".to_vec();
        out.extend_from_slice(payload.as_bytes());
        out.push(0x07);
        out
    }

    fn st(payload: &str) -> Vec<u8> {
        let mut out = b"\x1b]".to_vec();
        out.extend_from_slice(payload.as_bytes());
        out.extend_from_slice(b"\x1b\\");
        out
    }

    #[test]
    fn parses_abcd_with_bel() {
        let mut parser = Osc133Parser::new();
        let mut stream = Vec::new();
        stream.extend(bel("133;A"));
        stream.extend(b"prompt$ ");
        stream.extend(bel("133;B"));
        stream.extend(b"ls\n");
        stream.extend(bel("133;C"));
        stream.extend(b"file\n");
        stream.extend(bel("133;D;0"));

        assert_eq!(
            parser.push(&stream),
            vec![
                BlockEvent::PromptStart,
                BlockEvent::CommandStart,
                BlockEvent::OutputStart,
                BlockEvent::CommandEnd { exit_code: Some(0) },
            ]
        );
    }

    #[test]
    fn parses_st_terminator_and_split_chunks() {
        let mut parser = Osc133Parser::new();
        let seq = st("133;D;127");
        let (head, tail) = seq.split_at(4);
        assert!(parser.push(head).is_empty());
        assert_eq!(
            parser.push(tail),
            vec![BlockEvent::CommandEnd {
                exit_code: Some(127)
            }]
        );
    }

    #[test]
    fn ignores_other_osc() {
        let mut parser = Osc133Parser::new();
        assert!(parser.push(&bel("7;file://host/tmp")).is_empty());
        assert!(parser.push(&bel("52;c;YWJj")).is_empty());
    }

    #[test]
    fn push_indexed_reports_end_offsets() {
        let mut parser = Osc133Parser::new();
        let mut stream = Vec::new();
        stream.extend(bel("133;A"));
        stream.extend(b"hi");
        stream.extend(bel("133;B"));
        let events = parser.push_indexed(&stream);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, bel("133;A").len());
        assert_eq!(events[0].1, BlockEvent::PromptStart);
        assert_eq!(events[1].0, stream.len());
        assert_eq!(events[1].1, BlockEvent::CommandStart);
    }

    #[test]
    fn keeps_a_mark_longer_than_256_bytes() {
        let mut parser = Osc133Parser::new();
        let payload = format!("133;C;cmdline_url={}", "a".repeat(300));
        assert_eq!(parser.push(&bel(&payload)), vec![BlockEvent::OutputStart]);
    }

    #[test]
    fn reads_the_osc_number_as_a_number() {
        let mut parser = Osc133Parser::new();
        assert_eq!(parser.push(&bel("0133;A")), vec![BlockEvent::PromptStart]);
        assert_eq!(
            parser.push(&bel("0000133;D;0")),
            vec![BlockEvent::CommandEnd { exit_code: Some(0) }]
        );
    }

    #[test]
    fn a_bare_escape_ends_the_string() {
        let mut parser = Osc133Parser::new();
        assert_eq!(
            parser.push(b"\x1b]133;A\x1b[31m\x1b]133;B\x07"),
            vec![BlockEvent::PromptStart, BlockEvent::CommandStart]
        );
    }
}
