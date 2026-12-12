//! The clipboard as a terminal uses it.

use std::collections::VecDeque;
use std::mem::Discriminant;
use std::time::{Duration, Instant};

use crate::vt::ClipboardRead;

/// Where a terminal copies text to and pastes it from. Every session reaches
/// the clipboard through the one its manager was made with, so a test can
/// hand in its own and leave the user's clipboard alone.
pub trait Clipboard: Send + Sync {
    /// The text on the clipboard, if it holds any.
    fn read(&self) -> Option<String>;
    /// Replaces what is on the clipboard. False when it could not be written.
    fn write(&self, text: &str) -> bool;
}

/// The most text one OSC 52 request may put on the clipboard, and the most
/// clipboard text a program is given in answer to one.
pub const OSC52_MAX_BYTES: usize = 1024 * 1024;

/// How many reads of one session may wait for their answers.
const MAX_WAITING_READS: usize = 8;

/// How long the user is not told of a refusal of the same kind again.
const REFUSAL_NOTICE_EVERY: Duration = Duration::from_secs(10);

/// What a program in the terminal may do with the clipboard through OSC 52.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Osc52Policy {
    /// Nothing.
    Off,
    /// Put text on it, but not read it.
    #[default]
    Write,
    /// Put text on it and read it.
    ReadWrite,
}

impl Osc52Policy {
    /// The policy a stored setting names. A value that is not one of the
    /// three names means `Write`: a setting that cannot be understood never
    /// opens the clipboard to reading.
    pub fn from_pref(pref: &str) -> Self {
        match pref {
            "off" => Self::Off,
            "readWrite" => Self::ReadWrite,
            _ => Self::Write,
        }
    }
}

/// What a program did with the clipboard through OSC 52, or tried to, for
/// the user to be told. It carries sizes and never the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardNotice {
    /// Text was put on the clipboard. `chars` is the number the user is
    /// told: characters, so an emoji is one and not the two units that the
    /// web view's `length` makes of it.
    Written { chars: usize, bytes: usize },
    /// A write was refused: programs may not use the clipboard.
    WriteRefused { bytes: usize },
    /// A write was refused: it was larger than [`OSC52_MAX_BYTES`].
    WriteTooLarge { bytes: usize },
    /// A write was allowed, but the system did not carry it out.
    WriteFailed { bytes: usize },
    /// The clipboard was read.
    Read { bytes: usize },
    /// A read was answered with nothing: the clipboard held more than
    /// [`OSC52_MAX_BYTES`].
    ReadTooLarge { bytes: usize },
    /// A read was refused. The program got no answer of any kind.
    ReadRefused,
}

/// Keeps the user from being told of the same refusal over and over: a
/// program can ask as often as it likes.
#[derive(Debug, Default)]
pub struct RefusalLimit {
    told: Vec<(Discriminant<ClipboardNotice>, Instant)>,
}

impl RefusalLimit {
    /// Whether the user is told of `notice` at `now`. They always are, unless
    /// it is a refusal of a kind they were told of a moment ago.
    pub fn tells(&mut self, notice: &ClipboardNotice, now: Instant) -> bool {
        use ClipboardNotice::{ReadRefused, WriteRefused, WriteTooLarge};
        if !matches!(
            notice,
            ReadRefused | WriteRefused { .. } | WriteTooLarge { .. }
        ) {
            return true;
        }
        let kind = std::mem::discriminant(notice);
        match self.told.iter_mut().find(|(told, _)| *told == kind) {
            Some((_, at)) if now.duration_since(*at) < REFUSAL_NOTICE_EVERY => return false,
            Some((_, at)) => *at = now,
            None => self.told.push((kind, now)),
        }
        true
    }
}

/// What the programs of a session asked of the clipboard, in order, until
/// the main thread, which the clipboard belongs to, has done it.
///
/// A program can ask far faster than that. What waits here is bounded, or the
/// window would stand still long after the program is gone: of copies that
/// follow each other only the newest could stay on the clipboard, so only
/// that one is made, and only [`MAX_WAITING_READS`] reads wait at a time,
/// because the answer to each can be as large as the clipboard.
#[derive(Debug, Default)]
pub struct ClipboardQueue {
    waiting: VecDeque<Waiting>,
}

