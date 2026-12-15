//! The per-session key that authenticates shell marks.
//!
//! Any program can print an OSC 133 string, so a mark only counts as coming
//! from the shell integration when it ends with this key. The app gives the
//! key to the shell out of band (its environment, or a tmux session option);
//! the shell appends it as the last field of every mark it writes.
//!
//! The key travels as one half of a [`SessionSecret`]. A shell only gets one
//! when what starts it is known to take it out of the environment again.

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
        // A constant length, so each pair is an array. Every byte becomes two digits.
        let (pairs, _) = digits.as_chunks_mut::<2>();
        for (pair, byte) in pairs.iter_mut().zip(raw.iter()) {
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

impl PartialEq for MarkKey {
    fn eq(&self, other: &Self) -> bool {
        self.0.ct_eq(&other.0).into()
    }
}

impl Eq for MarkKey {}

/// The variable that hands a [`SessionSecret`] to a shell.
pub(super) const MARK_KEY_VARIABLE: &str = "TETHRA_MARK_KEY";

/// Where the digits of a [`SessionSecret`] go in a command for a host.
pub(super) const MARK_KEY_PLACEHOLDER: &str = "__TETHRA_MARK_KEY__";

/// What the app and one shell know and nobody else does: the key of the
/// shell's marks, and a token of the same kind for what the app asks the
/// shell's line editor to do. They are two because a program that reads the
/// terminal at the wrong moment sees the token.
///
/// The shell gets both at once, as 64 hex digits: the key, then the token.
/// Like the key alone, they stay in Rust.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SessionSecret {
    mark_key: MarkKey,
    op_token: MarkKey,
}

/// What the app can ask the line editor of a shell to do, behind a prompt of
/// which the shell has said that it can (`hooks/tethra.zsh`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineOp<'a> {
    /// Do what Tab does, and name the candidates instead of listing them.
    Complete,
    /// Put this candidate of the last answer on the line. The first is 1.
    Choose(u32),
    /// Delete from `start` up to `end` and put the cursor there, if the line
    /// has `length` characters. The places are counted in characters. From then
    /// on the shell's line reports carry `number`.
    Edit {
        start: u32,
        end: u32,
        length: u32,
        number: u32,
    },
    /// Look through the rest of a long history for what goes on from the line.
    Suggest,
    /// Name the newest commands of the history that have `text` in them, in an
    /// answer that carries `number`. Of a `text` that [`LineOp::can_be_typed`]
    /// refuses, only the characters that can be typed are sent.
    History { number: u32, text: &'a str },
}

impl LineOp<'_> {
    /// What is looked for is typed into the terminal. It has no character that
    /// ends the request or means something to a terminal, and it is not longer
    /// than a shell reads.
    pub fn can_be_typed(&self) -> bool {
        match self {
            Self::History { text, .. } => {
                text.len() <= Self::LONGEST_TEXT && !text.contains(char::is_control)
            }
            _ => true,
        }
    }

    const LONGEST_TEXT: usize = 400;
}

impl SessionSecret {
    /// Number of hex digits in a secret.
    pub const LEN: usize = 2 * MarkKey::LEN;

    /// A new secret from the operating system's random source.
    pub fn generate() -> Result<Self> {
        Ok(Self {
            mark_key: MarkKey::generate()?,
            op_token: MarkKey::generate()?,
        })
    }

    /// A secret that was kept outside the app, in the option of a tmux
    /// session. `None` unless `text` is exactly 64 lower-case hex digits.
    pub fn from_hex(text: &str) -> Option<Self> {
        let (mark_key, op_token) = text.split_at_checked(MarkKey::LEN)?;
        Some(Self {
            mark_key: MarkKey::from_hex(mark_key)?,
            op_token: MarkKey::from_hex(op_token)?,
        })
    }

    /// The key that the shell's marks carry.
    pub fn mark_key(&self) -> &MarkKey {
        &self.mark_key
    }

