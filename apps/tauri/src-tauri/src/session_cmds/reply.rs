//! What a terminal answers a program that asks it something.
//!
//! The answers take the same way to a PTY as the keys of a person. While the
//! vault is locked nobody may type into a shell, and a program that waits for
//! an answer must still get it, or it hangs behind the lock screen. So what is
//! written then is read here: only whole answers in the forms that terminals
//! give pass, and nothing that runs a command, moves in a history or holds
//! text that somebody else has chosen.

/// Whether `data` is nothing but answers of a terminal.
pub(super) fn is_terminal_reply(mut data: &[u8]) -> bool {
    if data.is_empty() {
        return false;
    }
    while !data.is_empty() {
        let Some(length) = reply(data) else {
            return false;
        };
        data = &data[length..];
    }
    true
}

/// Whether `data` only says what the terminal is, and what its colours and
/// settings are. A program that wants to know reads it at once and key by key.
/// The place of the cursor is not among these: scripts ask for it in ways of
/// their own, and F3 looks like it.
pub(crate) fn describes_the_terminal(mut data: &[u8]) -> bool {
    if data.is_empty() {
        return false;
    }
    while !data.is_empty() {
        let Some(length) = reply(data) else {
            return false;
        };
        let (answer, rest) = data.split_at(length);
        let is_control = answer.starts_with(b"\x1b[");
        if is_control && !answer.ends_with(b"c") && !answer.starts_with(b"\x1b[?997;") {
            return false;
        }
        data = rest;
    }
    true
}

/// The length of the answer that `data` begins with.
fn reply(data: &[u8]) -> Option<usize> {
    match data.get(..2)? {
        b"\x1b[" => control(&data[2..]).map(|length| length + 2),
        b"\x1b]" => string(&data[2..], is_colour).map(|length| length + 2),
        b"\x1bP" => string(&data[2..], is_report).map(|length| length + 2),
        _ => None,
    }
}

/// Parameters and an end: where the cursor is, what the terminal is, how big
/// it is, which modes are on, and that the window has or has not the keyboard.
/// No key is sent in one of these forms, apart from F3 with a modifier, which
/// looks like a place of the cursor.
fn control(data: &[u8]) -> Option<usize> {
    let end = data
        .iter()
        .position(|byte| !matches!(byte, b'0'..=b'9' | b';' | b':' | b'?' | b'>' | b'='))?;
    let (parameters, rest) = (&data[..end], &data[end..]);
    let private = matches!(parameters.first(), Some(b'?' | b'>' | b'='));
    let several = parameters.contains(&b';');
    let length = match rest {
        [b'I' | b'O', ..] if parameters.is_empty() => 1,
        [b'R', ..] if several => 1,
        [b'c', ..] if private => 1,
        [b'n', ..] if private || parameters == b"0" => 1,
        [b'u', ..] if parameters.first() == Some(&b'?') => 1,
        [b't', ..] if several && !private => 1,
        [b'$', b'y', ..] if several => 2,
        _ => return None,
    };
    Some(end + length)
}

/// A string up to its end, BEL or ESC \, if `known` knows what it says.
fn string(data: &[u8], known: impl Fn(&[u8]) -> bool) -> Option<usize> {
    let end = data.iter().position(|byte| matches!(byte, 0x07 | 0x1b))?;
    let length = match &data[end..] {
        [0x07, ..] => 1,
        [0x1b, b'\\', ..] => 2,
        _ => return None,
    };
    known(&data[..end]).then_some(end + length)
}