#[derive(Debug)]
enum Waiting {
    Copy(String),
    Read {
        /// None once the answer is being made.
        read: Option<ClipboardRead>,
        /// The replies to what was asked for after this read.
        after: Vec<Vec<u8>>,
    },
}

/// The request whose turn it is.
#[derive(Debug)]
pub enum ClipboardRequest {
    /// Put this on the clipboard.
    Copy(String),
    /// Answer this, then call [`ClipboardQueue::finish_read`].
    Read(ClipboardRead),
}

impl ClipboardQueue {
    /// Queues a copy. False when it takes the place of one that waits: there
    /// is one request to carry out for the two of them.
    #[must_use]
    pub fn copy(&mut self, text: String) -> bool {
        if let Some(Waiting::Copy(waiting)) = self.waiting.back_mut() {
            *waiting = text;
            return false;
        }
        self.waiting.push_back(Waiting::Copy(text));
        true
    }

    /// Queues a read. False when too many wait already: it is not answered.
    #[must_use]
    pub fn read(&mut self, read: ClipboardRead) -> bool {
        let reads = self
            .waiting
            .iter()
            .filter(|request| matches!(request, Waiting::Read { .. }))
            .count();
        if reads >= MAX_WAITING_READS {
            return false;
        }
        self.waiting.push_back(Waiting::Read {
            read: Some(read),
            after: Vec::new(),
        });
        true
    }

    /// The replies that wait for the last read to be answered, if there is
    /// one. A reply to something asked for later belongs behind them, so that
    /// a program gets its replies in the order it asked.
    pub fn behind_last_read(&mut self) -> Option<&mut Vec<Vec<u8>>> {
        self.waiting
            .iter_mut()
            .rev()
            .find_map(|request| match request {
                Waiting::Read { after, .. } => Some(after),
                Waiting::Copy(_) => None,
            })
    }

    /// The request to carry out now. A read keeps its place until it is
    /// finished.
    pub fn start(&mut self) -> Option<ClipboardRequest> {
        if let Some(Waiting::Read { read, .. }) = self.waiting.front_mut() {
            return read.take().map(ClipboardRequest::Read);
        }
        match self.waiting.pop_front() {
            Some(Waiting::Copy(text)) => Some(ClipboardRequest::Copy(text)),
            _ => None,
        }
    }

