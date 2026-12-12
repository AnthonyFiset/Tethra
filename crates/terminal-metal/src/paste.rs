//! What a paste may write to a PTY, and when the user is asked first.
//!
//! Pasted text comes from outside the terminal and is written as if it had
//! been typed, so it is cleaned before it is sent: nothing in it may end the
//! bracket a paste is wrapped in, start a control sequence or press a control
//! key. The xterm.js path applies the same rule, so that both engines send
//! the same bytes for the same text.

use serde::{Deserialize, Serialize};

/// A paste larger than this is asked about, whatever receives it.
pub const PASTE_CONFIRM_BYTES: usize = 1024 * 1024;
/// A paste larger than this is refused.
pub const PASTE_MAX_BYTES: usize = 64 * 1024 * 1024;

/// A paste leaves the terminal in one message and is written to the PTY in
/// pieces of at most this many bytes, so that a large one does not overflow
/// the buffers on the way.
pub const PASTE_PIECE_BYTES: usize = 4096;

/// How much text the rounds of sequence removal may read in all, for one
/// paste.
const SCAN_BUDGET: usize = 64 * 1024 * 1024;
/// The fewest and the most rounds a text gets.
const MIN_ROUNDS: usize = 8;
const MAX_ROUNDS: usize = 256;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;

/// How many rounds of sequence removal a text gets.
///
/// Removing one sequence can join the text around it into another, so the
/// removal is repeated until nothing changes: once for every sequence that is
/// nested inside another, which ordinary text never has. Each round reads all
/// of the text. One built to need many rounds gets fewer the larger it is, so
/// that cleaning the largest paste stays a matter of moments; what the rounds
/// leave is finished by the final sweep, which leaves no ESC in any case.
///
/// The size is counted in UTF-16 units, as it is on the xterm.js path, so
/// that both give a text the same number of rounds.
fn removal_rounds(text: &str) -> usize {
    // A text this short gets all of them however its size is counted.
    if text.len() <= SCAN_BUDGET / MAX_ROUNDS {
        return MAX_ROUNDS;
    }
    (SCAN_BUDGET / utf16_len(text)).clamp(MIN_ROUNDS, MAX_ROUNDS)
}

/// The length of `text` in UTF-16: one unit for each character, and a second
/// one for those that take four bytes in UTF-8.
fn utf16_len(text: &str) -> usize {
    text.bytes()
        .map(|b| usize::from(b & 0xc0 != 0x80) + usize::from(b >= 0xf0))
        .sum()
}

/// Whether `text` is too large to paste before any of it has been looked at:
/// every UTF-16 unit of it is at least one byte on the way to the PTY.
pub fn is_oversized(text: &str) -> bool {
    text.len() > PASTE_MAX_BYTES && utf16_len(text) > PASTE_MAX_BYTES
}

/// Clipboard text made safe to write to a PTY, and what was found on the way.
///
/// The text has LF line ends and holds no ESC, no C0 control other than TAB
/// and LF, no DEL and no C1 control. Printable text is never changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasteText {
    pub text: String,
    /// Lines in the text; see [`count_lines`].
    pub lines: usize,
    pub ends_with_newline: bool,
    /// How many control codes and control sequences were taken out.
    pub removed: usize,
    /// Whether the text held a bracketed-paste marker.
    pub had_paste_marker: bool,
}

impl PasteText {
    /// Size of the cleaned text in UTF-8.
    pub fn bytes(&self) -> usize {
        self.text.len()
    }

    /// The part of the text that is written. A receiver that takes a paste as
    /// one block gets all of it. One that does not never gets the line ends
    /// at the end, so the last line waits for the user's own Enter.
    pub fn body(&self, line_safe: bool) -> &str {
        if line_safe {
            &self.text
        } else {
            self.text.trim_end_matches('\n')
        }
    }
}

/// How many lines `text` holds. A line end at the very end closes the last
/// line; it does not start another.
pub fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.bytes().filter(|&b| b == b'\n').count() + 1
}