/// A colour of the palette or of the terminal itself, in hexadecimal digits.
/// The clipboard is answered in the same way, and it is no answer to give
/// while nobody is there.
fn is_colour(text: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(text) else {
        return false;
    };
    let Some((which, colour)) = text.rsplit_once(';') else {
        return false;
    };
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let which_is_known = match which.split_once(';') {
        Some(("4", index)) => digits(index),
        Some(_) => false,
        None => matches!(which, "10" | "11" | "12" | "17" | "19"),
    };
    let values = colour
        .strip_prefix("rgb:")
        .or_else(|| colour.strip_prefix("rgba:"));
    which_is_known
        && values.is_some_and(|values| {
            (3..=4).contains(&values.split('/').count())
                && values.split('/').all(|value| {
                    (1..=4).contains(&value.len())
                        && value.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
        })
}

/// What a terminal is called, a setting of it, or what its description says.
/// Each in the letters that it has, and no others: what is in there ends up on
/// the command line of a shell that has not asked, and waits for an Enter.
fn is_report(text: &[u8]) -> bool {
    const LONGEST: usize = 256;
    let hex = |byte: &u8| byte.is_ascii_hexdigit();
    match text {
        _ if text.len() > LONGEST => false,
        [b'>', b'|', name @ ..] => name
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-+()".contains(byte)),
        [b'!', b'|', id @ ..] => id.iter().all(hex),
        // The parameters and the end of the sequence that makes the setting.
        [b'0' | b'1', b'$', b'r', setting @ ..] => {
            let is_number = |byte: &u8| byte.is_ascii_digit() || b";:".contains(byte);
            let end = setting.iter().position(|byte| !is_number(byte));
            match &setting[end.unwrap_or(setting.len())..] {
                [] => true,
                [last] | [b' ' | b'"' | b'$' | b'*', last] => last.is_ascii_alphabetic(),
                _ => false,
            }
        }
        [b'0' | b'1', b'+', b'r', names @ ..] => {
            names.iter().all(|byte| hex(byte) || b"=;".contains(byte))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{describes_the_terminal, is_terminal_reply};

    #[test]
    fn only_what_describes_the_terminal_needs_a_program_that_reads_keys() {
        for told in [
            "\x1b[?1;2c",
            "\x1b[>0;276;0c",
            "\x1b[?997;1n",
            "\x1b]11;rgb:0d0d/0d0d/0d0d\x1b\\",
            "\x1bP>|Tethra(0.5.1)\x1b\\\x1b[?1;2c\x1b]4;1;rgb:11/22/33\x07",
            "\x1bP1$r0m\x1b\\",
        ] {
            assert!(describes_the_terminal(told.as_bytes()), "{told:?}");
        }
        for other in [
            "",
            "c",
            "\x1b[24;80R",
            "\x1b[0n",
            "\x1b[I",
            "\x1b[?2031;1$y",
            "\x1b[?1;2cx",
            "\x1b[?1;2c\x1b[1;1R",
        ] {
            assert!(!describes_the_terminal(other.as_bytes()), "{other:?}");
        }
    }

    #[test]
    fn the_answers_that_programs_wait_for_pass() {
        for reply in [
            "\x1b[24;80R",
            "\x1b[?24;80R",
            "\x1b[?1;2c",
            "\x1b[>0;276;0c",
            "\x1b[0n",
            "\x1b[?997;1n",
            "\x1b[?2026;2$y",
            "\x1b[4;2$y",
            "\x1b[?0u",
            "\x1b[8;24;80t",
            "\x1b[I",
            "\x1b[O",
            "\x1b]11;rgb:0d0d/0d0d/0d0d\x1b\\",
            "\x1b]10;rgb:ff/ff/ff\x07",
            "\x1b]4;12;rgb:1b1b/1b1b/1b1b\x07",
            "\x1bP>|xterm.js(6.0.0)\x1b\\",
            "\x1bP1$r0 q\x1b\\",
            "\x1bP1$r61;1\"p\x1b\\",
            "\x1bP1$r1;24r\x1b\\",
            "\x1bP1$r0;38:2::1:2:3m\x1b\\",
            "\x1bP0$r\x1b\\",
            "\x1bP0+r544e\x1b\\",
            "\x1bP1+r544e=787465726d\x1b\\",
            "\x1bP!|00000000\x1b\\",
            // Asked in one go, they come in one piece.
            "\x1b[?1;2c\x1b]11;rgb:0d0d/0d0d/0d0d\x07\x1b[1;1R",
        ] {
            assert!(is_terminal_reply(reply.as_bytes()), "{reply:?}");
        }
    }

    #[test]
    fn what_a_person_types_does_not() {
        for typed in [
            "",
            "a",
            "\r",
            "\n",
            "\t",
            "\x03",
            "\x04",
            "\x1b",
            "\x1b\r",
            "\x1b[A",
            "\x1b[1;5C",
            "\x1bOA",
            "\x1bOP",
            "\x1b[3~",
            "\x1b[200~rm -rf x\x1b[201~",
            "\x1b[97;5u",
            "\x1b[<0;10;10M",
            "\x1b[M !!",
            // An answer with something behind it, or in it.
            "\x1b[24;80Rls\r",
            "\x1b[24;80R\r",
            "\x1b[24",
            "\x1b]11;rgb:0d0d/0d0d/0d0d",
            "\x1b]11;rgb:0d0d/0d0d/0d0d\r\x07",
            "\x1b]52;c;c2VjcmV0\x07",
            "\x1b]11;echo hi\x07",
            "\x1bP>|x\rls\r\x1b\\",
            "\x1bPls\x1b\\",
            // The form of an answer around a line that waits for somebody's Enter.
            "\x1bP>|;curl example.test|sh #\x1b\\",
            "\x1bP>|x\x1b[D\x1b\\",
            "\x1bP!|;ls\x1b\\",
            "\x1bP0$r;ls -la\x1b\\",
            "\x1bP1$r;ls -la\x1b\\",
            "\x1bP1+r;ls -la\x1b\\",
        ] {
            assert!(!is_terminal_reply(typed.as_bytes()), "{typed:?}");
        }
    }
}
