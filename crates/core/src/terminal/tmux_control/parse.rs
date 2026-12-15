//! Lines of tmux control mode (`tmux -CC`).
//!
//! A control client is not a terminal. tmux writes one notification per line,
//! and the bytes a pane produced are `%output`, with every byte below 0x20,
//! 0x7f and `\` written as three octal digits. Command answers sit between
//! `%begin` and `%end` and are not notifications, even when a line of the
//! answer starts with `%`.
//!
//! This only reads. Which pane is on screen, and what is typed back, is
//! [`super::session`].

/// A line longer than this is dropped. A pane's output is escaped, so a line
/// is longer than the bytes it carries, and a client that falls behind must
/// not hold an unbounded buffer.
pub const LINE_MAX: usize = 8 * 1024 * 1024;

/// `%begin`, `%end` and `%error` name the command they belong to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Guard {
    pub time: u64,
    pub number: u64,
    pub flags: u64,
}

/// One notification. Names tmux does not document yet stay [`Notice::Other`],
/// so a newer tmux does not stall the stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    Begin(Guard),
    End(Guard),
    Error(Guard),
    Output {
        pane: u32,
        bytes: Vec<u8>,
    },
    ExtendedOutput {
        pane: u32,
        age_ms: u64,
        bytes: Vec<u8>,
    },
    LayoutChange {
        window: u32,
        layout: String,
        visible: String,
        flags: String,
    },
    WindowAdd {
        window: u32,
    },
    WindowClose {
        window: u32,
    },
    WindowRenamed {
        window: u32,
        name: String,
    },
    WindowPaneChanged {
        window: u32,
        pane: u32,
    },
    SessionChanged {
        id: u32,
        name: String,
    },
    SessionRenamed {
        name: String,
    },
    SessionWindowChanged {
        session: u32,
        window: u32,
    },
    SessionsChanged,
    UnlinkedWindowAdd {
        window: u32,
    },
    UnlinkedWindowClose {
        window: u32,
    },
    UnlinkedWindowRenamed {
        window: u32,
        name: String,
    },
    PaneModeChanged {
        pane: u32,
    },
    Continue {
        pane: u32,
    },
    Pause {
        pane: u32,
    },
    Exit {
        reason: Option<String>,
    },
    ClientDetached {
        client: String,
    },
    ClientSessionChanged {
        client: String,
        session: u32,
        name: String,
    },
    Message {
        text: String,
    },
    Other {
        name: String,
        rest: String,
    },
    /// The rest of a line past [`LINE_MAX`] was discarded.
    LineTooLong,
}

/// What one finished line was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Item {
    Notice(Notice),
    /// One line of a command's answer, without the newline. Not unescaped:
    /// tmux does not escape command output.
    BlockLine {
        number: u64,
        line: Vec<u8>,
    },
    /// A line outside a command answer that is not a notification.
    Plain(Vec<u8>),
}

/// Bytes in, notices out. A line that has not ended yet stays here.
#[derive(Debug, Default)]
pub struct Parser {
    buf: Vec<u8>,
    /// The command whose answer is being read, when one is.
    block: Option<u64>,
    /// Dropping the rest of a line that grew past [`LINE_MAX`].
    skip: bool,
}

impl Parser {
    pub fn new() -> Self {
        Self::default()
    }

