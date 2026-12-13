//! Rewrites the few sequences that the parser and the terminal core take
//! otherwise than xterm does, before the parser reads them.
//!
//! | In the output | What the parser gets |
//! |---|---|
//! | the alternate screen as mode 47 or 1047 | mode 1049, the only one the core knows |
//! | mode 3, the column mode | nothing: the core clears the screen for it, and xterm ignores it unless its user allowed it |
//! | the mark of a frame (mode 2026) with other modes in one sequence | the other modes, then the mark on its own: the parser takes no other form for the end of a frame |
//! | a soft reset, `CSI ! p` | the same and what it does, spelled out: the core ignores it |
//! | `CSI 21 m`, a double underline | the same as `CSI 4:2 m`: the parser takes 21 for the end of bold |
//! | `CSI 3 J` inside a frame | nothing: a program that redraws would wipe the scrollback |
//! | `CSI 2 J` inside a frame | a clear that does not push the old screen up into the scrollback |
//! | an operating system command that is longer than any use for one | its first part, made void: the parser keeps all of it in memory |
//!
//! Everything else goes through byte for byte. It is not even copied, unless
//! something in the same read was rewritten or the read began in the middle
//! of a sequence or a character. How the output is cut into reads makes no
//! difference to what the parser gets, and no read it gets ends in the middle
//! of a character: it can lose the one after that.

use std::borrow::Cow;
use std::time::{Duration, Instant};

use crate::clipboard::OSC52_MAX_BYTES;

/// The longest sequence that is looked at. One that has not ended by then is
/// none of those above, and goes through as it is.
const LONGEST_SEQUENCE: usize = 64;

/// How much of the output is looked over at once for anything to see to.
const BLOCK: usize = 512;

/// How long a redraw is taken to last when nothing says that it has ended.
///
/// A slow connection can stretch a frame beyond the time it is held back for.
/// What is left of it is still a redraw. A program that died in the middle of
/// one has no say over a clear that the user asks for later.
const LONGEST_REDRAW: Duration = Duration::from_secs(1);

/// The longest operating system command the parser gets whole. Base64 makes
/// four bytes of three, so this has room for the largest text that a program
/// may put on the clipboard. What is too large by less than that is turned
/// away by its size once it is decoded.
const LONGEST_OSC: usize = OSC52_MAX_BYTES / 5 * 7;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;

const COLUMN_MODE: u16 = 3;
const ALTERNATE_SCREEN: &[u8] = b"1049";
const BRACKETED_PASTE: u16 = 2004;
const FRAME: u16 = 2026;

/// What a soft reset does, for a terminal core that does not know it. It is
/// what xterm.js makes of one: insert mode, application keys, origin mode,
/// focus reports and bracketed paste go off, wrapping and the cursor come on,
/// and the cursor's style, the colours, the character sets and the margins are
/// the first ones again. The cursor stays where it is, which taking the
/// margins away would change.
///
/// Keeping its place takes the one place the core can save, and the colours
/// and the character sets go there with it. They are the first ones by then,
/// so `ESC 8` brings none of the old ones back. But with no `ESC 7` since the
/// reset it goes to that place, and not to the top left corner.
pub(crate) const SOFT_RESET: &[u8] = b"\x1b[!p\x1b[4l\x1b[?1;6;1004;2004l\x1b[?7;25h\x1b>\x1b[0 q\
\x1b[m\x1b(B\x1b)B\x0f\x1b7\x1b[r\x1b8";

/// Clears the screen and leaves the scrollback and the cursor alone: erases what
/// is above and below the cursor, then scrolls what is left inside the margins
/// out at the bottom.
///
/// Something is left when the cursor is in the second row: the core forgets the
/// first one then. That row stays if it is outside the margins as well. The
/// erases come first because they also undo the selection of what they erase,
/// and the scroll would move it on.
const CLEAR_IN_PLACE: &[u8] = b"\x1b[1J\x1b[J\x1b[65535T";

/// Clears the screen for tmux, which is in the first place of it then. The
/// erase that the core has for this takes the screen up into the scrollback,
/// and one empty row where there is nothing at all.
const CLEAR_BEFORE_A_DRAWING: &[u8] = b"\x1b[1J\x1b[J";

/// Ends an operating system command so that nothing comes of it: no text and
/// no base64 has this byte in it.
const VOID: &[u8] = b"\xff\x07";

/// What became of one read of a program's output.
#[derive(Debug)]
pub struct Filtered<'a> {
    /// What the parser gets.
    pub bytes: Cow<'a, [u8]>,
    /// Bracketed paste was switched on somewhere in this read.
    pub asked_for_bracketed_paste: bool,
    /// The size of a text that was to go on the clipboard and is so large
    /// that the parser did not get it.
    pub oversized_copy: Option<usize>,
    /// A frame began somewhere in this read.
    pub began_a_frame: bool,
}

