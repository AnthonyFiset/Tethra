//! Takes the session's key out of the bytes that leave the output pump.
//!
//! Every mark of a shell with a key carries `;k=` and the key. Whoever shows
//! or keeps a session's output has no use for it, and whoever has it can write
//! marks in the shell's name. So it stops here: what is handed on is the
//! output without those bytes, wherever they stand.

use zeroize::Zeroizing;

use super::MarkKey;

/// Either half of the key counts as the key, as it does in
/// [`super::ShellMarkParser::shows_key`].
const HALF: usize = MarkKey::LEN / 2;

/// How many digits [`KeyCutter::release`] gives up at most. Eight in their
/// order are the key's and nothing else, and then nobody waits for them to be
/// shown: the shell is in the middle of writing a mark.
const RELEASED_AT_MOST: usize = 7;

/// One session's output on its way out, without the session's key.
///
/// Feed it every chunk of the output, in order. What it hands on is the
/// output without every `;k=<key>` in it, for any input and any chunking.
///
/// One write to a terminal is not atomic: other bytes can land inside that
/// string too. So the digits are taken out without what is in front of them as
/// well, and each half of them without the other. Where the key is whole that
/// changes nothing, and where it is broken at least one half is gone.
///
/// A chunk can end inside the key, so what may be the start of one half is
/// held back until the next chunk shows what it is, or until
/// [`Self::release`]. At the end of a mark nothing is held back: the byte that
/// ends a mark is none of the key's.
pub struct KeyCutter {
    /// `;k=` and the digits.
    field: Zeroizing<[u8; MarkKey::FIELD_LEN]>,
    /// For each byte, how far the search for a half can go on when this byte
    /// is the last one it looked at.
    steps: Zeroizing<[u8; 256]>,
    /// The end of the output so far, as far as it may be the start of a half.
    held: Zeroizing<Vec<u8>>,
    /// How many bytes of `held` were handed on already.
    released: usize,
}

impl std::fmt::Debug for KeyCutter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyCutter")
            .field("held_back", &(self.held.len() - self.released))
            .finish_non_exhaustive()
    }
}

impl KeyCutter {
    pub fn new(key: &MarkKey) -> Self {
        let mut field = Zeroizing::new([0; MarkKey::FIELD_LEN]);
        let (prefix, digits) = field.split_at_mut(MarkKey::FIELD_PREFIX.len());
        prefix.copy_from_slice(MarkKey::FIELD_PREFIX);
        digits.copy_from_slice(key.expose().as_bytes());

        let mut steps = Zeroizing::new([HALF as u8; 256]);
        // A constant length, so each half is an array. The key is exactly two.
        let (halves, _) = digits.as_chunks::<HALF>();
        for half in halves {
            for (at, &digit) in half[..HALF - 1].iter().enumerate() {
                let step = &mut steps[usize::from(digit)];
                *step = (*step).min((HALF - 1 - at) as u8);
            }
        }
        Self {
            field,
            steps,
            held: Zeroizing::default(),
            released: 0,
        }
    }

    /// Gives `out` what is to be handed on now, in order and in as few pieces
    /// as there are. No piece is empty.
    pub fn push(&mut self, data: &[u8], mut out: impl FnMut(&[u8])) {
        let joined;
        let text = if self.held.is_empty() {
            data
        } else {
            joined = Zeroizing::new([&self.held[..], data].concat());
            &joined[..]
        };
        // `text[..sent]` was handed on or taken out, and `text[..from]` holds
        // no more of the key.
        let (mut sent, mut from) = (self.released, 0);
        while let Some(at) = self.find(text, from) {
            let is_first = text[at..].starts_with(&self.digits()[..HALF]);
            let has_prefix = is_first && text[from..at].ends_with(MarkKey::FIELD_PREFIX);
            let start = if has_prefix {
                at - MarkKey::FIELD_PREFIX.len()
            } else {
                at
            };
            if start > sent {
                out(&text[sent..start]);
            }
            from = at + HALF;
            sent = from;
        }
        let end = text.len() - self.possible_start(&text[from..]);
        if end > sent {
            out(&text[sent..end]);
        }
        let held = Zeroizing::new(text[end..].to_vec());
        self.held = held;
        self.released = sent.saturating_sub(end);
    }

    /// Whether something is held back that [`Self::release`] would hand on.
    pub fn has_held(&self) -> bool {
        let digits = self.held.iter().filter(|byte| byte.is_ascii_hexdigit());
        self.released < self.held.len() && digits.count() <= RELEASED_AT_MOST
    }