    /// The notices and answer lines in `bytes`. A trailing partial line waits.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Item> {
        let mut out = Vec::new();
        for &byte in bytes {
            if self.skip {
                if byte == b'\n' {
                    self.skip = false;
                }
                continue;
            }
            self.buf.push(byte);
            if self.buf.len() > LINE_MAX && byte != b'\n' {
                self.buf.clear();
                self.skip = true;
                out.push(Item::Notice(Notice::LineTooLong));
                continue;
            }
            if byte == b'\n' {
                let mut line = std::mem::take(&mut self.buf);
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                out.push(self.line(line));
            }
        }
        out
    }

    /// Bytes of a line that has not ended. Used when the client exits and the
    /// rest of the stream is a shell again.
    pub fn take_pending(&mut self) -> Vec<u8> {
        self.skip = false;
        std::mem::take(&mut self.buf)
    }

    fn line(&mut self, line: Vec<u8>) -> Item {
        if let Some(number) = self.block {
            if let Some(notice) = notice_of(&line) {
                match &notice {
                    Notice::End(guard) | Notice::Error(guard) if guard.number == number => {
                        self.block = None;
                    }
                    Notice::Begin(_) | Notice::End(_) | Notice::Error(_) => {}
                    // Inside an answer, a line that looks like a notification
                    // is still the answer. tmux never writes one here.
                    _ => return Item::BlockLine { number, line },
                }
                return Item::Notice(notice);
            }
            return Item::BlockLine { number, line };
        }
        if let Some(notice) = notice_of(&line) {
            if let Notice::Begin(guard) = &notice {
                self.block = Some(guard.number);
            }
            return Item::Notice(notice);
        }
        Item::Plain(line)
    }
}

/// `%output` escaping: printable ASCII except `\` stays, everything else is
/// `\ooo`. A `\` that is not three octal digits is left as it was written.
pub fn escape(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    for &byte in bytes {
        if (0x20..0x7f).contains(&byte) && byte != b'\\' {
            out.push(byte);
        } else {
            out.push(b'\\');
            out.push(b'0' + (byte >> 6));
            out.push(b'0' + ((byte >> 3) & 7));
            out.push(b'0' + (byte & 7));
        }
    }
    out
}

fn unescape(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let digits = bytes.get(i + 1..i + 4);
        let Some(digits) = digits else {
            out.extend_from_slice(&bytes[i..]);
            break;
        };
        if digits.iter().all(|d| (b'0'..=b'7').contains(d)) {
            let value = ((digits[0] - b'0') as u16) * 64
                + ((digits[1] - b'0') as u16) * 8
                + (digits[2] - b'0') as u16;
            if value <= 0xff {
                out.push(value as u8);
                i += 4;
                continue;
            }
        }
        out.push(b'\\');
        i += 1;
    }
    out
}

fn notice_of(line: &[u8]) -> Option<Notice> {
    if !line.starts_with(b"%") {
        return None;
    }
    let line = std::str::from_utf8(line).ok()?;
    let (name, rest) = line.split_once(' ').unwrap_or((line, ""));
    let name = name.trim_start_matches('%');
    Some(match name {
        "begin" => Notice::Begin(guard(rest)?),
        "end" => Notice::End(guard(rest)?),
        "error" => Notice::Error(guard(rest)?),
        "output" => {
            let (pane, value) = split_first(rest);
            Notice::Output {
                pane: pane_id(pane)?,
                bytes: unescape(value.as_bytes()),
            }
        }
        "extended-output" => parse_extended(rest)?,
        "layout-change" => parse_layout_change(rest)?,
        "window-add" => Notice::WindowAdd {
            window: window_id(rest)?,
        },
        "window-close" => Notice::WindowClose {
            window: window_id(rest)?,
        },
        "window-renamed" => {
            let (window, name) = split_first(rest);
            Notice::WindowRenamed {
                window: window_id(window)?,
                name: name.to_string(),
            }
        }
        "window-pane-changed" => {
            let (window, pane) = split_first(rest);
            Notice::WindowPaneChanged {
                window: window_id(window)?,
                pane: pane_id(pane)?,
            }
        }
        "session-changed" => {
            let (id, name) = split_first(rest);
            Notice::SessionChanged {
                id: session_id(id)?,
                name: name.to_string(),
            }
        }
        "session-renamed" => Notice::SessionRenamed {
            name: rest.to_string(),
        },
        "session-window-changed" => {
            let (session, window) = split_first(rest);
            Notice::SessionWindowChanged {
                session: session_id(session)?,
                window: window_id(window)?,
            }
        }
        "sessions-changed" => Notice::SessionsChanged,
        "unlinked-window-add" => Notice::UnlinkedWindowAdd {
            window: window_id(rest)?,
        },
        "unlinked-window-close" => Notice::UnlinkedWindowClose {
            window: window_id(rest)?,
        },
        "unlinked-window-renamed" => {
            let (window, name) = split_first(rest);
            Notice::UnlinkedWindowRenamed {
                window: window_id(window)?,
                name: name.to_string(),
            }
        }
        "pane-mode-changed" => Notice::PaneModeChanged {
            pane: pane_id(rest)?,
        },
        "continue" => Notice::Continue {
            pane: pane_id(rest)?,
        },
        "pause" => Notice::Pause {
            pane: pane_id(rest)?,
        },
        "exit" => Notice::Exit {
            reason: if rest.is_empty() {
                None
            } else {
                Some(rest.to_string())
            },
        },
        "client-detached" => Notice::ClientDetached {
            client: rest.to_string(),
        },
        "client-session-changed" => {
            let mut parts = rest.splitn(3, ' ');
            Notice::ClientSessionChanged {
                client: parts.next()?.to_string(),
                session: session_id(parts.next()?)?,
                name: parts.next().unwrap_or("").to_string(),
            }
        }
        "message" => Notice::Message {
            text: rest.to_string(),
        },
        _ => Notice::Other {
            name: name.to_string(),
            rest: rest.to_string(),
        },
    })
}