/// See the module's documentation.
#[derive(Debug, Default)]
pub struct Prefilter {
    /// The start of the sequence or the character that the last read was cut
    /// off in.
    cut_off: Vec<u8>,
    /// When the frame that is being drawn began.
    redraw_since: Option<Instant>,
    /// The operating system command that the output is in the middle of.
    osc: Option<OscString>,
    /// How many more times a clear of the screen leaves the scrollback alone.
    /// For tmux, which clears the screen when a client attaches and then draws
    /// every row of it.
    pub(crate) clears_in_place: usize,
}

impl Prefilter {
    /// One whose first `clears` of the screen leave the scrollback alone.
    pub(crate) fn clearing_in_place(clears: usize) -> Self {
        Self {
            clears_in_place: clears,
            ..Self::default()
        }
    }

    /// Says what the parser is to get for `read`, the next bytes of a
    /// program's output.
    pub fn rewrite<'a>(&mut self, read: &'a [u8]) -> Filtered<'a> {
        let cut_off = std::mem::take(&mut self.cut_off);
        let rejoined = (!cut_off.is_empty()).then(|| [&cut_off, read].concat());
        let input = rejoined.as_deref().unwrap_or(read);

        let mut asked_for_bracketed_paste = false;
        let mut oversized_copy = None;
        let mut began_a_frame = false;
        // What was rewritten, and how much of the input has gone into it.
        let mut out = Vec::new();
        let mut taken = 0;
        let mut at = 0;
        let mut looked_over = 0;
        let mut end = input.len();
        while at < input.len() {
            if let Some(osc) = &mut self.osc {
                let rest = &input[at..];
                let length = rest.iter().position(ends_osc).unwrap_or(rest.len());
                let was_void = osc.is_void();
                let fits = osc.add(&rest[..length]);
                if osc.is_void() {
                    out.extend_from_slice(&input[taken..at + fits]);
                    if !was_void {
                        out.extend_from_slice(VOID);
                    }
                    taken = at + length;
                }
                at += length;
                if let Some(&terminator) = input.get(at) {
                    // ESC also begins the next sequence and stays for it.
                    at += usize::from(terminator != ESC);
                    if osc.is_void() {
                        oversized_copy = osc.copied().or(oversized_copy);
                        taken = at;
                    }
                    self.osc = None;
                }
                continue;
            }

            if at >= looked_over {
                looked_over = at + BLOCK;
                if let Some(ahead) = input.get(at..looked_over + LONGEST_SEQUENCE)
                    && !may_need_rewriting(
                        ahead,
                        self.redraw_since.is_some() || self.clears_in_place > 0,
                    )
                {
                    at = looked_over;
                    continue;
                }
            }
            let block = &input[at..looked_over.min(input.len())];
            let Some(next) = block.iter().position(|&byte| byte == ESC) else {
                at += block.len();
                continue;
            };
            at += next;
            let (length, instead) = match read_sequence(&input[at..]) {
                Sequence::CutOff => {
                    self.cut_off.extend_from_slice(&input[at..]);
                    end = at;
                    break;
                }
                Sequence::Osc => {
                    self.osc = Some(OscString::default());
                    (2, None)
                }
                Sequence::Other { length } => (length, None),
                Sequence::Style { given, length } => (length, double_underline(given)),
                Sequence::SoftReset { length } => (length, Some(Cow::Borrowed(SOFT_RESET))),
                Sequence::Erase { what, length } => (length, self.erase(what)),
                Sequence::PrivateModes { modes, set, length } => {
                    asked_for_bracketed_paste |= set && contains(modes, BRACKETED_PASTE);
                    if contains(modes, FRAME) {
                        began_a_frame |= set;
                        self.redraw_since = set.then(Instant::now);
                    }
                    (length, private_modes(modes, set))
                }
            };
            if let Some(instead) = instead {
                out.extend_from_slice(&input[taken..at]);
                out.extend_from_slice(&instead);
                taken = at + length;
            }
            at += length;
        }
        if self.cut_off.is_empty() && self.osc.is_none() {
            let start = end - unfinished_character(&input[taken..end]);
            self.cut_off.extend_from_slice(&input[start..end]);
            end = start;
        }

        let bytes = if taken > 0 {
            out.extend_from_slice(&input[taken..end]);
            Cow::Owned(out)
        } else if let Some(mut whole) = rejoined {
            whole.truncate(end);
            Cow::Owned(whole)
        } else {
            Cow::Borrowed(&read[..end])
        };
        Filtered {
            bytes,
            asked_for_bracketed_paste,
            oversized_copy,
            began_a_frame,
        }
    }

    /// The program that was drawing is gone: a prompt has begun.
    pub fn end_redraw(&mut self) {
        self.redraw_since = None;
    }

    /// The last read was cut off in the middle of a sequence.
    pub(crate) fn is_inside_a_sequence(&self) -> bool {
        self.osc.is_some() || self.cut_off.first() == Some(&ESC)
    }

    /// What to do instead of an erase of the screen.
    fn erase(&mut self, what: u16) -> Option<Cow<'static, [u8]>> {
        if what == 2 && self.clears_in_place > 0 {
            self.clears_in_place -= 1;
            return Some(Cow::Borrowed(CLEAR_BEFORE_A_DRAWING));
        }
        let redraws = || {
            self.redraw_since
                .is_some_and(|since| since.elapsed() < LONGEST_REDRAW)
        };
        match what {
            2 if redraws() => Some(Cow::Borrowed(CLEAR_IN_PLACE)),
            3 if redraws() => Some(Cow::Borrowed(&[])),
            _ => None,
        }
    }
}