/// Cleans `input` for writing to a PTY.
///
/// Line ends become LF. Bracketed-paste markers and whole CSI, OSC, DCS, SOS,
/// PM and APC sequences are taken out as units, so that no `[31m` is left
/// behind, and this is repeated until the text stops changing. Two-character
/// escapes go next, and last every control code that is left, one at a time,
/// except TAB and LF.
pub fn sanitize_paste(input: &str) -> PasteText {
    let mut text = if input.contains('\r') {
        input.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        input.to_owned()
    };
    let mut removed = 0usize;
    let mut had_paste_marker = false;

    if text.as_bytes().contains(&ESC) {
        for _ in 0..removal_rounds(&text) {
            let markers = remove_sequences(&mut text, paste_marker_end);
            had_paste_marker |= markers > 0;
            let units = markers
                + remove_sequences(&mut text, csi_end)
                + remove_sequences(&mut text, osc_end)
                + remove_sequences(&mut text, string_end);
            removed += units;
            if units > 0 {
                continue;
            }
            // Only when no longer sequence is left: taking a short escape out
            // first could cut the head off a longer one and leave its tail.
            let escapes = remove_sequences(&mut text, short_escape_end);
            removed += escapes;
            if escapes == 0 {
                break;
            }
        }
    }

    if text.chars().any(is_removed_control) {
        let before = text.chars().count();
        text.retain(|c| !is_removed_control(c));
        removed += before - text.chars().count();
    }

    PasteText {
        lines: count_lines(&text),
        ends_with_newline: text.ends_with('\n'),
        text,
        removed,
        had_paste_marker,
    }
}

/// Every C0 control except TAB and LF, DEL, and the C1 range.
fn is_removed_control(c: char) -> bool {
    c.is_control() && c != '\t' && c != '\n'
}

/// Takes out every sequence `end_of` recognises, scanning once from the left,
/// and returns how many there were. `end_of(bytes, at)` is asked at each ESC
/// and answers with the index just past the sequence that starts there.
///
/// A sequence starts at an ESC and ends after an ASCII byte, before an ESC or
/// at the end of the text, so what is left is still whole characters.
fn remove_sequences(text: &mut String, end_of: fn(&[u8], usize) -> Option<usize>) -> usize {
    let bytes = text.as_bytes();
    let mut kept: Option<Vec<u8>> = None;
    let mut copied = 0;
    let mut count = 0;
    let mut at = 0;
    while let Some(offset) = bytes[at..].iter().position(|&b| b == ESC) {
        let start = at + offset;
        match end_of(bytes, start) {
            Some(end) => {
                let out = kept.get_or_insert_with(|| Vec::with_capacity(bytes.len()));
                out.extend_from_slice(&bytes[copied..start]);
                copied = end;
                at = end;
                count += 1;
            }
            None => at = start + 1,
        }
    }
    if let Some(mut out) = kept {
        out.extend_from_slice(&bytes[copied..]);
        *text = String::from_utf8_lossy(&out).into_owned();
    }
    count
}

/// `ESC [ 200 ~` and `ESC [ 201 ~`.
fn paste_marker_end(bytes: &[u8], at: usize) -> Option<usize> {
    let rest = &bytes[at..];
    let is_marker = rest.len() >= 6
        && &rest[1..4] == b"[20"
        && matches!(rest[4], b'0' | b'1')
        && rest[5] == b'~';
    is_marker.then_some(at + 6)
}

/// A complete CSI sequence: parameter bytes, intermediate bytes, a final byte.
fn csi_end(bytes: &[u8], at: usize) -> Option<usize> {
    if bytes.get(at + 1) != Some(&b'[') {
        return None;
    }
    let mut i = at + 2;
    while bytes.get(i).is_some_and(|b| (0x30..=0x3f).contains(b)) {
        i += 1;
    }
    while bytes.get(i).is_some_and(|b| (0x20..=0x2f).contains(b)) {
        i += 1;
    }
    bytes
        .get(i)
        .is_some_and(|b| (0x40..=0x7e).contains(b))
        .then_some(i + 1)
}

/// An OSC string up to its terminator. One that is never terminated runs to
/// the next ESC or to the end of the text.
fn osc_end(bytes: &[u8], at: usize) -> Option<usize> {
    if bytes.get(at + 1) != Some(&b']') {
        return None;
    }
    let mut i = at + 2;
    while bytes.get(i).is_some_and(|&b| b != BEL && b != ESC) {
        i += 1;
    }
    if bytes.get(i) == Some(&BEL) {
        i += 1;
    } else if bytes.get(i) == Some(&ESC) && bytes.get(i + 1) == Some(&b'\\') {
        i += 2;
    }
    Some(i)
}

