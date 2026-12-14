//! What the app sends to a session's PTY: input, and the terminal's size.
//!
//! Every open session is in one of two tables, and whoever opens, closes or
//! types into one needs its table. A program that does not read what is typed
//! makes the PTY wait for as long as it likes. So nothing here waits for a
//! PTY with a table locked: it would stop the input of every other session,
//! and the vault, which closes its sessions before it locks.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, PoisonError, Weak};
use std::time::Duration;

use ssh_client_core::model::PtySize;
use ssh_client_core::ssh::PtyHandle;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::session_cmds::reply::describes_the_terminal;
use crate::{LocalSessions, Sessions, redacted_error, shell_line};

const NO_SESSION: &str = "terminal session not found";

/// How long an SSH session that has no room for more is left alone before it
/// is asked again.
const PAUSE: Duration = Duration::from_millis(5);

/// Writes `data` to the session's PTY and returns once the PTY has taken it.
pub(crate) async fn write(
    remote: &Sessions,
    local: &LocalSessions,
    session: Uuid,
    data: Vec<u8>,
) -> Result<(), String> {
    shell_line::typed(session, &data);
    if let Some(written) = ask(remote, session, Request::Write(&data)).await {
        return written.map_err(redacted_error);
    }

    let mut sessions = local.lock().await;
    let pty = sessions.get_mut(&session).ok_or(NO_SESSION)?;
    let Some(input) = pty.input() else {
        return pty.write(&data).map_err(|error| error.to_string());
    };
    drop(sessions);
    let answers = describes_the_terminal(&data);
    let write = move || match answers {
        true => input.answer(data),
        false => input.write(data),
    };
    tokio::task::spawn_blocking(write)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

/// Tells the session's PTY its new size. A local PTY that is still taking
/// input may get it later, and nobody waits for that.
pub(crate) async fn resize(
    remote: &Sessions,
    local: &LocalSessions,
    session: Uuid,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let size = Request::Resize(PtySize::new(cols, rows));
    if let Some(resized) = ask(remote, session, size).await {
        return resized.map_err(redacted_error);
    }

    let size = platform::PtySize::new(cols, rows);
    let mut sessions = local.lock().await;
    let pty = sessions.get_mut(&session).ok_or(NO_SESSION)?;
    match pty.input() {
        Some(input) => input.resize(size),
        None => pty.resize(size),
    }
    .map_err(|error| error.to_string())
}

/// What an SSH session is asked for.
#[derive(Clone, Copy)]
enum Request<'a> {
    Write(&'a [u8]),
    Resize(PtySize),
}

/// An SSH session, as far as it is needed here.
trait Remote: Send {
    /// Puts the request into the queue of the session's task. It waits when
    /// the queue is full, and nothing of the request is in it until then.
    fn ask(
        &mut self,
        request: Request<'_>,
    ) -> impl Future<Output = ssh_client_core::Result<()>> + Send;
}

impl Remote for PtyHandle {
    async fn ask(&mut self, request: Request<'_>) -> ssh_client_core::Result<()> {
        match request {
            Request::Write(data) => self.write(data).await,
            Request::Resize(size) => self.resize(size).await,
        }
    }
}

/// Where requests for an SSH session wait for each other, as long as there are
/// any for it.
static LINES: std::sync::Mutex<BTreeMap<Uuid, Weak<Mutex<()>>>> =
    std::sync::Mutex::new(BTreeMap::new());

/// The line for a session. Whoever locks it is next, and the others follow in
/// the order they came.
fn line(session: Uuid) -> Arc<Mutex<()>> {
    let mut lines = LINES.lock().unwrap_or_else(PoisonError::into_inner);
    lines.retain(|_, line| line.strong_count() > 0);
    if let Some(line) = lines.get(&session).and_then(Weak::upgrade) {
        return line;
    }
    let line = Arc::default();
    lines.insert(session, Arc::downgrade(&line));
    line
}

/// Asks an SSH session as soon as it has room for the request and for those
/// that came before it, and leaves the table alone in between. `None`: the
/// session is not in the table, or not any more.
async fn ask<S: Remote>(
    table: &Mutex<HashMap<Uuid, S>>,
    session: Uuid,
    request: Request<'_>,
) -> Option<ssh_client_core::Result<()>> {
    let line = line(session);
    let _next = line.lock().await;
    loop {
        {
            let mut table = table.lock().await;
            let session = table.get_mut(&session)?;
            // A request that would have to wait is dropped, and made again
            // later.
            tokio::select! {
                biased;
                answer = session.ask(request) => return Some(answer),
                () = std::future::ready(()) => {}
            }
        }
        tokio::time::sleep(PAUSE).await;
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc;
    use tokio::time::timeout;

    use super::*;

    /// How long a test waits for what must happen.
    const PATIENCE: Duration = Duration::from_secs(20);

    #[tokio::test]
    async fn a_session_that_is_not_there_is_an_error() {
        let (remote, local) = (Sessions::default(), LocalSessions::default());
        let session = Uuid::now_v7();
        let written = write(&remote, &local, session, b"x".to_vec()).await;
        assert_eq!(written, Err(NO_SESSION.into()));
        let resized = resize(&remote, &local, session, 80, 24).await;
        assert_eq!(resized, Err(NO_SESSION.into()));
    }

    /// An SSH session whose task does not get to its queue.
    struct Busy(mpsc::Sender<String>);

    impl Remote for Busy {
        async fn ask(&mut self, request: Request<'_>) -> ssh_client_core::Result<()> {
            let request = match request {
                Request::Write(data) => String::from_utf8_lossy(data).into_owned(),
                Request::Resize(size) => format!("{}x{}", size.cols, size.rows),
            };
            let sent = self.0.send(request).await;
            sent.map_err(|_| ssh_client_core::Error::ChannelClosed)
        }
    }

    #[tokio::test]
    async fn a_remote_session_without_room_holds_up_nobody_else() {
        let (busy, mut asked) = mpsc::channel(1);
        let (other, mut other_asked) = mpsc::channel(1);
        let (first, second) = (Uuid::now_v7(), Uuid::now_v7());
        let table = Mutex::new(HashMap::from([(first, Busy(busy)), (second, Busy(other))]));
        let written = ask(&table, first, Request::Write(b"one")).await;
        assert!(matches!(written, Some(Ok(()))));

        let mut waiting = Box::pin(ask(&table, first, Request::Write(b"two")));
        let moment = Duration::from_millis(200);
        assert!(timeout(moment, &mut waiting).await.is_err(), "it has room");
        let size = Request::Resize(PtySize::new(101, 43));
        let resized = timeout(PATIENCE, ask(&table, second, size)).await;
        assert!(matches!(resized, Ok(Some(Ok(())))), "the table is locked");
        assert_eq!(other_asked.recv().await.as_deref(), Some("101x43"));

        // It has room again. What waited arrives once and in its place.
        assert_eq!(asked.recv().await.as_deref(), Some("one"));
        let written = timeout(PATIENCE, waiting).await;
        assert!(matches!(written, Ok(Some(Ok(())))));
        assert_eq!(asked.recv().await.as_deref(), Some("two"));
        assert!(asked.try_recv().is_err(), "it was asked twice");
    }

    /// A window that is dragged sends one size after the other, and the last
    /// to arrive is the one the program gets to see.
    #[tokio::test]
    async fn requests_that_wait_for_room_arrive_in_the_order_they_came() {
        let (sender, mut asked) = mpsc::channel(1);
        let session = Uuid::now_v7();
        let table = Mutex::new(HashMap::from([(session, Busy(sender))]));
        let _ = ask(&table, session, Request::Write(b"key")).await;

        let size = |cols| ask(&table, session, Request::Resize(PtySize::new(cols, 24)));
        let moment = Duration::from_millis(50);
        let mut first = Box::pin(size(100));
        let mut given_up = Box::pin(size(110));
        let mut last = Box::pin(size(120));
        for waiting in [&mut first, &mut given_up, &mut last] {
            assert!(timeout(moment, waiting).await.is_err(), "it has room");
        }
        assert_eq!(asked.recv().await.as_deref(), Some("key"));
        // There is room now, and whoever came first has not seen it yet.
        assert!(timeout(moment, &mut last).await.is_err(), "it went first");
        drop(given_up);

        let told = timeout(PATIENCE, first).await;
        assert!(matches!(told, Ok(Some(Ok(())))));
        assert_eq!(asked.recv().await.as_deref(), Some("100x24"));
        let told = timeout(PATIENCE, last).await;
        assert!(matches!(told, Ok(Some(Ok(())))));
        assert_eq!(asked.recv().await.as_deref(), Some("120x24"));

        // Nobody stands in the line any more. The next request clears it away.
        drop(line(Uuid::now_v7()));
        assert!(!LINES.lock().unwrap().contains_key(&session));
    }

    #[tokio::test]
    async fn closing_a_remote_session_ends_the_wait_for_its_room() {
        let (sender, asked) = mpsc::channel(1);
        let session = Uuid::now_v7();
        let table = Mutex::new(HashMap::from([(session, Busy(sender))]));
        let _ = ask(&table, session, Request::Write(b"one")).await;

        let write = |data| ask(&table, session, Request::Write(data));
        let mut waiting = Box::pin(async { tokio::join!(write(b"two"), write(b"too")) });
        assert!(
            timeout(Duration::from_millis(50), &mut waiting)
                .await
                .is_err()
        );
        let locked = timeout(PATIENCE, table.lock()).await;
        locked.expect("the table is locked").remove(&session);
        let gone = timeout(PATIENCE, waiting)
            .await
            .expect("it goes on waiting");
        assert!(matches!(gone, (None, None)));
        drop(asked);

        // A task that has ended takes nothing more, and that is an error.
        let (sender, _) = mpsc::channel(1);
        table.lock().await.insert(session, Busy(sender));
        let failed = ask(&table, session, Request::Write(b"three")).await;
        assert!(matches!(
            failed,
            Some(Err(ssh_client_core::Error::ChannelClosed))
        ));
    }

    /// With real programs in real PTYs.
    #[cfg(unix)]
    mod local_terminal {
        use std::path::PathBuf;
        use std::sync::Arc;

        use bytes::Bytes;
        use platform::LocalPty;

        use super::*;

        /// More than the terminal keeps for a program that does not read.
        const PASTE: usize = 256 * 1024;

        struct Terminal {
            session: Uuid,
            output: mpsc::Receiver<Bytes>,
            seen: String,
        }

        impl Terminal {
            /// Opens a terminal in which `/bin/sh` runs `script`.
            async fn open(sessions: &LocalSessions, script: &str) -> Self {
                let shell = platform::ShellSpec {
                    program: "/bin/sh".into(),
                    args: vec!["-c".into(), script.into()],
                    cwd: None,
                    env: Vec::new(),
                };
                let (handle, output) = platform_desktop::DesktopLocalPty
                    .spawn(shell, platform::PtySize::new(80, 24))
                    .expect("a PTY");
                let session = Uuid::now_v7();
                sessions.lock().await.insert(session, handle);
                Self {
                    session,
                    output,
                    seen: String::new(),
                }
            }

            /// Waits until the program has printed `text`.
            async fn prints(&mut self, text: &str) {
                while !self.seen.contains(text) {
                    let output = timeout(PATIENCE, self.output.recv()).await;
                    let output = output.ok().flatten();
                    let output = output.unwrap_or_else(|| panic!("no {text:?} in {:?}", self.seen));
                    self.seen.push_str(&String::from_utf8_lossy(&output));
                }
            }
        }

        /// A file a program waits for. It is there at the latest when the
        /// test is over, however that ends, so no program is left waiting.
        struct Signal(PathBuf);

        impl Signal {
            fn new() -> Self {
                Self(std::env::temp_dir().join(format!("tethra-{}", Uuid::now_v7())))
            }

            fn give(&self) {
                std::fs::write(&self.0, "").unwrap();
            }

            /// Shell code that waits for it.
            fn wait(&self) -> String {
                format!("while [ ! -e '{}' ]; do sleep 0.05; done", self.0.display())
            }
        }

        impl Drop for Signal {
            fn drop(&mut self) {
                self.give();
                // Long enough for the program to look again.
                std::thread::sleep(Duration::from_millis(300));
                let _ = std::fs::remove_file(&self.0);
            }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_program_that_does_not_read_holds_up_nobody_else() {
            let (remote, local) = (Sessions::default(), LocalSessions::default());
            let signal = Signal::new();
            let mut busy = Terminal::open(
                &local,
                &format!(
                    "stty raw -echo; echo ready; {}; head -c {PASTE} | wc -c; \
                     until [ \"$(stty size)\" = '43 101' ]; do sleep 0.05; done; echo end",
                    signal.wait()
                ),
            )
            .await;
            let mut other = Terminal::open(&local, "stty raw -echo; echo ready; cat").await;
            busy.prints("ready").await;
            other.prints("ready").await;

            let pasted = {
                let (remote, local) = (Arc::clone(&remote), Arc::clone(&local));
                let session = busy.session;
                tokio::spawn(async move {
                    let paste = b"a line of a paste\r".repeat(PASTE / 18 + 1);
                    write(&remote, &local, session, paste[..PASTE].to_vec()).await
                })
            };
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert!(!pasted.is_finished(), "the terminal keeps all of the paste");

            // On a task of its own, because what must not wait may block.
            let meanwhile = {
                let (remote, local) = (Arc::clone(&remote), Arc::clone(&local));
                let (busy, other) = (busy.session, other.session);
                tokio::spawn(async move {
                    write(&remote, &local, other, b"typed".to_vec()).await?;
                    resize(&remote, &local, busy, 101, 43).await?;
                    Ok::<_, String>(local.lock().await.len())
                })
            };
            let meanwhile = timeout(PATIENCE / 2, meanwhile).await;
            assert!(!pasted.is_finished(), "the program reads already");
            signal.give();
            let meanwhile = meanwhile.expect("something waits for the program");
            assert_eq!(meanwhile.unwrap(), Ok(2));
            other.prints("typed").await;

            // The program reads now. It gets everything, and the new size.
            let pasted = timeout(PATIENCE, pasted).await.expect("it is written");
            assert_eq!(pasted.unwrap(), Ok(()));
            busy.prints("end").await;
            let words: Vec<&str> = busy.seen.split_whitespace().collect();
            assert_eq!(words, ["ready", &PASTE.to_string(), "end"]);
        }
    }
}