/// False when none of the sequences that are seen to begins in `bytes`, up to
/// the last [`LONGEST_SEQUENCE`] of them. `redraws`: erases are among them.
///
/// What is looked for is the part that has to be in each of them, whatever
/// parameters a program gives it.
///
/// Text, colours and cursor movements are most of what there is, and to read
/// them one by one takes a good part of the time that the parser needs for
/// them. This looks at every byte and never branches, so that the compiler
/// makes it look at many at once.
fn may_need_rewriting(bytes: &[u8], redraws: bool) -> bool {
    let begins = |byte: u8, next: u8, third: u8| {
        ((byte == ESC) & (next == b']'))
            | ((byte == b'[') & (next == b'?'))
            | ((byte == b'!') & (next == b'p'))
            | ((byte == b'J') & redraws)
            | (((byte == b'[') | (byte == b';')) & (next == b'2') & (third == b'1'))
    };
    let last = match bytes {
        [.., byte, next] => begins(*byte, *next, 0),
        _ => false,
    };
    bytes
        .windows(3)
        .fold(last, |found, at| found | begins(at[0], at[1], at[2]))
}

/// How many bytes at the end of `bytes` begin a character whose rest has not
/// come yet.
fn unfinished_character(bytes: &[u8]) -> usize {
    for (after, byte) in bytes.iter().rev().take(3).enumerate() {
        let length = match byte {
            // Not the first byte of one.
            0x80..=0xbf => continue,
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => 0,
        };
        let there = after + 1;
        return if there < length { there } else { 0 };
    }
    0
}

/// Splits the parameters of a sequence.
fn parameters(all: &[u8]) -> impl Iterator<Item = &[u8]> {
    all.split(|&byte| byte == b';')
}

/// The number of one parameter, read as the parser reads it: an empty one is
/// 0, and what follows a colon is not part of it.
fn number(parameter: &[u8]) -> u16 {
    parameter
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .fold(0, |number: u16, digit| {
            number
                .saturating_mul(10)
                .saturating_add(u16::from(digit - b'0'))
        })
}

fn contains(modes: &[u8], mode: u16) -> bool {
    parameters(modes).any(|parameter| number(parameter) == mode)
}

/// What to give the parser instead of a sequence that sets colors and styles,
/// if one of those is the double underline.
fn double_underline(given: &[u8]) -> Option<Cow<'static, [u8]>> {
    // Other numbers are far more common.
    if !given.windows(2).any(|pair| pair == b"21") {
        return None;
    }
    let mut found = false;
    let mut styles: Vec<&[u8]> = parameters(given).collect();
    let mut at = 0;
    while let Some(style) = styles.get_mut(at) {
        at += match *style {
            b"21" => {
                (*style, found) = (b"4:2", true);
                1
            }
            // The numbers of a color follow: one of the 256, or three parts.
            b"38" | b"48" | b"58" => match styles.get(at + 1) {
                Some(&b"5") => 3,
                Some(&b"2") => 5,
                _ => 1,
            },
            _ => 1,
        };
    }
    found.then(|| Cow::Owned([b"\x1b[", styles.join(&b';').as_slice(), b"m"].concat()))
}

