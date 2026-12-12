//! Takes the session's key out of the bytes that leave the output pump.
//!
//! Every mark of a shell with a key carries `;k=` and the key. Whoever shows
//! or keeps a session's output has no use for it, and whoever has it can write
//! marks in the shell's name. So it stops here: what is handed on is the
//! output without those bytes, wherever they stand.

use zeroize::Zeroizing;

use super::MarkKey;

/// How many bytes of the field [`KeyCutter::release`] gives up at most: the
/// prefix and seven digits. Eight digits in their order are the key and
/// nothing else, and then nobody waits for them to be shown: the shell is in
/// the middle of writing a mark.
const RELEASED_AT_MOST: usize = MarkKey::FIELD_PREFIX.len() + 7;

/// One session's output on its way out, without the session's key.
///
/// Feed it every chunk of the output, in order. What it hands on is the
/// output without every `;k=<key>` in it, for any input and any chunking. A
/// chunk can end inside that string, so what may be its start is held back
/// until the next chunk shows what it is, or until [`Self::release`]. At the
/// end of a mark nothing is held back: the byte that ends a mark is not in the
/// string.
pub struct KeyCutter {
    /// `;k=` and the digits.
    field: Zeroizing<[u8; MarkKey::FIELD_LEN]>,
    /// How many bytes of `field` the output so far ends with.
    matched: usize,
    /// How many of those were handed on already.
    released: usize,
}

impl std::fmt::Debug for KeyCutter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyCutter")
            .field("held_back", &(self.matched - self.released))
            .finish_non_exhaustive()
    }
}

impl KeyCutter {
    pub fn new(key: &MarkKey) -> Self {
        let mut field = Zeroizing::new([0; MarkKey::FIELD_LEN]);
        let (prefix, digits) = field.split_at_mut(MarkKey::FIELD_PREFIX.len());
        prefix.copy_from_slice(MarkKey::FIELD_PREFIX);
        digits.copy_from_slice(key.expose().as_bytes());
        Self {
            field,
            matched: 0,
            released: 0,
        }
    }

    /// Gives `out` what is to be handed on now, in order and in as few pieces
    /// as there are. No piece is empty.
    pub fn push(&mut self, data: &[u8], mut out: impl FnMut(&[u8])) {
        // `data[..done]` is dealt with, and `data[..next]` was looked at.
        let (mut done, mut next) = (0, 0);
        // How many bytes of the possible key are from earlier chunks.
        let mut earlier = self.matched;
        while next < data.len() {
            if self.matched == 0 {
                match data[next..].iter().position(|&byte| byte == self.field[0]) {
                    Some(offset) => {
                        next += offset + 1;
                        self.matched = 1;
                    }
                    None => break,
                }
            } else if data[next] == self.field[self.matched] {
                next += 1;
                self.matched += 1;
                if self.matched == self.field.len() {
                    hand_on(&data[done..next - (self.matched - earlier)], &mut out);
                    done = next;
                    (self.matched, self.released, earlier) = (0, 0, 0);
                }
            } else {
                // It is something else. This byte may start the key itself.
                hand_on(&self.field[self.released..earlier], &mut out);
                (self.matched, self.released, earlier) = (0, 0, 0);
            }
        }
        let held = self.matched - earlier;
        hand_on(&data[done..data.len() - held], &mut out);
    }

    /// Whether something is held back that [`Self::release`] would hand on.
    pub fn has_held(&self) -> bool {
        self.released < self.matched && self.matched <= RELEASED_AT_MOST
    }

    /// Hands on what is held back, because no more output has come for a
    /// while: it may be text that somebody waits for. When it was the start of
    /// the key after all, the rest of the key is still taken out.
    ///
    /// Eight or more digits of the key stay held back. They are handed on only
    /// if other bytes follow them than the key's.
    pub fn release(&mut self, mut out: impl FnMut(&[u8])) {
        if self.has_held() {
            out(&self.field[self.released..self.matched]);
            self.released = self.matched;
        }
    }
}

fn hand_on(piece: &[u8], out: &mut impl FnMut(&[u8])) {
    if !piece.is_empty() {
        out(piece);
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
    fn without_key(bytes: &[u8]) -> Vec<u8> {
        let field = field();
        let mut out = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            if let Some(after) = rest.strip_prefix(&field[..]) {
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
            b";K=0011223344556677c8d9eafb0c1d2e3f 0011223344556677c8d9eafb0c1d2e3f",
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
            let shown = if at <= 10 { &field[..at] } else { &b""[..] };
            assert_eq!(release(&mut cutter), shown, "at {at}");
            assert_eq!(push(&mut cutter, &field[at..]), b"", "at {at}");
            assert_eq!(push(&mut cutter, b"\x07;"), b"\x07");
        }
    }

    #[test]
    fn eight_digits_are_handed_on_only_when_something_else_follows() {
        let field = field();
        for at in 11..field.len() {
            let mut cutter = cutter();
            assert_eq!(push(&mut cutter, &field[..at]), b"");
            assert!(!cutter.has_held(), "nothing to wake up for");
            assert_eq!(release(&mut cutter), b"");
            let mut want = field[..at].to_vec();
            want.push(0x07);
            assert_eq!(push(&mut cutter, b"\x07"), want, "at {at}");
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
        let field = field();
        let (mut keys, mut releases) = (0, 0);
        for round in 0..20_000 {
            let mut bytes = Vec::new();
            for _ in 0..below(12) {
                match below(6) {
                    0 | 1 => bytes.extend_from_slice(&field),
                    2 => bytes.extend_from_slice(&field[..below(field.len())]),
                    3 => bytes.extend_from_slice(&field[below(field.len())..]),
                    4 => bytes.push(b";k=0\x07x"[below(6)]),
                    _ => bytes.extend((0..below(9)).map(|_| below(256) as u8)),
                }
            }
            // So that nothing is held back at the end.
            bytes.push(b'.');
            let want = without_key(&bytes);
            keys += (bytes.len() - want.len()) / field.len();

            for with_releases in [false, true] {
                let mut cutter = cutter();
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
        push(&mut cutter, &field()[..20]);
        assert_eq!(format!("{cutter:?}"), "KeyCutter { held_back: 20, .. }");
    }
}
