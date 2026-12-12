//! Which of the clients of a tmux session is this app's own.
//!
//! A connection that is gone can have a client at the host for up to two hours:
//! nothing tells the host before. A client that has another size than the one in
//! use makes tmux redraw the pane instead of scrolling it, for everybody, and
//! the lines in between reach no scrollback. So a tab that attaches again ends
//! its own former client first, and needs to know which one that is.
//!
//! The name of its terminal says nothing: the system gives it to the next login.
//! What does not come again is the process that the host started for the tab,
//! together with the process that started it, which serves the connection. The
//! command of a tab tells both before anything else, in a sequence that is taken
//! out of the output here.

use bytes::{Bytes, BytesMut};

use super::session::PATH_PRELUDE;

/// The process at the host that a tab's command runs in, and its parent. tmux's
/// client is that process, or a child of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct MuxClient {
    pub process: u32,
    pub parent: u32,
}

const BEGIN: &[u8] = b"\x1b]7701;tethra-client;";
const END: u8 = 0x07;
/// The two numbers, the dot between them and the end.
const LONGEST: usize = BEGIN.len() + 22;
/// A start-up file of the login shell may print before the command begins. What
/// comes after this many bytes is the command's own output.
const LOOKED_AT: usize = 16 * 1024;

/// Tells [`ClientInOutput`] who this is, where there is a tmux to be a client of.
/// `tmux` is on the `PATH` by then, if it is there.
pub(super) const TELL_CLIENT: &str = "command -v tmux >/dev/null 2>&1 && \
     printf '\\033]7701;tethra-client;%s.%s\\007' \"$$\" \"$PPID\"\n";

/// The parent of a process, as a function for `sh`.
pub const PARENT_OF: &str = r#"_parent() {
  if [ -r "/proc/$1/stat" ]; then
    sed 's/^.*) [^ ]* \([0-9]*\) .*$/\1/' "/proc/$1/stat" 2>/dev/null
  else
    ps -o ppid= -p "$1" 2>/dev/null | tr -d ' '
  fi
}
"#;

impl MuxClient {
    /// From `process.parent`, as [`Display`](std::fmt::Display) writes it.
    pub fn parse(text: &str) -> Option<Self> {
        let (process, parent) = text.split_once('.')?;
        let number = |digits: &str| {
            let plain = digits.bytes().all(|byte| byte.is_ascii_digit());
            digits.parse::<u32>().ok().filter(|n| plain && *n > 1)
        };
        Some(Self {
            process: number(process)?,
            parent: number(parent)?,
        })
    }

    /// Lines for `sh` that end this client if it still looks at the session
    /// `name`, and no other. `tmux` is on the `PATH` by then, or nothing happens.
    pub(super) fn end_script(self, name: &str) -> String {
        let Self { process, parent } = self;
        format!(
            r#"(
{PARENT_OF}IFS=' '
tmux -u -L tethra list-clients -t '={name}' -F '#{{client_pid}} #{{client_tty}}' | while read -r _c _y; do
  [ "$_c" = {process} ] || [ "$(_parent "$_c")" = {process} ] || continue
  [ "$(_parent {process})" = {parent} ] || continue
  tmux -u -L tethra detach-client -t "$_y"
done
) </dev/null >/dev/null 2>&1
"#
        )
    }

    /// The command that ends every client of the session `name` but this one, and
    /// says `ended` once it has looked at them all.
    pub fn end_others_command(self, name: &str) -> String {
        let Self { process, .. } = self;
        crate::terminal::stage0_encode(&format!(
            r#"{PATH_PRELUDE}{PARENT_OF}IFS=' '
tmux -u -L tethra list-clients -t '={name}' -F '#{{client_pid}} #{{client_tty}}' 2>/dev/null | while read -r _c _y; do
  [ "$_c" = {process} ] || [ "$(_parent "$_c")" = {process} ] || tmux -u -L tethra detach-client -t "$_y" 2>/dev/null
done
echo ended
"#
        ))
    }
}

impl std::fmt::Display for MuxClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.process, self.parent)
    }
}

/// Takes what [`TELL_CLIENT`] printed out of a terminal's output.
pub(super) struct ClientInOutput {
    /// The end of what has come, which may be the beginning of the sequence.
    held: BytesMut,
    seen: usize,
    done: bool,
}

impl ClientInOutput {
    /// `told`: whether the command tells it at all.
    pub(super) fn new(told: bool) -> Self {
        Self {
            held: BytesMut::new(),
            seen: 0,
            done: !told,
        }
    }