/// What to give the parser instead of a sequence that sets or resets private
/// modes, if it cannot have it as it is.
fn private_modes(modes: &[u8], set: bool) -> Option<Cow<'static, [u8]>> {
    let frame = contains(modes, FRAME);
    let as_they_are = !parameters(modes)
        .any(|parameter| matches!(number(parameter), COLUMN_MODE | 47 | 1047 | FRAME));
    if as_they_are || modes == b"2026" {
        return None;
    }
    let kept: Vec<&[u8]> = parameters(modes)
        .filter_map(|parameter| match number(parameter) {
            COLUMN_MODE | FRAME => None,
            47 | 1047 => Some(ALTERNATE_SCREEN),
            _ => Some(parameter),
        })
        .collect();
    let last = if set { b"h" } else { b"l" };
    let mut instead = Vec::new();
    if !kept.is_empty() {
        instead = [b"\x1b[?", kept.join(&b';').as_slice(), last].concat();
    }
    if frame {
        instead.extend_from_slice(b"\x1b[?2026");
        instead.extend_from_slice(last);
    }
    Some(Cow::Owned(instead))
}

/// A sequence, as far as this module has to tell them apart.
enum Sequence<'a> {
    /// The read ends before it can be told what it is.
    CutOff,
    /// Nothing to see to: this many bytes of it have been looked at.
    Other { length: usize },
    /// `CSI ? Pm h` and `CSI ? Pm l`.
    PrivateModes {
        modes: &'a [u8],
        set: bool,
        length: usize,
    },
    /// `CSI Ps J`.
    Erase { what: u16, length: usize },
    /// `CSI Pm m`.
    Style { given: &'a [u8], length: usize },
    /// `CSI ! p`, with or without a parameter.
    SoftReset { length: usize },
    /// `ESC ]`, the start of an operating system command.
    Osc,
}

/// Reads the sequence at the start of `bytes`, which begin with ESC.
///
/// An ESC breaks off whatever the parser is in the middle of, so it starts a
/// sequence wherever it stands, inside a string as well.
fn read_sequence(bytes: &[u8]) -> Sequence<'_> {
    let bytes = &bytes[..bytes.len().min(LONGEST_SEQUENCE)];
    let unfinished = if bytes.len() < LONGEST_SEQUENCE {
        Sequence::CutOff
    } else {
        Sequence::Other {
            length: bytes.len(),
        }
    };
    let body = match bytes.get(1) {
        Some(b'[') => &bytes[2..],
        Some(b']') => return Sequence::Osc,
        Some(_) => return Sequence::Other { length: 1 },
        None => return unfinished,
    };
    let (private, body) = match body.strip_prefix(b"?") {
        Some(body) => (true, body),
        None => (false, body),
    };
    let end = body
        .iter()
        .position(|byte| !matches!(byte, b'0'..=b';'))
        .unwrap_or(body.len());
    let (given, rest) = body.split_at(end);
    // Up to the byte behind the parameters, and not with it: it can be the
    // ESC of the next sequence.
    let length = bytes.len() - rest.len();
    match rest {
        [] => unfinished,
        [last @ (b'h' | b'l'), ..] if private => Sequence::PrivateModes {
            modes: given,
            set: *last == b'h',
            length: length + 1,
        },
        [b'J', ..] if !private => Sequence::Erase {
            what: parameters(given).next().map_or(0, number),
            length: length + 1,
        },
        [b'm', ..] if !private => Sequence::Style {
            given,
            length: length + 1,
        },
        [b'!'] if !private => unfinished,
        [b'!', b'p', ..] if !private => Sequence::SoftReset { length: length + 2 },
        _ => Sequence::Other { length },
    }
}

/// True for the bytes at which the parser ends an operating system command.
fn ends_osc(byte: &u8) -> bool {
    matches!(*byte, BEL | 0x18 | 0x1a | ESC)
}

/// An operating system command, as far as it has come.
#[derive(Debug, Default)]
struct OscString {
    /// How long it is.
    length: usize,
    /// Its first bytes, which say what it is about.
    start: [u8; 16],
    /// How many bytes there are to it. The parser skips control codes, so a
    /// program can break the lines of its base64.
    bytes: usize,
    /// How many `=` it ends in, which is how base64 fills up its last group.
    padding: usize,
}

impl OscString {
    /// Takes in its next part. Says how much of that the parser can have.
    fn add(&mut self, part: &[u8]) -> usize {
        let fits = LONGEST_OSC.saturating_sub(self.length).min(part.len());
        self.length += part.len();
        let kept = || part.iter().filter(|byte| **byte >= b' ');
        for (slot, byte) in self.start.iter_mut().skip(self.bytes).zip(kept()) {
            *slot = *byte;
        }
        let more = kept().count();
        let padding = kept().rev().take_while(|byte| **byte == b'=').count();
        self.padding = if padding == more {
            self.padding + padding
        } else {
            padding
        };
        self.bytes += more;
        fits
    }

    /// True when it is longer than the parser may have it.
    fn is_void(&self) -> bool {
        self.length > LONGEST_OSC
    }