/// A DCS, SOS, PM or APC string up to its terminator, or to the next ESC or
/// the end of the text.
fn string_end(bytes: &[u8], at: usize) -> Option<usize> {
    if !matches!(bytes.get(at + 1), Some(b'P' | b'X' | b'^' | b'_')) {
        return None;
    }
    let mut i = at + 2;
    while bytes.get(i).is_some_and(|&b| b != ESC) {
        i += 1;
    }
    if bytes.get(i) == Some(&ESC) && bytes.get(i + 1) == Some(&b'\\') {
        i += 2;
    }
    Some(i)
}

/// A two-character escape, with any intermediate bytes. The introducers of
/// the longer sequences (`[ ] P X ^ _`) are not final bytes here, so an
/// unfinished CSI is never half eaten.
fn short_escape_end(bytes: &[u8], at: usize) -> Option<usize> {
    let mut i = at + 1;
    while bytes.get(i).is_some_and(|b| (0x20..=0x2f).contains(b)) {
        i += 1;
    }
    bytes
        .get(i)
        .is_some_and(|b| matches!(b, 0x30..=0x4f | 0x51..=0x57 | 0x59 | 0x5a | 0x5c | 0x60..=0x7e))
        .then_some(i + 1)
}

/// Why a paste is held until the user has agreed to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PasteReason {
    /// The receiver runs each line as it arrives.
    Multiline,
    /// Control codes were taken out of text bound for such a receiver.
    ControlsRemoved,
    /// Such a receiver takes a TAB in the text as the Tab key, and completion
    /// can change what runs.
    Tab,
    /// The text is larger than [`PASTE_CONFIRM_BYTES`].
    Large,
}

/// What is done with a cleaned paste.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasteDecision {
    Send,
    /// Ask first; the reasons are in the order they are told to the user.
    Confirm(Vec<PasteReason>),
    /// Nothing is left to send.
    Empty,
    /// Larger than [`PASTE_MAX_BYTES`].
    TooLarge,
}

/// What a paste is written to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PasteTarget {
    /// The terminal was asked to bracket pastes (DEC 2004).
    pub wrap: bool,
    /// The receiver takes the paste as one block. False where each line would
    /// run as it arrives.
    pub line_safe: bool,
}

/// Decides whether `paste` is sent, asked about or refused.
///
/// A receiver that is not line-safe treats every line end inside the text as
/// the Enter key. More than one line is asked about unless `confirm_multiline`
/// is off. Control codes removed from text for such a receiver are always
/// asked about, because they are the mark of a source that meant harm, and so
/// is a TAB, which it takes as the Tab key. A paste over
/// [`PASTE_CONFIRM_BYTES`] is asked about for any receiver.
pub fn decide_paste(paste: &PasteText, line_safe: bool, confirm_multiline: bool) -> PasteDecision {
    let body = paste.body(line_safe);
    if body.is_empty() {
        return PasteDecision::Empty;
    }
    if paste.bytes() > PASTE_MAX_BYTES {
        return PasteDecision::TooLarge;
    }
    let mut reasons = Vec::new();
    if !line_safe {
        if confirm_multiline && count_lines(body) > 1 {
            reasons.push(PasteReason::Multiline);
        }
        if paste.removed > 0 {
            reasons.push(PasteReason::ControlsRemoved);
        }
        if body.contains('\t') {
            reasons.push(PasteReason::Tab);
        }
    }
    if paste.bytes() > PASTE_CONFIRM_BYTES {
        reasons.push(PasteReason::Large);
    }
    if reasons.is_empty() {
        PasteDecision::Send
    } else {
        PasteDecision::Confirm(reasons)
    }
}

/// The bytes a paste writes. Line ends become CR, which is what the Enter key
/// sends. The markers follow `wrap` alone: a multiplexer has the mode on for
/// its own sake and removes the markers for a pane that did not ask for them.
pub fn encode_paste(paste: &PasteText, target: PasteTarget) -> Vec<u8> {
    let body = paste.body(target.line_safe);
    let mut out = Vec::with_capacity(body.len() + 12);
    if target.wrap {
        out.extend_from_slice(b"\x1b[200~");
    }
    out.extend(body.bytes().map(|b| if b == b'\n' { b'\r' } else { b }));
    if target.wrap {
        out.extend_from_slice(b"\x1b[201~");
    }
    out
}