fn parse_extended(rest: &str) -> Option<Notice> {
    let (head, value) = rest.split_once(" : ")?;
    let mut fields = head.split(' ');
    let pane = pane_id(fields.next()?)?;
    let age_ms = fields.next()?.parse().ok()?;
    Some(Notice::ExtendedOutput {
        pane,
        age_ms,
        bytes: unescape(value.as_bytes()),
    })
}

fn parse_layout_change(rest: &str) -> Option<Notice> {
    let (window, rest) = split_first(rest);
    let window = window_id(window)?;
    // Classic layouts have no spaces. The new JSON form does, inside braces,
    // and the flags are the last word when it is not part of a layout.
    let (layout, visible, flags) = split_layouts(rest);
    Some(Notice::LayoutChange {
        window,
        layout,
        visible,
        flags,
    })
}

fn split_layouts(rest: &str) -> (String, String, String) {
    if rest.starts_with('{') {
        let (layout, after) = take_braced(rest);
        let after = after.trim_start();
        if after.starts_with('{') {
            let (visible, flags) = take_braced(after);
            return (layout, visible, flags.trim().to_string());
        }
        let (visible, flags) = split_first(after);
        return (layout, visible.to_string(), flags.to_string());
    }
    let mut parts = rest.splitn(3, ' ');
    let layout = parts.next().unwrap_or("").to_string();
    let visible = parts.next().unwrap_or("").to_string();
    let flags = parts.next().unwrap_or("").to_string();
    (layout, visible, flags)
}

/// `value` and what follows the matching `}`, when `value` starts with `{`.
fn take_braced(value: &str) -> (String, &str) {
    let mut depth = 0i32;
    for (i, ch) in value.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    let end = i + ch.len_utf8();
                    return (value[..end].to_string(), &value[end..]);
                }
            }
            _ => {}
        }
    }
    (value.to_string(), "")
}

fn guard(rest: &str) -> Option<Guard> {
    let mut parts = rest.split_whitespace();
    Some(Guard {
        time: parts.next()?.parse().ok()?,
        number: parts.next()?.parse().ok()?,
        flags: parts.next()?.parse().ok()?,
    })
}

fn split_first(rest: &str) -> (&str, &str) {
    rest.split_once(' ').unwrap_or((rest, ""))
}