    /// The size of the text it puts on the clipboard, if that is what it does.
    fn copied(&self) -> Option<usize> {
        let target_and_text = self.start.strip_prefix(b"52;")?;
        let target = target_and_text.iter().position(|&byte| byte == b';')?;
        // With no target named the clipboard is meant.
        if !matches!(target_and_text.first(), Some(b'c' | b';')) {
            return None;
        }
        let before = b"52;".len() + target + 1;
        Some(self.bytes.saturating_sub(before + self.padding) * 3 / 4)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the parser gets for `reads`, all in one.
    fn through(filter: &mut Prefilter, reads: &[&[u8]]) -> Vec<u8> {
        reads
            .iter()
            .flat_map(|read| filter.rewrite(read).bytes.into_owned())
            .collect()
    }

    /// Output as text, with ESC as `^`.
    fn shown(bytes: &[u8]) -> String {
        String::from_utf8_lossy(bytes).replace('\x1b', "^")
    }

    /// Numbers that are the same in every run.
    struct Dice(u64);

    impl Dice {
        fn roll(&mut self, sides: usize) -> usize {
            self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005);
            self.0 = self.0.wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) as usize % sides
        }

        /// A stream of up to `most` of `parts`.
        fn stream(&mut self, parts: &[&[u8]], most: usize) -> Vec<u8> {
            (0..1 + self.roll(most))
                .flat_map(|_| parts[self.roll(parts.len())].iter().copied())
                .collect()
        }