    /// What of the output goes on now, and who the client is once that is known.
    pub(super) fn take(&mut self, data: Bytes) -> (Bytes, Option<MuxClient>) {
        if self.done {
            return (data, None);
        }
        self.seen += data.len();
        self.held.extend_from_slice(&data);
        if let Some(at) = find(&self.held, BEGIN) {
            let text = &self.held[at + BEGIN.len()..];
            if let Some(len) = text.iter().position(|byte| *byte == END) {
                self.done = true;
                let told = std::str::from_utf8(&text[..len]).ok();
                let client = told.and_then(MuxClient::parse);
                let mut all = std::mem::take(&mut self.held);
                let rest = all.split_off(at + BEGIN.len() + len + 1);
                all.truncate(at);
                all.unsplit(rest);
                return (all.freeze(), client);
            }
            if self.held.len() - at < LONGEST {
                return (self.held.split_to(at).freeze(), None);
            }
            // It only looked like one.
            return (self.rest(), None);
        }
        if self.seen > LOOKED_AT {
            return (self.rest(), None);
        }
        let open = (1..BEGIN.len().min(self.held.len() + 1))
            .rev()
            .find(|len| self.held.ends_with(&BEGIN[..*len]))
            .unwrap_or(0);
        let whole = self.held.len() - open;
        (self.held.split_to(whole).freeze(), None)
    }

    /// What is still held when the output ends.
    pub(super) fn rest(&mut self) -> Bytes {
        self.done = true;
        std::mem::take(&mut self.held).freeze()
    }
}

pub(super) fn find(text: &[u8], what: &[u8]) -> Option<usize> {
    text.windows(what.len()).position(|window| window == what)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn through(pieces: &[&[u8]]) -> (Vec<u8>, Option<MuxClient>) {
        let mut reads = ClientInOutput::new(true);
        let (mut out, mut client) = (Vec::new(), None);
        for piece in pieces {
            let (data, told) = reads.take(Bytes::copy_from_slice(piece));
            out.extend_from_slice(&data);
            client = client.or(told);
        }
        out.extend_from_slice(&reads.rest());
        (out, client)
    }

    #[test]
    fn the_client_is_taken_out_of_the_output_however_it_is_cut() {
        let text = b"motd\x1b]7701;tethra-client;4711.12\x07\x1b[H\x1b[2J".as_slice();
        let who = MuxClient {
            process: 4711,
            parent: 12,
        };
        for cut in 0..=text.len() {
            let (out, client) = through(&[&text[..cut], &text[cut..]]);
            assert_eq!(out, b"motd\x1b[H\x1b[2J", "cut at {cut}");
            assert_eq!(client, Some(who), "cut at {cut}");
        }
        let bytes: Vec<&[u8]> = text.chunks(1).collect();
        assert_eq!(through(&bytes), (b"motd\x1b[H\x1b[2J".to_vec(), Some(who)));
    }

    #[test]
    fn other_output_goes_on_as_it_came() {
        for text in [
            b"\x1b]7701;tethra-client;1234567890123456789012345 no end".as_slice(),
            b"\x1b]7701;",
            b"\x1b]7701;other;1\x07",
            b"plain",
        ] {
            assert_eq!(through(&[text]), (text.to_vec(), None));
        }
        let (out, client) = through(&[b"\x1b]7701;tethra-client;0.x\x07a"]);
        assert_eq!((out.as_slice(), client), (b"a".as_slice(), None));
        // The command begins with it. Later it is something that a program prints.
        let long = vec![b'x'; LOOKED_AT + 1];
        let late = b"\x1b]7701;tethra-client;4711.12\x07".as_slice();
        assert_eq!(through(&[&long, late]), ([&long, late].concat(), None));
        let mut none = ClientInOutput::new(false);
        assert_eq!(none.take(Bytes::from_static(late)).0, late);
    }

    /// What runs there is a shell of its own then, which ends with its
    /// connection: nobody may take it for a client that comes and goes.
    #[cfg(unix)]
    #[test]
    fn a_host_without_tmux_has_no_client() {
        let said = |tmux: &str| {
            let script = TELL_CLIENT.replace("tmux", tmux) + "echo begins";
            let shell = std::process::Command::new("/bin/sh");
            let ran = { shell }.args(["-c", &script]).output().expect("a shell");
            through(&[&ran.stdout])
        };
        // Something that is there on every computer stands in for it.
        let (out, client) = said("ls");
        assert_eq!(
            (out.as_slice(), client.is_some()),
            (b"begins\n".as_slice(), true)
        );
        assert_eq!(said("no-such-program"), (b"begins\n".to_vec(), None));
    }

    #[test]
    fn a_client_survives_being_written_down() {
        let who = MuxClient {
            process: 4711,
            parent: 12,
        };
        assert_eq!(MuxClient::parse(&who.to_string()), Some(who));
        for wrong in ["", "1.2", "4711", "4711.", "+5.6", "5.6.7", "5;rm.6"] {
            assert_eq!(MuxClient::parse(wrong), None, "{wrong}");
        }
    }
}