    /// Hands on what is held back, because no more output has come for a
    /// while: it may be text that somebody waits for. When it was the start of
    /// the key after all, the rest of that half is still taken out.
    ///
    /// Eight or more digits of the key stay held back. They are handed on only
    /// if other bytes follow them than the key's.
    pub fn release(&mut self, mut out: impl FnMut(&[u8])) {
        if self.has_held() {
            out(&self.held[self.released..]);
            self.released = self.held.len();
        }
    }

    fn digits(&self) -> &[u8] {
        &self.field[MarkKey::FIELD_PREFIX.len()..]
    }

    /// Where the next half of the key starts in `text`, from `from` on.
    fn find(&self, text: &[u8], from: usize) -> Option<usize> {
        let (first, second) = self.digits().split_at(HALF);
        let mut last = from + HALF - 1;
        while let Some(&byte) = text.get(last) {
            if byte == first[HALF - 1] || byte == second[HALF - 1] {
                let at = last + 1 - HALF;
                let here = &text[at..=last];
                if here == first || here == second {
                    return Some(at);
                }
            }
            last += usize::from(self.steps[usize::from(byte)]);
        }
        None
    }

    /// How many bytes at the end of `text` may be the start of a half, with or
    /// without what is in front of the first.
    fn possible_start(&self, text: &[u8]) -> usize {
        let longest = MarkKey::FIELD_PREFIX.len() + HALF - 1;
        let (first, second) = self.digits().split_at(HALF);
        let start = text.len().saturating_sub(longest);
        (start..text.len())
            .find(|&at| {
                let end = &text[at..];
                self.field.starts_with(end) || first.starts_with(end) || second.starts_with(end)
            })
            .map_or(0, |at| text.len() - at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIGITS: &str = "0011223344556677c8d9eafb0c1d2e3f";

    fn cutter() -> KeyCutter {
        KeyCutter::new(&MarkKey::from_hex(DIGITS).unwrap())
    }

    fn field() -> Vec<u8> {
        format!(";k={DIGITS}").into_bytes()
    }

    /// `bytes` without the key, the slow way.
    fn without_key(bytes: &[u8], field: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            if let Some(after) = rest
                .strip_prefix(&field[..3 + HALF])
                .or_else(|| rest.strip_prefix(&field[3..3 + HALF]))
                .or_else(|| rest.strip_prefix(&field[3 + HALF..]))
            {
                rest = after;
            } else {
                out.push(rest[0]);
                rest = &rest[1..];
            }
        }
        out
    }

    fn push(cutter: &mut KeyCutter, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        cutter.push(data, |piece| {
            assert!(!piece.is_empty(), "no empty piece");
            out.extend_from_slice(piece);
        });
        out
    }

    fn release(cutter: &mut KeyCutter) -> Vec<u8> {
        let mut out = Vec::new();
        let held = cutter.has_held();
        cutter.release(|piece| out.extend_from_slice(piece));
        assert_eq!(held, !out.is_empty());
        assert!(!cutter.has_held());
        out
    }

    #[test]
    fn the_key_is_taken_out_of_every_mark() {
        let stream = format!(
            "\x1b]133;D;0;k={DIGITS}\x07\x1b]133;G;k={DIGITS};n=000004;k={DIGITS};main;k={DIGITS}\x07% "
        );
        assert_eq!(
            push(&mut cutter(), stream.as_bytes()),
            b"\x1b]133;D;0\x07\x1b]133;G;n=000004;main\x07% "
        );
    }

    #[test]
    fn output_without_the_key_is_one_piece_as_it_came() {
        for text in [
            &b"plain"[..],
            b"\x1b[38;5;12mx;k=0011;k=;;k=001122334455\x1b[0m",
            b"\xc2\x9d133;A;k=ffffffffffffffffffffffffffffffff\xc2\x9c",
            b"C8D9EAFB0C1D2E3F 001122334455667 8d9eafb0c1d2e3f",
        ] {
            let mut pieces = Vec::new();
            cutter().push(text, |piece| pieces.push(piece.to_vec()));
            assert_eq!(pieces, [text]);
        }
        cutter().push(b"", |_| panic!("nothing came"));
    }

    #[test]
    fn a_possible_start_waits_for_the_next_chunk_or_for_the_release() {
        let mut cutter = cutter();
        // Somebody typed a semicolon.
        assert_eq!(push(&mut cutter, b"echo a;"), b"echo a");
        assert!(cutter.has_held());
        assert_eq!(release(&mut cutter), b";");
        assert_eq!(push(&mut cutter, b" echo b"), b" echo b");
        // The next chunk decides.
        assert_eq!(push(&mut cutter, b";"), b"");
        assert_eq!(push(&mut cutter, b"k"), b"");
        assert_eq!(push(&mut cutter, b"q;"), b";kq");
        assert_eq!(release(&mut cutter), b";");
        // What was released is not handed on again.
        assert_eq!(push(&mut cutter, b"k="), b"");
        assert_eq!(release(&mut cutter), b"k=");
        assert_eq!(push(&mut cutter, b"x"), b"x");
        assert!(!cutter.has_held());
    }

    #[test]
    fn the_rest_of_a_key_is_taken_out_after_its_start_was_released() {
        let field = field();
        for at in 1..field.len() {
            let mut cutter = cutter();
            assert_eq!(push(&mut cutter, &field[..at]), b"");
            // `;k=` and up to seven digits, or up to seven of the second half.
            let shown = match at {
                ..=10 => &field[..at],
                19..=26 => &field[19..at],
                _ => &b""[..],
            };
            assert_eq!(release(&mut cutter), shown, "at {at}");
            assert_eq!(push(&mut cutter, &field[at..]), b"", "at {at}");
            assert_eq!(push(&mut cutter, b"\x07;"), b"\x07");
            assert_eq!(release(&mut cutter), b";");
        }
    }

    #[test]
    fn eight_digits_are_handed_on_only_when_something_else_follows() {
        let field = field();
        for (from, at) in (11..19)
            .map(|at| (0, at))
            .chain((27..35).map(|at| (19, at)))
        {
            let mut cutter = cutter();
            assert_eq!(push(&mut cutter, &field[..at]), b"");
            assert!(!cutter.has_held(), "nothing to wake up for");
            assert_eq!(release(&mut cutter), b"");
            // The first half is gone by then.
            let mut want = field[from..at].to_vec();
            want.push(0x07);
            assert_eq!(push(&mut cutter, b"\x07"), want, "at {at}");
        }
    }

    #[test]
    fn where_other_bytes_land_in_the_key_one_half_is_gone() {
        let field = field();
        let (first, second) = DIGITS.split_at(HALF);
        for at in 0..=field.len() {
            let mut bytes = field.clone();
            bytes.insert(at, 0x07);
            let left = String::from_utf8(push(&mut cutter(), &bytes)).unwrap();
            assert!(!left.contains(first) && !left.contains(second), "{left:?}");
            assert!(left.len() <= 3 + 1 + HALF, "at {at}: {left:?}");
        }
    }

    #[test]
    fn any_input_in_any_chunks_is_handed_on_without_the_key() {
        // xorshift64
        let mut state = 0x2545_f491_4f6c_dd1du64;
        let mut below = |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        let (mut keys, mut releases) = (0, 0);
        for round in 0..20_000 {
            // Another key each time. One of few different digits overlaps
            // with itself.
            let digits = [2, 3, 16][below(3)];
            let key: String = (0..32)
                .map(|_| char::from_digit(below(digits) as u32, 16).unwrap())
                .collect();
            let field = format!(";k={key}").into_bytes();
            let key = MarkKey::from_hex(&key).unwrap();
            let mut bytes = Vec::new();
            for _ in 0..below(12) {
                match below(8) {
                    0 | 1 => bytes.extend_from_slice(&field),
                    2 => bytes.extend_from_slice(&field[..below(field.len())]),
                    3 => bytes.extend_from_slice(&field[below(field.len())..]),
                    4 => bytes.push(b";k=0\x07x"[below(6)]),
                    5 => bytes.extend_from_slice(&field[3..]),
                    6 => bytes.extend_from_slice(&field[3 + HALF..]),
                    _ => bytes.extend((0..below(9)).map(|_| below(256) as u8)),
                }
            }
            // So that nothing is held back at the end.
            bytes.push(b'.');
            let want = without_key(&bytes, &field);
            keys += (bytes.len() - want.len()) / HALF;

            for with_releases in [false, true] {
                let mut cutter = KeyCutter::new(&key);
                let mut got = Vec::new();
                let mut released = 0;
                let mut rest = &bytes[..];
                while !rest.is_empty() {
                    let (chunk, tail) = rest.split_at(below(rest.len().min(40)) + 1);
                    got.extend(push(&mut cutter, chunk));
                    if with_releases && below(2) == 0 {
                        let piece = release(&mut cutter);
                        released += piece.len();
                        releases += usize::from(!piece.is_empty());
                        got.extend(piece);
                    }
                    rest = tail;
                }
                if !with_releases || want == bytes {
                    assert_eq!(got, want, "round {round}");
                }
                // A release can show the first seven digits of a key, and
                // nothing more of it.
                assert!(got.len() >= want.len(), "round {round}");
                assert!(got.len() <= want.len() + released, "round {round}");
            }
        }
        assert!(keys > 20_000 && releases > 10_000, "{keys} {releases}");
    }

    #[test]
    fn debug_output_shows_no_digits() {
        let mut cutter = cutter();
        push(&mut cutter, &field()[..15]);
        assert_eq!(format!("{cutter:?}"), "KeyCutter { held_back: 15, .. }");
    }
}