        /// `stream` in reads of up to `longest` bytes.
        fn reads<'a>(&mut self, mut stream: &'a [u8], longest: usize) -> Vec<&'a [u8]> {
            let mut reads = Vec::new();
            while !stream.is_empty() {
                let (read, rest) = stream.split_at(1 + self.roll(longest.min(stream.len())));
                reads.push(read);
                stream = rest;
            }
            reads
        }
    }

    /// What programs write that nothing is rewritten in, whole and in pieces
    /// that can come to stand next to any other.
    const LEFT_ALONE: &[&[u8]] = &[
        b"text ",
        "é中\u{1f600}".as_bytes(),
        b"\r\n",
        b"\x07",
        b"\x18",
        b"\x1a",
        b"12;5",
        b";",
        b":",
        b"m",
        b"H",
        b"\x1b",
        b"\x1b\x1b",
        b"\x1b7\x1b8",
        b"\x1b(0",
        b"\x1b[",
        b"\x1b[?",
        b"\x1b[12",
        b"\x1b[?12;",
        b"\x1b[H",
        b"\x1b[J",
        b"\x1b[1J",
        b"\x1b[2J",
        b"\x1b[3J",
        b"\x1b[?3J",
        b"\x1b[38;2;10;20;30m",
        b"\x1b[38:2::10:20:30m",
        b"\x1b[0;1;4m",
        b"\x1b[121;210m",
        b"\x1b[38;5;21m",
        b"\x1b[1;48;2;21;21;21;4m",
        b"\x1b[58:5:21m",
        b"\x1b[21;1H",
        b"\x1b[2 q",
        b"\x1b[>4;2m",
        b"\x1b[!q",
        b"\x1b[?1049h",
        b"\x1b[?1049l",
        b"\x1b[?1;25;2004h",
        b"\x1b[?470h",
        b"\x1b[?47$p",
        b"\x1b[?47s",
        b"\x1b[?2026$p",
        b"\x1b[2026h",
        b"\x1b[3h",
        b"\x1b]0;a title\x07",
        b"\x1b]8;;https://example.com/\x1b\\",
        b"\x1b]52;c;aGk=\x07",
        b"\x1b]133;A\x07",
        b"\x1b]",
        b"\x1bP+q544e\x1b\\",
        b"\x1b_Gi=1;AAAA\x1b\\",
    ];

    /// What is rewritten wherever it stands, and what becomes of it.
    const REWRITTEN: &[(&[u8], &[u8])] = &[
        (b"\x1b[?47h", b"\x1b[?1049h"),
        (b"\x1b[?47l", b"\x1b[?1049l"),
        (b"\x1b[?1047h", b"\x1b[?1049h"),
        (b"\x1b[?1;47;25h", b"\x1b[?1;1049;25h"),
        (b"\x1b[?0047h", b"\x1b[?1049h"),
        (b"\x1b[?25;2026h", b"\x1b[?25h\x1b[?2026h"),
        (b"\x1b[?2026;25l", b"\x1b[?25l\x1b[?2026l"),
        (b"\x1b[?2026;2026l", b"\x1b[?2026l"),
        (b"\x1b[?02026h", b"\x1b[?2026h"),
        (b"\x1b[?2026:1h", b"\x1b[?2026h"),
        (b"\x1b[?3l", b""),
        (b"\x1b[?3;4l", b"\x1b[?4l"),
        (b"\x1b[21m", b"\x1b[4:2m"),
        (b"\x1b[1;21;21;31m", b"\x1b[1;4:2;4:2;31m"),
        (b"\x1b[38;5;21;21m", b"\x1b[38;5;21;4:2m"),
        (b"\x1b[48;2;21;21;21;21m", b"\x1b[48;2;21;21;21;4:2m"),
        (b"\x1b[38:5:21;21m", b"\x1b[38:5:21;4:2m"),
        (b"\x1b[!p", SOFT_RESET),
        // The parser takes a parameter in it for nothing.
        (b"\x1b[0!p", SOFT_RESET),
        (b"\x1b[;12!p", SOFT_RESET),
        // A sequence that breaks another off, and one inside a string.
        (b"\x1b[?4\x1b[?47h", b"\x1b[?4\x1b[?1049h"),
        (b"\x1b]0;a\x1b[?47h", b"\x1b]0;a\x1b[?1049h"),
    ];

    /// `length` bytes of what programs write most, cut off wherever that is.
    fn colours(length: usize) -> Vec<u8> {
        let some = b"\x1b[1;38;5;160merror\x1b[m: 12 \x1b[4mJobs\x1b[24m\r\n";
        some.iter().copied().cycle().take(length).collect()
    }

    #[test]
    fn what_needs_no_rewriting_is_neither_changed_nor_copied() {
        let mut dice = Dice(1);
        for _ in 0..2_000 {
            let stream = dice.stream(LEFT_ALONE, 8);
            for cut in 0..=stream.len() {
                let mut filter = Prefilter::default();
                let (first, second) = stream.split_at(cut);
                let before = filter.rewrite(first);
                assert!(matches!(before.bytes, Cow::Borrowed(_)), "{}", shown(first));
                let mut got = before.bytes.into_owned();
                // A read is copied only to put the start of a sequence or a
                // character back in front of it.
                let waiting = !filter.cut_off.is_empty();
                let after = filter.rewrite(second);
                assert_eq!(matches!(after.bytes, Cow::Owned(_)), waiting);
                got.extend_from_slice(&after.bytes);
                got.extend_from_slice(&filter.cut_off);
                assert_eq!(shown(&got), shown(&stream), "cut at {cut}");
                assert!(filter.cut_off.len() < LONGEST_SEQUENCE);
            }
        }
    }

    #[test]
    fn how_the_output_is_cut_into_reads_makes_no_difference() {
        let mut parts = LEFT_ALONE.to_vec();
        parts.extend_from_slice(&[
            b"\x1b[?47h",
            b"\x1b[?1;1047l",
            b"\x1b[?3;4l",
            b"\x1b[!p",
            b"\x1b[!",
            b"!p",
            b"p",
            b"J",
            b"h",
            b"l",
            b"47",
            b"2026",
            b"\x1b[?2026h",
            b"\x1b[?2026l",
            b"\x1b[?25;2026h",
            b"\x1b[?2026;25l",
            b"\x1b[03;1J",
            b"\x1b[?111111111;222222222;333333333;444444444;555555555;666666666;47h",
        ]);
        // Enough between them that whole blocks have nothing in them.
        let some = [colours(300), colours(BLOCK), colours(3 * BLOCK)];
        parts.extend(some.iter().map(Vec::as_slice));
        let mut dice = Dice(2);
        let mut rewritten = 0;
        for _ in 0..4_000 {
            let stream = dice.stream(&parts, 24);
            let whole = through(&mut Prefilter::default(), &[&stream]);
            rewritten += usize::from(!stream.starts_with(&whole));
            for longest in [1, 3, 40] {
                let reads = dice.reads(&stream, longest);
                let got = through(&mut Prefilter::default(), &reads);
                assert_eq!(shown(&got), shown(&whole), "{}", shown(&stream));
            }
        }
        assert!(rewritten > 2_000, "most of them have something to rewrite");
    }

    #[test]
    fn a_sequence_is_rewritten_wherever_it_is_cut() {
        for (sequence, instead) in REWRITTEN {
            let stream = [b"a", *sequence, b"b"].concat();
            let expected = [b"a", *instead, b"b"].concat();
            for first in 0..=stream.len() {
                for second in first..=stream.len() {
                    let reads = [&stream[..first], &stream[first..second], &stream[second..]];
                    assert_eq!(
                        shown(&through(&mut Prefilter::default(), &reads)),
                        shown(&expected),
                        "{} cut at {first} and {second}",
                        shown(&stream)
                    );
                }
            }
        }
    }

    #[test]
    fn a_sequence_is_rewritten_wherever_it_is_in_a_read() {
        let behind = colours(2 * BLOCK);
        // Only an erase has to stand in a frame. The colours have a J in them,
        // and in a frame no block that has one is passed over.
        let erase: (&[u8], &[u8]) = (b"\x1b[2J", CLEAR_IN_PLACE);
        let alone = REWRITTEN.iter().map(|case| (&b""[..], case));
        for (start, (sequence, instead)) in alone.chain([(&b"\x1b[?2026h"[..], &erase)]) {
            for before in 0..=2 * BLOCK {
                let before = [start, &colours(before)[..]].concat();
                let stream = [&before, *sequence, &behind].concat();
                let expected = [&before, *instead, &behind].concat();
                let got = through(&mut Prefilter::default(), &[&stream]);
                assert!(got == expected, "{} {}", before.len(), shown(sequence));
            }
        }
    }

    #[test]
    fn no_read_the_parser_gets_ends_in_the_middle_of_a_character() {
        let text = "é中\u{1f600}é中\u{1f600}".as_bytes();
        for first in 0..=text.len() {
            for second in first..=text.len() {
                let mut filter = Prefilter::default();
                let mut got = Vec::new();
                for read in [&text[..first], &text[first..second], &text[second..]] {
                    let filtered = filter.rewrite(read);
                    assert!(std::str::from_utf8(&filtered.bytes).is_ok());
                    got.extend_from_slice(&filtered.bytes);
                }
                assert_eq!(got, text, "cut at {first} and {second}");
            }
        }
        // What is no character goes through, and is held back for no longer
        // than a character would be.
        for (bytes, waiting) in [
            (&b"caf\xe9"[..], 1),
            (b"\xf0\x9f\x98", 3),
            (b"\xf0\x9f\x98\x80", 0),
            (b"\xff", 0),
            (b"\xc1", 0),
            (b"\xf5", 0),
            (b"\x80\x80\x80\x80", 0),
            (b"\xe9\x80\x80\x80", 0),
            (b"\xe9 ", 0),
        ] {
            let mut filter = Prefilter::default();
            let mut got = filter.rewrite(bytes).bytes.into_owned();
            assert_eq!(filter.cut_off.len(), waiting, "{bytes:?}");
            got.extend_from_slice(&filter.rewrite(b" next").bytes);
            assert_eq!(got, [bytes, b" next"].concat());
        }
        // Inside a string the parser takes byte by byte.
        let mut filter = Prefilter::default();
        assert_eq!(filter.rewrite(b"\x1b]0;\xc3").bytes, &b"\x1b]0;\xc3"[..]);
        assert_eq!(filter.rewrite(b"\xa9\x07").bytes, &b"\xa9\x07"[..]);
    }

    #[test]
    fn a_sequence_that_does_not_end_is_not_held_back_for_long() {
        let long = [b"\x1b[?".as_slice(), b"1;".repeat(40).as_slice()].concat();
        let mut filter = Prefilter::default();
        let mut got = Vec::new();
        for byte in &long {
            got.extend_from_slice(&filter.rewrite(&[*byte]).bytes);
            assert!(filter.cut_off.len() < LONGEST_SEQUENCE);
        }
        assert_eq!(got, long);
        // And one of that length is left as it is in one piece, too.
        let whole = [long.as_slice(), b"47h"].concat();
        assert_eq!(through(&mut Prefilter::default(), &[&whole]), whole);
    }

    #[test]
    fn an_erase_is_another_one_while_a_program_redraws() {
        const FRAME_STARTS: &[u8] = b"\x1b[?2026h";
        const FRAME_ENDS: &[u8] = b"\x1b[?2026l";
        const SCREEN: &[u8] = b"\x1b[2J";
        const SCROLLBACK: &[u8] = b"\x1b[3J";
        let mut filter = Prefilter::default();
        let erase = |filter: &mut Prefilter| {
            [SCREEN, SCROLLBACK, b"\x1b[3;1J", b"\x1b[1J"]
                .map(|erase| shown(&through(filter, &[erase])))
        };
        let as_they_are = ["^[2J", "^[3J", "^[3;1J", "^[1J"].map(String::from);
        let in_a_redraw = [&shown(CLEAR_IN_PLACE), "", "", "^[1J"].map(String::from);

        assert_eq!(erase(&mut filter), as_they_are);
        through(&mut filter, &[FRAME_STARTS]);
        assert_eq!(erase(&mut filter), in_a_redraw);
        through(&mut filter, &[FRAME_ENDS]);
        assert_eq!(erase(&mut filter), as_they_are);
        // The marks count in whatever company they come.
        through(&mut filter, &[b"\x1b[?25;2026h"]);
        assert_eq!(erase(&mut filter), in_a_redraw);
        through(&mut filter, &[b"\x1b[?2026;25l"]);
        assert_eq!(erase(&mut filter), as_they_are);

        // A prompt ends a redraw that nobody ended.
        through(&mut filter, &[FRAME_STARTS]);
        filter.end_redraw();
        assert_eq!(erase(&mut filter), as_they_are);
        // So does time, where there are no marks to tell of a prompt.
        through(&mut filter, &[FRAME_STARTS]);
        filter.redraw_since = Instant::now().checked_sub(LONGEST_REDRAW);
        assert!(filter.redraw_since.is_some());
        assert_eq!(erase(&mut filter), as_they_are);
    }

    #[test]
    fn a_request_for_bracketed_paste_is_noticed() {
        let asks = |read: &[u8]| Prefilter::default().rewrite(read).asked_for_bracketed_paste;
        assert!(asks(b"\x1b[?2004h"));
        assert!(asks(b"% \x1b[?1004;2004h and \x1b[?2004l"));
        assert!(asks(b"\x1b[?2026h\x1b[?2004h"));
        for none in [
            &b"\x1b[?2004l"[..],
            b"\x1b[2004h",
            b"\x1b[?2004$p",
            b"\x1b[?12004h",
            b"\x1b[!p",
            b"2004h",
        ] {
            assert!(!asks(none), "{}", shown(none));
        }
        // It counts for the read that completes it.
        let mut filter = Prefilter::default();
        assert!(!filter.rewrite(b"\x1b[?20").asked_for_bracketed_paste);
        assert!(filter.rewrite(b"04h").asked_for_bracketed_paste);
        assert!(!filter.rewrite(b"x").asked_for_bracketed_paste);
    }

    /// A request to copy `text`, its base64 broken into lines of 76.
    fn copy_request(target: &str, text: &[u8], end: &[u8]) -> Vec<u8> {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(text);
        let mut request = format!("\x1b]52;{target};").into_bytes();
        for line in encoded.as_bytes().chunks(76) {
            request.extend_from_slice(line);
            request.push(b'\n');
        }
        request.extend_from_slice(end);
        request
    }

    #[test]
    fn a_command_larger_than_any_use_for_it_does_not_reach_the_parser() {
        let large = vec![b'x'; 4 * 1024 * 1024];
        for (target, end, told) in [
            ("c", &b"\x07"[..], Some(large.len())),
            ("", b"\x1b\\", Some(large.len())),
            ("c=", b"\x18", Some(large.len())),
            ("p", b"\x07", None),
        ] {
            let stream = [b"a", &copy_request(target, &large, end)[..], b"b"].concat();
            let reads: Vec<&[u8]> = stream.chunks(64 * 1024).collect();
            let mut filter = Prefilter::default();
            let mut got = Vec::new();
            let mut sizes = Vec::new();
            for read in &reads {
                let filtered = filter.rewrite(read);
                got.extend_from_slice(&filtered.bytes);
                sizes.extend(filtered.oversized_copy);
            }
            assert_eq!(sizes, Vec::from_iter(told), "{target:?}");
            // What the parser gets is cut short, made void and ended. The
            // text around it is there, and the rest of it is not.
            let (kept, rest) = got.split_at(b"a\x1b]".len() + LONGEST_OSC);
            assert_eq!(kept, &stream[..kept.len()]);
            let after = if end == b"\x1b\\" {
                &b"\x1b\\b"[..]
            } else {
                b"b"
            };
            assert_eq!(rest, [VOID, after].concat(), "{target:?}");
            // However it is read.
            assert_eq!(through(&mut Prefilter::default(), &[&stream]), got);
        }
    }

    #[test]
    fn a_text_that_may_be_copied_reaches_the_parser_whole() {
        let most = vec![b'x'; OSC52_MAX_BYTES];
        let request = copy_request("c", &most, b"\x07");
        let mut filter = Prefilter::default();
        let filtered = filter.rewrite(&request);
        assert!(matches!(filtered.bytes, Cow::Borrowed(_)));
        assert_eq!(filtered.oversized_copy, None);
        // A long title goes the way of a long text, and nobody is told.
        let title = [b"\x1b]0;", &most[..], &most[..], b"\x07after"].concat();
        let filtered = filter.rewrite(&title);
        assert_eq!(filtered.oversized_copy, None);
        assert!(filtered.bytes.ends_with(&[VOID, b"after"].concat()));
        assert!(filtered.bytes.len() < LONGEST_OSC + 20);
    }
}