/// The bytes of a paste in the pieces they are written in: in order, each of
/// at most `size` bytes, and none of them starting or ending in the middle of
/// a character.
pub fn paste_pieces(bytes: &[u8], size: usize) -> impl Iterator<Item = &[u8]> {
    let mut rest = bytes;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let most = size.clamp(1, rest.len());
        let mut end = most;
        while end > 0 && rest.get(end).is_some_and(|b| b & 0xc0 == 0x80) {
            end -= 1;
        }
        let (piece, after) = rest.split_at(if end == 0 { most } else { end });
        rest = after;
        Some(piece)
    })
}

/// What became of a request to paste.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasteOutcome {
    /// On its way to the PTY, behind everything that was sent before it.
    Sent { bytes: usize },
    /// Held: nothing was written. `text` is what would be written, with LF
    /// line ends: what the user is shown and what is pasted when they agree.
    NeedsConfirm {
        text: String,
        lines: usize,
        removed: usize,
        reasons: Vec<PasteReason>,
    },
    /// Nothing was left to paste after cleaning, or the clipboard held no text.
    Empty,
    /// Larger than [`PASTE_MAX_BYTES`]; nothing was written.
    TooLarge { bytes: usize },
    /// There is no such session.
    NoSession,
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE_SAFE: PasteTarget = PasteTarget {
        wrap: true,
        line_safe: true,
    };
    const PLAIN: PasteTarget = PasteTarget {
        wrap: false,
        line_safe: false,
    };

    fn clean(input: &str) -> String {
        sanitize_paste(input).text
    }

    /// What may never be in cleaned text, however the input was built.
    fn assert_pty_safe(text: &str, from: &str) {
        for c in text.chars() {
            assert!(
                c == '\t' || c == '\n' || !c.is_control(),
                "{:?} left in {text:?}, cleaned from {from:?}",
                c
            );
        }
    }

    #[test]
    fn ordinary_text_is_not_changed() {
        for text in [
            "ls -la",
            "tab\there",
            "git commit -m \"it's [done] ~ 100%\"",
            "echo $((1+2)) && printf '%s\\n' \"$HOME\" | sed -e 's/a/b/g'",
            "accents é ü, CJK 中文, emoji 😀, combining e\u{301}",
            "[31m is only text without an ESC before it",
            "",
        ] {
            let paste = sanitize_paste(text);
            assert_eq!(paste.text, text);
            assert_eq!(paste.removed, 0, "{text:?}");
            assert!(!paste.had_paste_marker);
        }
    }

    #[test]
    fn line_ends_become_lf() {
        assert_eq!(clean("a\r\nb\rc\nd"), "a\nb\nc\nd");
        assert_eq!(clean("a\r\r\nb"), "a\n\nb");
        assert_eq!(sanitize_paste("a\r\nb").removed, 0);
    }

    #[test]
    fn a_marker_cannot_be_put_together_by_removing_another() {
        // The end marker, plain.
        assert_eq!(clean("a\x1b[201~b"), "ab");
        // Inside itself: one pass would join the outer pieces into a new one.
        assert_eq!(clean("a\x1b[20\x1b[201~1~b"), "ab");
        assert_eq!(clean("a\x1b[20\x1b[20\x1b[201~1~1~b"), "ab");
        // Around another sequence: removing the colour does the joining.
        assert_eq!(clean("a\x1b[20\x1b[0m1~b"), "ab");
        assert_eq!(clean("a\x1b[20\x1b]0;t\x071~b"), "ab");
        // The start marker is no more welcome.
        assert_eq!(clean("\x1b[200~a"), "a");

        let nested = sanitize_paste("a\x1b[20\x1b[201~1~b");
        assert!(nested.had_paste_marker);
        assert_eq!(nested.removed, 2);
        assert!(!sanitize_paste("a\x1b[0mb").had_paste_marker);
    }

    #[test]
    fn control_sequences_go_as_units() {
        // No litter such as "[31m" or "0;title" is left behind.
        assert_eq!(clean("\x1b[31mred\x1b[0m"), "red");
        assert_eq!(clean("\x1b[?2004h\x1b[1;2Hx"), "x");
        assert_eq!(clean("a\x1b]0;title\x07b"), "ab");
        assert_eq!(clean("a\x1b]8;;https://example.com\x1b\\b"), "ab");
        assert_eq!(clean("a\x1bPq#0;2;0;0;0\x1b\\b"), "ab");
        assert_eq!(
            clean("a\x1b_apc\x1b\\b\x1b^pm\x1b\\c\x1bXsos\x1b\\d"),
            "abcd"
        );
        assert_eq!(clean("a\x1b7b\x1b8c\x1b(Bd\x1b=e"), "abcde");
        assert_eq!(sanitize_paste("\x1b[31mred\x1b[0m").removed, 2);
    }

    #[test]
    fn an_unfinished_sequence_loses_only_its_escape() {
        // No final byte: only the ESC goes, the rest is text.
        assert_eq!(clean("a\x1b[12"), "a[12");
        assert_eq!(clean("a\x1b"), "a");
        // A string that is never terminated runs to the end of the text.
        assert_eq!(clean("a\x1b]0;title"), "a");
        assert_eq!(clean("a\x1bPdata"), "a");
        // It stops at an ESC, which starts something of its own.
        assert_eq!(clean("a\x1b]0;t\x1bPx\x1b\\b"), "ab");
        // A CSI inside it is taken out first, so the string then runs on.
        assert_eq!(clean("a\x1b]0;t\x1b[0mb"), "a");
    }

    #[test]
    fn control_codes_go_one_at_a_time() {
        // Ctrl-C, Ctrl-D, Ctrl-U, Ctrl-Z, DEL, NUL, backspace, and the C1
        // range, which holds the one-character CSI and OSC introducers.
        let paste =
            sanitize_paste("a\x03b\x04c\x15d\x1ae\x7ff\x00g\x08h\u{9b}i\u{9d}j\u{80}k\u{9f}l");
        assert_eq!(paste.text, "abcdefghijkl");
        assert_eq!(paste.removed, 11);
        // TAB and the line end stay.
        assert_eq!(clean("a\tb\nc"), "a\tb\nc");
        // The character after the C1 range does too.
        assert_eq!(clean("a\u{a0}b"), "a\u{a0}b");
    }

    #[test]
    fn the_report_counts_lines_and_bytes() {
        let lines = |text: &str| sanitize_paste(text).lines;
        assert_eq!(lines(""), 0);
        assert_eq!(lines("a"), 1);
        assert_eq!(lines("a\n"), 1);
        assert_eq!(lines("a\nb"), 2);
        assert_eq!(lines("a\nb\n"), 2);
        assert_eq!(lines("\n"), 1);
        assert_eq!(lines("a\n\n"), 2);
        assert!(sanitize_paste("a\n").ends_with_newline);
        assert!(!sanitize_paste("a").ends_with_newline);
        assert_eq!(sanitize_paste("é\n").bytes(), 3);
        // Text that was nothing but control codes is empty.
        let only_controls = sanitize_paste("\x1b[201~\x03\x1b[0m");
        assert_eq!((only_controls.bytes(), only_controls.lines), (0, 0));
    }

    #[test]
    fn text_nested_deeper_than_its_rounds_is_still_left_without_an_escape() {
        let nested = format!("{}\x1b[201~{}", "\x1b[20".repeat(100), "1~".repeat(100));
        // Small, it is unwound layer by layer until nothing of it is left.
        assert_eq!(clean(&format!("x{nested}y")), "xy");

        // In front of megabytes of text it has more layers than it gets
        // rounds. What is left loses its ESC characters one by one, which
        // leaves printable pieces of the markers behind.
        let filler = "0123456789abcdef".repeat(2 * 1024 * 1024 / 16);
        let paste = sanitize_paste(&format!("{nested}{filler}"));
        let left = paste.text.strip_suffix(&filler).expect("the text stays");
        let layers = left.len() / "[201~".len();
        assert!(layers > 0, "nothing was left to the final sweep");
        assert_eq!(left, "[20".repeat(layers) + &"1~".repeat(layers));
    }

    #[test]
    fn a_larger_text_gets_fewer_rounds() {
        const KIB: usize = 1024;
        let rounds = |ch: &str, count: usize| removal_rounds(&ch.repeat(count));
        assert_eq!(removal_rounds(""), 256);
        assert_eq!(rounds("x", 256 * KIB), 256);
        assert_eq!(rounds("x", 512 * KIB), 128);
        assert_eq!(rounds("x", 1024 * KIB), 64);
        assert_eq!(rounds("x", 8 * 1024 * KIB), 8);
        assert_eq!(rounds("x", 16 * 1024 * KIB), 8);
        // Size is counted in UTF-16 units: one for a character of three
        // bytes, two for one of four.
        assert_eq!(rounds("中", 256 * KIB), 256);
        assert_eq!(rounds("😀", 256 * KIB), 128);
    }

    #[test]
    fn text_over_the_limit_is_known_before_it_is_cleaned() {
        let at_the_limit = "x".repeat(PASTE_MAX_BYTES);
        assert!(!is_oversized(&at_the_limit));
        assert!(is_oversized(&format!("{at_the_limit}x")));
        assert!(!is_oversized(""));
        // Fewer characters than that may still be too many bytes; that is
        // for the decision to say, after the cleaning.
        let wide = "中".repeat(PASTE_MAX_BYTES / 3 + 1);
        assert!(!is_oversized(&wide));
        assert_eq!(
            decide_paste(&sanitize_paste(&wide), true, true),
            PasteDecision::TooLarge
        );
    }

    /// A small deterministic generator, so a failure can be run again.
    struct Lcg(u64);

    impl Lcg {
        fn next(&mut self) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 33) as usize
        }
    }

    /// Text built from the pieces sequences are made of, in any order.
    fn hostile_text(rng: &mut Lcg) -> String {
        const PIECES: &[&str] = &[
            "\x1b",
            "[",
            "]",
            "20",
            "0",
            "1",
            "~",
            "\x1b[201~",
            "\x1b[200~",
            "\x1b[20",
            "1~",
            "\x1b[0m",
            "\x1b]",
            "\x07",
            "\x1b\\",
            "\\",
            "P",
            "X",
            "^",
            "_",
            "\x1bP",
            "?",
            ";",
            " ",
            "/",
            "m",
            "a",
            "id",
            "\n",
            "\r",
            "\r\n",
            "\t",
            "\x03",
            "\x7f",
            "\u{9b}",
            "\u{9d}",
            "\u{85}",
            "é",
            "中",
            "😀",
            "(",
            "B",
            "c",
            "@",
            "`",
        ];
        let mut text = String::new();
        for _ in 0..rng.next() % 24 {
            text.push_str(PIECES[rng.next() % PIECES.len()]);
        }
        text
    }

    #[test]
    fn nothing_dangerous_survives_any_nesting() {
        let mut rng = Lcg(0x7e7a_2004);
        for _ in 0..20_000 {
            let text = hostile_text(&mut rng);
            let paste = sanitize_paste(&text);
            assert_pty_safe(&paste.text, &text);
            // Clean text is left alone when it is cleaned again.
            let again = sanitize_paste(&paste.text);
            assert_eq!(again.text, paste.text, "from {text:?}");
            assert_eq!(again.removed, 0, "from {text:?}");
            // And so are the bytes that go out: one marker pair at most,
            // around a body without an ESC.
            for target in [LINE_SAFE, PLAIN] {
                let out = encode_paste(&paste, target);
                let body = if target.wrap {
                    assert!(out.starts_with(b"\x1b[200~") && out.ends_with(b"\x1b[201~"));
                    &out[6..out.len() - 6]
                } else {
                    &out[..]
                };
                assert!(
                    !body.contains(&ESC) && !body.contains(&b'\n'),
                    "{text:?} -> {:?}",
                    String::from_utf8_lossy(&out)
                );
            }
        }
    }

    fn unhex(field: &str) -> Vec<u8> {
        if field == "-" {
            return Vec::new();
        }
        (0..field.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&field[i..i + 2], 16).expect("hex"))
            .collect()
    }

    fn decision_name(decision: &PasteDecision) -> String {
        match decision {
            PasteDecision::Send => "send".into(),
            PasteDecision::Empty => "empty".into(),
            PasteDecision::TooLarge => "tooLarge".into(),
            PasteDecision::Confirm(reasons) => {
                let names: Vec<&str> = reasons
                    .iter()
                    .map(|reason| match reason {
                        PasteReason::Multiline => "multiline",
                        PasteReason::ControlsRemoved => "controlsRemoved",
                        PasteReason::Tab => "tab",
                        PasteReason::Large => "large",
                    })
                    .collect();
                format!("confirm:{}", names.join("+"))
            }
        }
    }

    /// Holds this implementation to the recorded answers of the TypeScript
    /// one, field by field. Returns how many cases were checked.
    fn check_reference(cases: &str) -> usize {
        let mut checked = 0;
        for line in cases.lines() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let fields: Vec<&str> = line.split(' ').collect();
            assert_eq!(fields.len(), 14, "malformed case: {line}");
            let input = String::from_utf8(unhex(fields[0])).expect("input is UTF-8");
            let paste = sanitize_paste(&input);

            assert_eq!(paste.text.as_bytes(), unhex(fields[1]), "text of {input:?}");
            assert_eq!(paste.lines.to_string(), fields[2], "lines of {input:?}");
            assert_eq!(paste.removed.to_string(), fields[3], "removed of {input:?}");
            assert_eq!(
                u8::from(paste.had_paste_marker).to_string(),
                fields[4],
                "marker of {input:?}"
            );
            assert_eq!(
                u8::from(paste.ends_with_newline).to_string(),
                fields[5],
                "line end of {input:?}"
            );
            assert_eq!(paste.bytes().to_string(), fields[6], "size of {input:?}");

            let asked = [(false, true), (false, false), (true, true), (true, false)];
            for ((line_safe, confirm), expected) in asked.into_iter().zip(&fields[7..11]) {
                assert_eq!(
                    decision_name(&decide_paste(&paste, line_safe, confirm)),
                    *expected,
                    "decision for {input:?}, line-safe {line_safe}, asking {confirm}"
                );
            }
            let multiplexed = PasteTarget {
                wrap: true,
                line_safe: false,
            };
            for (target, expected) in [LINE_SAFE, PLAIN, multiplexed]
                .into_iter()
                .zip(&fields[11..])
            {
                assert_eq!(
                    encode_paste(&paste, target),
                    unhex(expected),
                    "bytes for {input:?} to {target:?}"
                );
            }
            checked += 1;
        }
        checked
    }

    #[test]
    fn answers_match_the_typescript_implementation() {
        let checked = check_reference(include_str!("../tests/fixtures/paste-reference.txt"));
        assert!(checked >= 150, "only {checked} cases were read");

        // A larger file in the same format can be named here.
        if let Ok(path) = std::env::var("TETHRA_PASTE_REFERENCE") {
            let cases = std::fs::read_to_string(&path).expect("the named file can be read");
            println!("{} more cases from {path}", check_reference(&cases));
        }
    }

    #[test]
    fn a_paste_is_sent_asked_about_or_refused() {
        let decide = |text: &str, line_safe: bool, confirm: bool| {
            decide_paste(&sanitize_paste(text), line_safe, confirm)
        };
        use PasteReason::{ControlsRemoved, Large, Multiline};

        // One line is sent, to anything.
        assert_eq!(decide("ls", false, true), PasteDecision::Send);
        assert_eq!(decide("ls\n", false, true), PasteDecision::Send);
        // Several lines are asked about where they would run one by one.
        assert_eq!(
            decide("a\nb", false, true),
            PasteDecision::Confirm(vec![Multiline])
        );
        assert_eq!(decide("a\nb", true, true), PasteDecision::Send);
        // The question can be turned off.
        assert_eq!(decide("a\nb", false, false), PasteDecision::Send);
        // The one about removed control codes cannot.
        assert_eq!(
            decide("a\x03b", false, false),
            PasteDecision::Confirm(vec![ControlsRemoved])
        );
        assert_eq!(
            decide("a\x03\nb", false, true),
            PasteDecision::Confirm(vec![Multiline, ControlsRemoved])
        );
        // A receiver that takes the paste as one block is not asked about them.
        assert_eq!(decide("a\x03\nb", true, true), PasteDecision::Send);
        // Nothing left is nothing to do.
        assert_eq!(decide("", true, true), PasteDecision::Empty);
        assert_eq!(decide("\x1b[201~", false, true), PasteDecision::Empty);

        // Size is asked about for any receiver, and refused past the limit.
        let big = "x".repeat(PASTE_CONFIRM_BYTES + 1);
        assert_eq!(
            decide(&big, true, true),
            PasteDecision::Confirm(vec![Large])
        );
        assert_eq!(decide(&big[1..], true, true), PasteDecision::Send);
        let too_large = PasteText {
            text: "x".repeat(PASTE_MAX_BYTES + 1),
            lines: 1,
            ends_with_newline: false,
            removed: 0,
            had_paste_marker: false,
        };
        assert_eq!(
            decide_paste(&too_large, true, true),
            PasteDecision::TooLarge
        );
    }

    #[test]
    fn a_receiver_that_runs_lines_gets_no_line_end_at_the_end() {
        use PasteDecision::{Empty, Send};
        let body = |text: &str, line_safe| sanitize_paste(text).body(line_safe).to_owned();
        assert_eq!(body("ls\n\n\n", false), "ls");
        assert_eq!(body("ls\n\n\n", true), "ls\n\n\n");
        assert_eq!(body("a\n\nb\n", false), "a\n\nb");
        assert_eq!(body("\n\n", false), "");

        let decide = |text: &str, line_safe| decide_paste(&sanitize_paste(text), line_safe, true);
        // Nothing but line ends is nothing to such a receiver. In a block the
        // same line ends are text.
        assert_eq!(decide("\r\n\n", false), Empty);
        assert_eq!(decide("\r\n\n", true), Send);
        // The lines asked about are those that would be written.
        assert_eq!(decide("ls\n\n\n", false), Send);
    }

    #[test]
    fn a_tab_is_asked_about_where_it_would_be_the_tab_key() {
        let tabbed = sanitize_paste("echo $(id)\t");
        let asked = PasteDecision::Confirm(vec![PasteReason::Tab]);
        assert_eq!(decide_paste(&tabbed, false, true), asked);
        // The question about several lines being off does not switch it off.
        assert_eq!(decide_paste(&tabbed, false, false), asked);
        assert_eq!(decide_paste(&tabbed, true, true), PasteDecision::Send);
        // It is asked about, not taken out.
        assert_eq!(encode_paste(&tabbed, PLAIN), b"echo $(id)\t");
    }

    #[test]
    fn several_reasons_to_ask_come_in_one_order() {
        use PasteReason::{ControlsRemoved, Large, Multiline, Tab};
        let all = sanitize_paste(&format!("a\tb\x03\n{}\n", "x".repeat(PASTE_CONFIRM_BYTES)));
        assert_eq!(
            decide_paste(&all, false, true),
            PasteDecision::Confirm(vec![Multiline, ControlsRemoved, Tab, Large])
        );
        assert_eq!(
            decide_paste(&all, false, false),
            PasteDecision::Confirm(vec![ControlsRemoved, Tab, Large])
        );
        assert_eq!(
            decide_paste(&all, true, true),
            PasteDecision::Confirm(vec![Large])
        );
    }

    #[test]
    fn pieces_never_cut_a_character_and_join_to_the_whole() {
        let text = format!("{}end", "é€😀".repeat(3000));
        let bytes = encode_paste(&sanitize_paste(&text), LINE_SAFE);
        let pieces: Vec<&[u8]> = paste_pieces(&bytes, PASTE_PIECE_BYTES).collect();
        assert_eq!(pieces.concat(), bytes);
        for piece in &pieces {
            assert!(!piece.is_empty() && piece.len() <= PASTE_PIECE_BYTES);
            assert!(std::str::from_utf8(piece).is_ok(), "a character was cut");
        }
        // Full but for the character that did not fit.
        assert!(pieces[..pieces.len() - 1].iter().all(|p| p.len() > 4092));

        assert_eq!(paste_pieces(b"", 4096).count(), 0);
        // Bytes that are no text at all move on as well.
        let lengths: Vec<usize> = paste_pieces(&[0x80; 10], 4).map(<[u8]>::len).collect();
        assert_eq!(lengths, [4, 4, 2]);
    }

    #[test]
    fn the_bytes_follow_the_receiver() {
        let bytes = |text: &str, target| encode_paste(&sanitize_paste(text), target);
        // One block: markers, CR for every line end, the last one included.
        assert_eq!(bytes("a\nb\n", LINE_SAFE), b"\x1b[200~a\rb\r\x1b[201~");
        // Line by line: no markers, and the last line waits for Enter.
        assert_eq!(bytes("a\nb\n\n", PLAIN), b"a\rb");
        assert_eq!(bytes("ls\n", PLAIN), b"ls");
        // A multiplexer has the mode on for itself: markers, but no last Enter.
        let multiplexed = PasteTarget {
            wrap: true,
            line_safe: false,
        };
        assert_eq!(bytes("a\nb\n", multiplexed), b"\x1b[200~a\rb\x1b[201~");
        assert_eq!(bytes("\n", LINE_SAFE), b"\x1b[200~\r\x1b[201~");
        assert_eq!(bytes("\n\n", PLAIN), b"");
        // Text other than line ends goes out byte for byte.
        assert_eq!(
            bytes("tab\there é 中 😀", PLAIN),
            "tab\there é 中 😀".as_bytes()
        );
    }
}
