//! The per-session key that authenticates shell marks.
//!
//! Any program can print an OSC 133 string, so a mark only counts as coming
//! from the shell integration when it ends with this key. The app gives the
//! key to the shell out of band (its environment, or a tmux session option);
//! the shell appends it as the last field of every mark it writes.

use rand::RngCore;
use rand::rngs::OsRng;
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{Error, Result};

const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

/// 16 random bytes as 32 lower-case hex digits.
///
/// Stays in Rust: never serialise it, log it, or hand it to the UI.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct MarkKey([u8; MarkKey::LEN]);

impl MarkKey {
    /// Number of hex digits in a key.
    pub const LEN: usize = 32;

    /// What introduces the key at the end of a mark's body.
    pub(crate) const FIELD_PREFIX: &'static [u8] = b";k=";

    /// Length of the key field: the prefix and the digits.
    pub(crate) const FIELD_LEN: usize = Self::FIELD_PREFIX.len() + Self::LEN;

    /// A new key from the operating system's random source.
    pub fn generate() -> Result<Self> {
        let mut raw = Zeroizing::new([0u8; Self::LEN / 2]);
        OsRng
            .try_fill_bytes(raw.as_mut())
            .map_err(|e| Error::Crypto(format!("failed to generate a mark key: {e}")))?;
        let mut digits = [0u8; Self::LEN];
        for (pair, byte) in digits.chunks_exact_mut(2).zip(raw.iter()) {
            pair[0] = HEX_DIGITS[usize::from(byte >> 4)];
            pair[1] = HEX_DIGITS[usize::from(byte & 0x0f)];
        }
        Ok(Self(digits))
    }

    /// A key that was stored outside the app (a tmux session option) and read
    /// back. `None` unless `text` is exactly 32 lower-case hex digits: pass
    /// the value without its line break. A session without a valid key is a
    /// legacy session.
    pub fn from_hex(text: &str) -> Option<Self> {
        let digits: [u8; Self::LEN] = text.as_bytes().try_into().ok()?;
        digits
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            .then_some(Self(digits))
    }

    /// The 32 hex digits, for the one place that hands the key to the shell.
    pub fn expose(&self) -> &str {
        // The digits are ASCII by construction.
        std::str::from_utf8(&self.0).unwrap_or_default()
    }

    /// Whether `field` is this key's field (`;k=` and the digits). The digits
    /// are compared in constant time.
    pub(crate) fn matches_field(&self, field: &[u8]) -> bool {
        if field.len() != Self::FIELD_LEN {
            return false;
        }
        let (prefix, digits) = field.split_at(Self::FIELD_PREFIX.len());
        bool::from(prefix.ct_eq(Self::FIELD_PREFIX) & digits.ct_eq(&self.0))
    }

    /// Whether `text` holds this key, or one half of it: what is left when
    /// other bytes landed between the digits. The digits are compared in
    /// constant time.
    pub(crate) fn is_in(&self, text: &str) -> bool {
        // Half a key fits one number, so a place in the text takes two
        // comparisons, not one for each digit.
        let append = |digits: u128, byte: &u8| digits << 8 | u128::from(*byte);
        let (first, second) = self.0.split_at(Self::LEN / 2);
        let halves = Zeroizing::new([first, second].map(|half| half.iter().fold(0, append)));
        let mut last = 0;
        text.as_bytes().iter().any(|byte| {
            last = append(last, byte);
            bool::from(last.ct_eq(&halves[0]) | last.ct_eq(&halves[1]))
        })
    }
}

impl std::fmt::Debug for MarkKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MarkKey([REDACTED])")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIGITS: &str = "000102030405060708090a0b0c0d0e0f";

    #[test]
    fn generated_keys_are_32_lower_case_hex_digits_and_differ() {
        let a = MarkKey::generate().unwrap();
        let b = MarkKey::generate().unwrap();
        for key in [&a, &b] {
            assert_eq!(key.expose().len(), 32);
            assert!(
                key.expose()
                    .bytes()
                    .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
            );
            assert!(MarkKey::from_hex(key.expose()).is_some());
        }
        assert_ne!(a.expose(), b.expose());
    }

    #[test]
    fn only_32_lower_case_hex_digits_are_a_key() {
        assert_eq!(MarkKey::from_hex(DIGITS).unwrap().expose(), DIGITS);
        for bad in [
            "",
            "000102030405060708090a0b0c0d0e0",
            "000102030405060708090a0b0c0d0e0f0",
            "000102030405060708090A0B0C0D0E0F",
            "000102030405060708090a0b0c0d0e0g",
            "000102030405060708090a0b0c0d0e0f\n",
            " 00102030405060708090a0b0c0d0e0f",
            "0001020304050607-8090a0b0c0d0e0f",
            // 32 bytes, but two of the digits are full-width.
            "\u{ff10}\u{ff10}0102030405060708090a0b0c0d",
        ] {
            assert!(MarkKey::from_hex(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn debug_output_never_shows_the_digits() {
        let key = MarkKey::from_hex(DIGITS).unwrap();
        assert_eq!(format!("{key:?}"), "MarkKey([REDACTED])");
        assert_eq!(format!("{:?}", Some(key)), "Some(MarkKey([REDACTED]))");
    }

    #[test]
    fn the_field_is_the_prefix_and_exactly_these_digits() {
        let key = MarkKey::from_hex(DIGITS).unwrap();
        assert!(key.matches_field(format!(";k={DIGITS}").as_bytes()));
        for bad in [
            format!(";k={}", DIGITS.to_uppercase()),
            format!(";k={}", "f".repeat(32)),
            format!(";K={DIGITS}"),
            format!(":k={DIGITS}"),
            format!("k={DIGITS}"),
            format!(";k={DIGITS}0"),
            format!(";k={}", &DIGITS[..31]),
            format!(";k={}1", &DIGITS[..31]),
            String::new(),
        ] {
            assert!(!key.matches_field(bad.as_bytes()), "{bad:?}");
        }
    }

    #[test]
    fn a_text_holds_the_key_when_it_holds_either_half() {
        let key = MarkKey::from_hex(DIGITS).unwrap();
        let (first, second) = DIGITS.split_at(16);
        for held in [
            DIGITS.to_string(),
            format!("/src;k={DIGITS}"),
            format!("{DIGITS}\u{e9}"),
            first.to_string(),
            format!("x{second}"),
            format!("{first}/evil{second}"),
            // Cut after the fifth digit.
            format!("/evil{}", &DIGITS[5..]),
        ] {
            assert!(key.is_in(&held), "{held:?}");
        }
        for other in [
            String::new(),
            "/srv/app".to_string(),
            first[..15].to_string(),
            second[1..].to_string(),
            format!("{}/{}", &first[..15], &second[1..]),
            second.to_uppercase(),
            "\u{e9}".repeat(40),
        ] {
            assert!(!key.is_in(&other), "{other:?}");
        }
    }

    #[test]
    fn the_digits_are_wiped() {
        fn wiped_when_dropped<T: ZeroizeOnDrop>() {}
        wiped_when_dropped::<MarkKey>();

        let mut key = MarkKey::from_hex(DIGITS).unwrap();
        key.zeroize();
        assert_eq!(key.0, [0u8; MarkKey::LEN]);
    }
}
