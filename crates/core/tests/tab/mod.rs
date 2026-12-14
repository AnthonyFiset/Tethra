//! What both suites for the persistent terminal have in common: the one
//! against Linux in Docker (`terminal_qa.rs`) and the one against this Mac
//! (`rig_qa.rs`). A tab of the app's own SSH client with its keyboard and its
//! output, and the programs that both run in it.

use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;

use ssh_client_core::model::{Host, PtySize};
use ssh_client_core::ssh::{
    AuthProvider, HostStore, InMemoryHostStore, PtyEnd, PtyHandle, PtyOpenResult, SessionManager,
};
use ssh_client_core::terminal::{BlockEvent, Osc133Parser};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, timeout, timeout_at};
use uuid::Uuid;

/// The size of every tab.
pub const COLS: u32 = 120;
pub const ROWS: u32 = 30;

pub const ALT_SCREEN_ENTER: &str = "\u{1b}[?1049h";

/// Defines two programs and says `defined-42`. Both stand for the real thing,
/// which need not be installed: `top` has the name of a full-screen program
/// and prints five lines, `pager` uses the alternate screen and leaves it.
pub const TOP_AND_PAGER: &str = "top() { printf 'TOP-LINE-%s\\n' 1 2 3 4 5; }; \
     pager() { printf '\\033[?1049h\\033[H\\033[2Jpage'; sleep 0.3; printf '\\033[?1049l'; }; \
     echo defined-$((40+2))";

/// A program that draws `frame-42` into the alternate screen and is killed
/// there. It is spelled so that the typed line does not contain the frame.
pub const KILLED_IN_ALT_SCREEN: &str =
    "sh -c 'printf \"\\033[?1049h\\033[H\\033[2Jframe-$((6*7))\"; sleep 0.3; kill -9 $$'";

/// The app's SSH client, with one host in its list.
pub async fn client_for(host: Host, auth: impl AuthProvider + 'static) -> (Uuid, SessionManager) {
    let hosts = Arc::new(InMemoryHostStore::new());
    let host_id = hosts.insert(host).await;
    let manager = SessionManager::with_defaults(hosts as Arc<dyn HostStore>, Arc::new(auth));
    (host_id, manager)
}

/// The rows of a pane as `capture-pane -p` prints them.
pub fn rows_of(pane: &str) -> Vec<String> {
    pane.lines().map(|row| row.trim_end().to_owned()).collect()
}

/// One terminal tab: what the host prints into it, the marks that the app's
/// parser reads in that, and the keyboard.
pub struct Tab {
    pub handle: PtyHandle,
    pub output: mpsc::Receiver<bytes::Bytes>,
    pub end: oneshot::Receiver<PtyEnd>,
    pub raw: Vec<u8>,
    parser: Osc133Parser,
    pub marks: Vec<BlockEvent>,
}

impl Tab {
    pub fn size() -> PtySize {
        PtySize::new(COLS, ROWS)
    }

    pub fn new(opened: PtyOpenResult) -> Self {
        Self {
            handle: opened.handle,
            output: opened.output,
            end: opened.end,
            raw: Vec::new(),
            parser: Osc133Parser::new(),
            marks: Vec::new(),
        }
    }

    pub fn take(&mut self, chunk: &[u8]) {
        self.raw.extend_from_slice(chunk);
        self.marks.extend(self.parser.push(chunk));
    }

    /// All that came so far, with its escape sequences.
    pub fn text(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.raw)
    }

    /// The characters printed since the output had this many bytes.
    pub fn printed_since(&self, start: usize) -> String {
        characters(&self.raw[start..])
    }

    /// The letters of the marks so far: `A` a prompt, `B` its end, `C` a
    /// command starts, `D` it ends.
    pub fn letters(&self) -> String {
        let letter = |mark: &BlockEvent| match mark {
            BlockEvent::PromptStart => 'A',
            BlockEvent::CommandStart => 'B',
            BlockEvent::OutputStart => 'C',
            BlockEvent::CommandEnd { .. } => 'D',
        };
        self.marks.iter().map(letter).collect()
    }

    /// Reads on until this holds. When it does not in time, or the tab ends
    /// before, fails with all that was printed.
    pub async fn until_in(&mut self, limit: Duration, what: &str, holds: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + limit;
        while !holds(self) {
            let why = match timeout_at(deadline, self.output.recv()).await {
                Ok(Some(chunk)) => {
                    self.take(&chunk);
                    continue;
                }
                Ok(None) => "the tab ended",
                Err(_) => "it took too long",
            };
            panic!(
                "waiting for {what}: {why}. Marks: {}. Printed:\n{}",
                self.letters(),
                self.printed_since(0)
            );
        }
    }

    pub async fn press(&mut self, keys: &str) {
        timeout(Duration::from_secs(20), self.handle.write(keys.as_bytes()))
            .await
            .expect("write to the tab: no answer in 20 s")
            .expect("write to the tab");
    }

    /// Types twenty letters at a prompt that has come to rest. How long each
    /// took from the key to the screen: the median, and the longest.
    pub async fn echo_times(&mut self) -> (Duration, Duration) {
        let start = self.raw.len();
        let typed = "abcdefghijklmnopqrst";
        let mut waits = Vec::new();
        for end in 1..=typed.len() {
            let pressed = Instant::now();
            self.press(&typed[end - 1..end]).await;
            self.until_in(Duration::from_secs(20), "the echo of a key", |tab| {
                tab.printed_since(start).contains(&typed[..end])
            })
            .await;
            waits.push(pressed.elapsed());
        }
        waits.sort();
        let (median, worst) = (waits[waits.len() / 2], waits[waits.len() - 1]);
        println!("a key to its echo: median {median:?}, worst {worst:?}");
        (median, worst)
    }

    /// The app closes the tab, and is told that this is why it ended.
    pub async fn close(self) {
        let closed = async {
            self.handle.close().await.expect("close the tab");
            self.end.await
        };
        let end = timeout(Duration::from_secs(20), closed).await;
        let end = end.expect("close the tab: no answer in 20 s");
        assert_eq!(end, Ok(PtyEnd::Closed));
    }
}

/// The characters in a piece of terminal output, without its escape
/// sequences. tmux passes the shell's marks on as they come and draws the pane
/// a moment later, so a mark can stand in the middle of a word.
fn characters(raw: &[u8]) -> String {
    let mut out = Vec::new();
    let mut bytes = raw.iter().copied();
    while let Some(byte) = bytes.next() {
        if byte != 0x1b {
            out.push(byte);
            continue;
        }
        match bytes.next() {
            // CSI: up to a byte from @ to ~.
            Some(b'[') => while bytes.next().is_some_and(|b| !(0x40..=0x7e).contains(&b)) {},
            // OSC and DCS: up to BEL or ESC \. No string here holds another
            // ESC, so the one of that pair ends it, and its \ goes with it.
            Some(b']' | b'P') => {
                if bytes.find(|&b| b == 0x07 || b == 0x1b) == Some(0x1b) {
                    bytes.next();
                }
            }
            // ESC ( and one byte more. All others are complete.
            Some(b'(') => {
                bytes.next();
            }
            _ => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