    /// What to type at the shell's prompt to have it do `op`. A program that
    /// reads the terminal in the shell's place gets to see the token.
    pub fn line_op(&self, op: LineOp) -> Zeroizing<Vec<u8>> {
        let mut typed = Zeroizing::new(Vec::with_capacity(2 * MarkKey::LEN));
        typed.extend_from_slice(b"\x1b[7701~");
        typed.extend_from_slice(&self.op_token.0);
        match op {
            LineOp::Complete => typed.extend_from_slice(b";m"),
            LineOp::Choose(number) => {
                typed.extend_from_slice(format!(";p;{number}").as_bytes());
            }
            LineOp::Edit {
                start,
                end,
                length,
                number,
            } => {
                typed.extend_from_slice(format!(";e;{start};{end};{length};{number}").as_bytes());
            }
            LineOp::Suggest => typed.extend_from_slice(b";s"),
            LineOp::History { number, text } => {
                let text: String = text.chars().filter(|one| !one.is_control()).collect();
                let text = text.replace('\\', r"\\");
                typed.extend_from_slice(format!(";h;{number};{text}").as_bytes());
            }
        }
        typed.push(0x07);
        typed
    }

    /// The 64 digits, for the one place that hands them to the shell.
    fn expose(&self) -> Zeroizing<String> {
        let mut digits = Zeroizing::new(String::with_capacity(Self::LEN));
        digits.push_str(self.mark_key.expose());
        digits.push_str(self.op_token.expose());
        digits
    }

    /// A new secret for the shell that `command` starts on a host, to be put
    /// in with [`fill_mark_key`]. `None` if the command has no place for one.
    pub(crate) fn for_command(command: &str) -> Option<Self> {
        command
            .contains(MARK_KEY_PLACEHOLDER)
            .then(Self::generate_or_warn)?
    }

    /// The variable with a new secret for a shell of this machine that starts
    /// with `files` (name and content).
    ///
    /// `None` unless one of them takes the variable out of the environment
    /// again. It would stay there otherwise, and every program of the tab
    /// could read it and sign marks of its own.
    pub fn variable_for(files: &[(&str, &str)]) -> Option<(String, String)> {
        files
            .iter()
            .any(|(_, content)| content.lines().any(line_takes_key_out))
            .then(Self::generate_or_warn)?
            .map(|secret| (MARK_KEY_VARIABLE.to_owned(), secret.expose().to_string()))
    }

    /// The secret that a shell gets with the environment `env`, if it gets
    /// one.
    pub fn in_environment(env: &[(String, String)]) -> Option<Self> {
        let own = env.iter().rev().find(|(name, _)| name == MARK_KEY_VARIABLE);
        own.and_then(|(_, digits)| Self::from_hex(digits))
    }

    /// A terminal without a key works. One that does not open does not.
    fn generate_or_warn() -> Option<Self> {
        Self::generate()
            .inspect_err(|error| tracing::warn!(%error, "the shell gets no key for its marks"))
            .ok()
    }
}

impl std::fmt::Debug for SessionSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionSecret([REDACTED])")
    }
}

/// Whether `line` takes [`MARK_KEY_VARIABLE`] out of the environment. A
/// comment does not. PowerShell removes an environment variable with
/// `Remove-Item Env:NAME`; the other shells use `unset`.
fn line_takes_key_out(line: &str) -> bool {
    let line = line.trim_start();
    if line.starts_with('#') {
        return false;
    }
    let mut words = line.split_whitespace();
    if words.next() == Some("unset") && words.any(|word| word == MARK_KEY_VARIABLE) {
        return true;
    }
    line.contains("Remove-Item") && line.contains(&format!("Env:{MARK_KEY_VARIABLE}"))
}