    /// Ends the read that was started, and gives the replies that waited for
    /// it.
    pub fn finish_read(&mut self) -> Vec<Vec<u8>> {
        match self.waiting.pop_front() {
            Some(Waiting::Read { after, .. }) => after,
            // Only a read that was started is finished.
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vt::TerminalEngine;

    /// A read as the engine hands it out; it is told apart by `count`, the
    /// number of reports asked for before it.
    fn read(count: usize) -> ClipboardRead {
        let mut engine = TerminalEngine::with_defaults(80, 24);
        engine.set_osc52_policy(Osc52Policy::ReadWrite);
        let mut output = b"\x1b[6n".repeat(count);
        output.extend_from_slice(b"\x1b]52;c;?\x07");
        engine
            .feed(&output)
            .clipboard_read
            .expect("an allowed read")
    }

    /// Carries out everything that waits, and says what it was.
    fn carry_out(queue: &mut ClipboardQueue) -> Vec<String> {
        let mut done = Vec::new();
        while let Some(request) = queue.start() {
            match request {
                ClipboardRequest::Copy(text) => done.push(format!("copy {text}")),
                ClipboardRequest::Read(read) => {
                    done.push(format!("read {}", read.after));
                    for reply in queue.finish_read() {
                        done.push(format!("reply {}", String::from_utf8_lossy(&reply)));
                    }
                }
            }
        }
        done
    }

    #[test]
    fn of_copies_in_a_row_only_the_newest_is_made() {
        let mut queue = ClipboardQueue::default();
        assert!(queue.copy("a".into()));
        assert!(!queue.copy("b".into()), "it takes the place of the first");
        assert!(!queue.copy("c".into()));
        assert_eq!(carry_out(&mut queue), ["copy c"]);

        // A read between two of them is answered with the first.
        assert!(queue.copy("a".into()));
        assert!(queue.read(read(0)));
        assert!(queue.copy("b".into()));
        assert!(!queue.copy("c".into()));
        assert_eq!(carry_out(&mut queue), ["copy a", "read 0", "copy c"]);

        // One that is being made is not replaced: the next is made after it.
        assert!(queue.copy("a".into()));
        assert!(matches!(queue.start(), Some(ClipboardRequest::Copy(text)) if text == "a"));
        assert!(queue.copy("b".into()));
        assert_eq!(carry_out(&mut queue), ["copy b"]);
        assert!(queue.start().is_none());
    }

    #[test]
    fn few_reads_wait_and_the_rest_get_no_answer() {
        let mut queue = ClipboardQueue::default();
        for count in 0..MAX_WAITING_READS {
            assert!(queue.read(read(count)), "read {count}");
        }
        assert!(!queue.read(read(99)));
        // Copies between them are bounded with them.
        for _ in 0..3 {
            let _ = queue.copy("x".into());
            assert!(!queue.read(read(99)));
        }
        // The one being answered still counts; once it is done there is room.
        assert!(matches!(queue.start(), Some(ClipboardRequest::Read(_))));
        assert!(!queue.read(read(99)));
        let _ = queue.finish_read();
        assert!(queue.read(read(8)));
        assert_eq!(
            carry_out(&mut queue),
            [
                "read 1", "read 2", "read 3", "read 4", "read 5", "read 6", "read 7", "copy x",
                "read 8"
            ]
        );
    }

    #[test]
    fn a_reply_waits_behind_the_last_read_until_it_is_answered() {
        let mut queue = ClipboardQueue::default();
        assert!(queue.behind_last_read().is_none(), "nothing to wait for");
        let _ = queue.copy("a".into());
        assert!(queue.behind_last_read().is_none(), "a copy has no reply");

        let _ = queue.read(read(1));
        let _ = queue.read(read(2));
        let _ = queue.copy("b".into());
        let reply = |queue: &mut ClipboardQueue, text: &str| {
            let waiting = queue.behind_last_read().expect("a read waits");
            waiting.push(text.as_bytes().to_vec());
        };
        reply(&mut queue, "x");
        assert!(matches!(queue.start(), Some(ClipboardRequest::Copy(_))));
        assert!(matches!(queue.start(), Some(ClipboardRequest::Read(_))));
        assert_eq!(queue.finish_read(), Vec::<Vec<u8>>::new());
        // Also while the answer is being made.
        assert!(matches!(queue.start(), Some(ClipboardRequest::Read(_))));
        reply(&mut queue, "y");
        assert_eq!(queue.finish_read(), [b"x".to_vec(), b"y".to_vec()]);
        assert!(queue.behind_last_read().is_none());
        assert_eq!(carry_out(&mut queue), ["copy b"]);
    }

    #[test]
    fn the_same_refusal_is_told_once_in_a_while() {
        use ClipboardNotice::*;
        let mut limit = RefusalLimit::default();
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        assert!(limit.tells(&ReadRefused, at(0)));
        assert!(!limit.tells(&ReadRefused, at(1)));
        // Each kind on its own, whatever its size.
        assert!(limit.tells(&WriteRefused { bytes: 1 }, at(2)));
        assert!(!limit.tells(&WriteRefused { bytes: 2 }, at(3)));
        assert!(limit.tells(&WriteTooLarge { bytes: 1 }, at(4)));
        // The time counts from when it was last told, not last asked.
        assert!(!limit.tells(&ReadRefused, at(9_999)));
        assert!(limit.tells(&ReadRefused, at(10_000)));
        assert!(!limit.tells(&ReadRefused, at(19_999)));
        assert!(limit.tells(&ReadRefused, at(20_000)));
        // What a program did with the clipboard is always told.
        for notice in [
            Written { chars: 1, bytes: 1 },
            Read { bytes: 1 },
            ReadTooLarge { bytes: 1 },
        ] {
            assert!(limit.tells(&notice, at(30_000)));
            assert!(limit.tells(&notice, at(30_001)), "{notice:?}");
        }
    }
}