fn id_of(token: &str, mark: char) -> Option<u32> {
    let token = token.trim();
    let digits = token.strip_prefix(mark).unwrap_or(token);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn pane_id(token: &str) -> Option<u32> {
    id_of(token, '%')
}

fn window_id(token: &str) -> Option<u32> {
    id_of(token, '@')
}

fn session_id(token: &str) -> Option<u32> {
    id_of(token, '$')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notices(bytes: &[u8]) -> Vec<Notice> {
        Parser::new()
            .push(bytes)
            .into_iter()
            .map(|item| match item {
                Item::Notice(notice) => notice,
                other => panic!("not a notice: {other:?}"),
            })
            .collect()
    }

    #[test]
    fn every_byte_round_trips_through_octal() {
        let bytes: Vec<u8> = (0u8..=255).collect();
        assert_eq!(unescape(&escape(&bytes)), bytes);
    }

    #[test]
    fn output_keeps_the_pane_bytes_including_what_is_not_utf8() {
        let raw = b"hi\r\n\x1b[31m\xff\\";
        let mut line = b"%output %7 ".to_vec();
        line.extend(escape(raw));
        line.push(b'\n');
        assert_eq!(
            notices(&line),
            vec![Notice::Output {
                pane: 7,
                bytes: raw.to_vec()
            }]
        );
    }

    #[test]
    fn a_line_split_across_reads_is_one_notice() {
        let mut line = b"%output %0 ".to_vec();
        line.extend(escape(b"row\n"));
        line.push(b'\n');
        let mut parser = Parser::new();
        assert!(parser.push(&line[..3]).is_empty());
        let rest = parser.push(&line[3..]);
        assert_eq!(
            rest,
            vec![Item::Notice(Notice::Output {
                pane: 0,
                bytes: b"row\n".to_vec()
            })]
        );
    }

    #[test]
    fn command_output_is_not_a_notification_and_is_not_unescaped() {
        let text = b"%begin 100 4 1\n%output %1 not-a-pane\nplain \\015\n%end 100 4 1\n";
        let items = Parser::new().push(text);
        assert_eq!(
            items,
            vec![
                Item::Notice(Notice::Begin(Guard {
                    time: 100,
                    number: 4,
                    flags: 1
                })),
                Item::BlockLine {
                    number: 4,
                    line: b"%output %1 not-a-pane".to_vec()
                },
                Item::BlockLine {
                    number: 4,
                    line: b"plain \\015".to_vec()
                },
                Item::Notice(Notice::End(Guard {
                    time: 100,
                    number: 4,
                    flags: 1
                })),
            ]
        );
    }

    #[test]
    fn extended_output_ignores_fields_before_the_colon() {
        let line = b"%extended-output %3 40 future : a\\012b\n";
        assert_eq!(
            notices(line),
            vec![Notice::ExtendedOutput {
                pane: 3,
                age_ms: 40,
                bytes: b"a\nb".to_vec()
            }]
        );
    }

    #[test]
    fn a_layout_and_an_unknown_line_both_come_through() {
        let line = b"%layout-change @2 abcd,80x24,0,0,1 abcd,80x24,0,0,1 *\n%future one two\n";
        assert_eq!(
            notices(line),
            vec![
                Notice::LayoutChange {
                    window: 2,
                    layout: "abcd,80x24,0,0,1".into(),
                    visible: "abcd,80x24,0,0,1".into(),
                    flags: "*".into(),
                },
                Notice::Other {
                    name: "future".into(),
                    rest: "one two".into()
                },
            ]
        );
    }

    #[test]
    fn a_line_past_the_cap_is_dropped_and_the_next_is_read() {
        let mut parser = Parser::new();
        let mut huge = vec![b'x'; LINE_MAX + 2];
        huge.push(b'\n');
        let dropped = parser.push(&huge);
        assert_eq!(dropped, vec![Item::Notice(Notice::LineTooLong)]);
        assert_eq!(
            parser.push(b"%exit gone\n"),
            vec![Item::Notice(Notice::Exit {
                reason: Some("gone".into())
            })]
        );
    }

    #[test]
    fn a_broken_escape_is_kept_and_does_not_end_the_stream() {
        let items = Parser::new().push(b"%output %1 a\\01\\12b\n");
        assert_eq!(
            items,
            vec![Item::Notice(Notice::Output {
                pane: 1,
                bytes: b"a\\01\\12b".to_vec()
            })]
        );
    }
}