/// `command` with the digits of `secret` in every place that is left for
/// them, or with nothing there, which a shell takes for no key.
///
/// The result is wiped when it is dropped. Do not log it.
pub fn fill_mark_key(command: &str, secret: Option<&SessionSecret>) -> Zeroizing<String> {
    let digits = secret.map(SessionSecret::expose).unwrap_or_default();
    let places = command.matches(MARK_KEY_PLACEHOLDER).count();
    // As long as it will get: a string that grows leaves its beginnings, with
    // digits in them, behind in memory.
    let mut filled = Zeroizing::new(String::with_capacity(command.len() + places * digits.len()));
    for (index, piece) in command.split(MARK_KEY_PLACEHOLDER).enumerate() {
        if index > 0 {
            filled.push_str(&digits);
        }
        filled.push_str(piece);
    }
    filled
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

    /// Two halves that cannot be taken for each other.
    fn secret() -> (String, SessionSecret) {
        let digits = format!("{DIGITS}{}", DIGITS.replace('0', "f"));
        let secret = SessionSecret::from_hex(&digits).expect("64 digits");
        (digits, secret)
    }

    #[test]
    fn a_secret_is_the_key_of_the_marks_and_then_the_token() {
        let (digits, secret) = secret();
        assert_eq!(secret.mark_key().expose(), DIGITS);
        assert_eq!(secret.op_token.expose(), DIGITS.replace('0', "f"));
        assert_eq!(*secret.expose(), digits);
        for bad in [
            String::new(),
            DIGITS.to_owned(),
            digits[..63].to_owned(),
            format!("{digits}0"),
            format!("{digits}\n"),
            format!(" {}", &digits[1..]),
            digits.to_uppercase(),
            format!("{}g", &digits[..63]),
            // 64 bytes, and the middle of them is inside a letter.
            format!("{}\u{e9}{}", &digits[..31], &digits[33..]),
        ] {
            assert!(SessionSecret::from_hex(&bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn a_request_is_one_key_with_the_token() {
        let (digits, secret) = secret();
        let token = &digits[MarkKey::LEN..];
        let edit = LineOp::Edit {
            start: 1,
            end: 20,
            length: 300,
            number: 4_000,
        };
        let ops = [
            (LineOp::Complete, "m"),
            (LineOp::Choose(7), "p;7"),
            (edit, "e;1;20;300;4000"),
            (LineOp::Suggest, "s"),
            (history(9, ""), "h;9;"),
            (history(9, r"a;b \x1b \u{e9}"), r"h;9;a;b \\x1b \\u{e9}"),
        ];
        for (op, said) in ops {
            assert!(op.can_be_typed(), "{op:?}");
            let typed = format!("\x1b[7701~{token};{said}\x07");
            assert_eq!(secret.line_op(op).as_slice(), typed.as_bytes());
        }
    }

    fn history(number: u32, text: &str) -> LineOp<'_> {
        LineOp::History { number, text }
    }

    /// Whatever is looked for, the request begins and ends where it should.
    #[test]
    fn what_is_looked_for_stays_inside_the_request() {
        let (_, secret) = secret();
        for text in ["a\x07ls\r", "\x1b[201~", "two\nlines", "\u{9b}x", "\x7f"] {
            assert!(!history(1, text).can_be_typed(), "{text:?}");
            let typed = secret.line_op(history(1, text));
            let typed = std::str::from_utf8(&typed).expect("UTF-8");
            let inside = &typed[1..typed.len() - 1];
            assert!(typed.ends_with('\x07') && !inside.contains(char::is_control));
        }
        assert!(!history(1, &"x".repeat(401)).can_be_typed());
        assert!(history(1, &"x".repeat(400)).can_be_typed());
    }

    #[test]
    fn every_new_secret_is_four_numbers_nobody_has_seen() {
        let secrets = [(); 8].map(|()| SessionSecret::generate().expect("random bytes"));
        let mut halves: Vec<&str> = secrets
            .iter()
            .flat_map(|secret| [secret.mark_key.expose(), secret.op_token.expose()])
            .flat_map(|digits| [&digits[..16], &digits[16..]])
            .collect();
        halves.sort_unstable();
        halves.dedup();
        assert_eq!(halves.len(), 32);
        assert_eq!(
            SessionSecret::from_hex(&secrets[0].expose()).as_ref(),
            Some(&secrets[0])
        );
        assert_ne!(secrets[0], secrets[1]);
    }

    #[test]
    fn a_secret_is_wiped_and_never_printed() {
        fn wiped_when_dropped<T: ZeroizeOnDrop>() {}
        wiped_when_dropped::<SessionSecret>();

        let (_, mut secret) = secret();
        assert_eq!(format!("{secret:?}"), "SessionSecret([REDACTED])");
        secret.zeroize();
        assert_eq!(secret.mark_key.0, [0u8; MarkKey::LEN]);
        assert_eq!(secret.op_token.0, [0u8; MarkKey::LEN]);
    }

    #[test]
    fn a_command_gets_the_digits_in_every_place_or_nothing_there() {
        let (digits, secret) = secret();
        let command = "a='__TETHRA_MARK_KEY__'; b=1 c='__TETHRA_MARK_KEY__' __TETHRA_MARK_KEY";
        let filled = fill_mark_key(command, Some(&secret));
        assert_eq!(
            *filled,
            format!("a='{digits}'; b=1 c='{digits}' __TETHRA_MARK_KEY")
        );
        // It never had to grow.
        assert_eq!(filled.capacity(), command.len() + 2 * SessionSecret::LEN);
        assert_eq!(
            *fill_mark_key(command, None),
            "a=''; b=1 c='' __TETHRA_MARK_KEY"
        );
        for plain in ["", "exec sh"] {
            assert_eq!(*fill_mark_key(plain, Some(&secret)), plain);
        }
        assert!(SessionSecret::for_command(command).is_some());
        assert!(SessionSecret::for_command("exec sh").is_none());
    }

    /// A key that stays in the environment is one that every program has.
    #[test]
    fn a_local_shell_gets_a_secret_only_if_a_start_up_file_takes_it_away() {
        let variable_for = |content| SessionSecret::variable_for(&[("hook", "# hook"), content]);
        for content in [
            "",
            "# unset TETHRA_MARK_KEY",
            "k=$TETHRA_MARK_KEY\nexport TETHRA_MARK_KEY",
            "unset TETHRA_MARK_KEY_2 TETHRA_ZSH_HOOK",
        ] {
            assert_eq!(variable_for((".zshenv", content)), None, "{content:?}");
        }
        let content = "k=${TETHRA_MARK_KEY-}\nunset TETHRA_ZSH_HOOK TETHRA_MARK_KEY\n";
        let (name, value) = variable_for((".zshenv", content)).expect("it is taken away");
        assert_eq!(name, "TETHRA_MARK_KEY");

        let env = |value: &str| [("TERM", "xterm"), (&*name, value)].map(owned);
        let given = SessionSecret::in_environment(&env(&value)).expect("the shell has it");
        assert_eq!(*given.expose(), value);
        assert_eq!(SessionSecret::in_environment(&env("")), None);
        assert_eq!(SessionSecret::in_environment(&[]), None);
    }

    fn owned((name, value): (&str, &str)) -> (String, String) {
        (name.to_owned(), value.to_owned())
    }

    /// The scripts say where the key goes, and here is what is looked for.
    /// Both have to mean the same, or no shell gets a key and nobody notices.
    #[test]
    fn the_scripts_that_know_the_key_are_given_one() {
        use crate::terminal::{
            HookShell, local_shell_plan, ssh_default_wrapper_command, ssh_persistent_plain_command,
            ssh_persistent_wrapper_command,
        };

        for shell in [HookShell::Zsh, HookShell::Bash, HookShell::PowerShell] {
            let plan = local_shell_plan(shell, "/dir", None, true);
            let mentions = |(_, text): &(_, &str)| text.contains(MARK_KEY_VARIABLE);
            assert_eq!(
                SessionSecret::variable_for(&plan.files).is_some(),
                plan.files.iter().any(mentions),
                "{shell:?}"
            );
        }
        let (digits, secret) = secret();
        for command in [
            ssh_default_wrapper_command(),
            ssh_persistent_wrapper_command("tethra-test1"),
        ] {
            let filled = fill_mark_key(&command, Some(&secret));
            let knows_it = command.contains(MARK_KEY_VARIABLE);
            assert_eq!(SessionSecret::for_command(&command).is_some(), knows_it);
            assert_eq!(filled.contains(&digits), knows_it);
        }
        let plain = ssh_persistent_plain_command("tethra-test1");
        assert!(SessionSecret::for_command(&plain).is_none());
    }
}
