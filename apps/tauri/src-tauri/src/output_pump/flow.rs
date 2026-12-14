//! Flow control: how far the pump may get ahead of the UI.
//!
//! The UI says how much of a session's output it has dealt with
//! ([`terminal_ack`](super::terminal_ack)). With too much still on its way
//! the pump takes nothing more from the session. The channel the output comes
//! through is bounded, so whatever reads the PTY or the SSH channel waits as
//! well, and with it the program that prints: it is slowed down, as by any
//! terminal, and nothing it prints is lost.
//!
//! A program must not be stopped by an acknowledgement that never comes. So
//! output is held only for a window that has acknowledged before, and only
//! while the session is open, that window is there and it is heard of now and
//! then.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::Instant;
use uuid::Uuid;

/// With more than this unacknowledged the pump takes no more output.
const HOLD_ABOVE: u64 = 4 * 1024 * 1024;

/// Below this it goes on. What is left keeps the terminal busy until there is
/// more.
const RESUME_BELOW: u64 = 1024 * 1024;

/// How often a pump that waits looks whether the session and the window it
/// waits for are still there.
const LOOK_INTERVAL: Duration = Duration::from_millis(50);

/// How long it waits for a window that says nothing. The system can suspend
/// the page of a window that is out of sight, and what runs in the terminal
/// must go on. An SSH connection must not stand still for long either: it
/// sends no keepalives while nobody takes what it has received.
const SILENCE_LIMIT: Duration = Duration::from_secs(5);

/// How long it waits while nobody can say whether the session is open, because
/// the tables of the sessions are in use. Whoever closes an SSH session may
/// keep its table until the session has ended, and what keeps the session from
/// ending may be that its output is held here.
const IN_USE_LIMIT: Duration = Duration::from_millis(200);

/// How much goes on then, each time. After a few reads a session has heard
/// that it is to end, and a table can stay in use for much longer than that.
const IN_USE_ROOM: u64 = 256 * 1024;

/// The sessions whose output is being forwarded.
static SESSIONS: Mutex<BTreeMap<Uuid, Arc<Flow>>> = Mutex::new(BTreeMap::new());

fn sessions() -> MutexGuard<'static, BTreeMap<Uuid, Arc<Flow>>> {
    SESSIONS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lets acknowledgements for a session reach its flow for as long as it lives,
/// or until another flow takes its place.
pub(super) struct Registration {
    session: Uuid,
    flow: Arc<Flow>,
}

impl Registration {
    pub(super) fn new(session: Uuid, flow: Arc<Flow>) -> Self {
        sessions().insert(session, Arc::clone(&flow));
        Self { session, flow }
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut sessions = sessions();
        let known = sessions.get(&self.session);
        if known.is_some_and(|flow| Arc::ptr_eq(flow, &self.flow)) {
            sessions.remove(&self.session);
        }
    }
}

/// `window` has dealt with `bytes` more of the session's output. A session
/// that is not there, or not any more, needs no acknowledgement.
pub(super) fn acknowledge(session: Uuid, window: &str, bytes: u64) {
    let flow = sessions().get(&session).cloned();
    if let Some(flow) = flow {
        flow.acknowledge(window, bytes);
    }
}

/// One session's output on its way through the UI.
#[derive(Default)]
pub(super) struct Flow {
    state: Mutex<State>,
    /// A window has acknowledged something.
    acknowledged: Notify,
}

#[derive(Default)]
struct State {
    /// How many bytes were sent that no window has acknowledged.
    waiting: u64,
    /// The window that acknowledges. Nothing is held before there is one.
    window: Option<String>,
}

impl Flow {
    /// `bytes` of output are about to be sent. It is said before, because the
    /// acknowledgement may be quicker than whoever says it after.
    pub(super) fn sending(&self, bytes: usize) {
        let mut state = self.state();
        state.waiting = state.waiting.saturating_add(bytes as u64);
    }

    fn acknowledge(&self, window: &str, bytes: u64) {
        let mut state = self.state();
        if state.window.as_deref() != Some(window) {
            // Another window shows the session now. What the one before it
            // had not dealt with, nobody will acknowledge.
            if state.window.replace(window.into()).is_some() {
                state.waiting = 0;
            }
        }
        state.waiting = state.waiting.saturating_sub(bytes);
        drop(state);
        self.acknowledged.notify_one();
    }

    /// Whether no more output may be taken for now.
    pub(super) fn is_full(&self) -> bool {
        let state = self.state();
        state.window.is_some() && state.waiting > HOLD_ABOVE
    }

    /// Waits until the window has caught up, or until there is no window to
    /// wait for. `is_shown_in`: whether the session is still open and that
    /// window still there, if that can be said.
    pub(super) async fn room(&self, is_shown_in: impl Fn(&str) -> Option<bool>) {
        let mut heard = Instant::now();
        let mut seen = heard;
        while let Some(window) = self.behind() {
            let shown = is_shown_in(&window);
            if shown == Some(true) {
                seen = Instant::now();
            }
            if shown == Some(false) {
                // Nothing is held any more until a window acknowledges again.
                *self.state() = State::default();
            } else if heard.elapsed() >= SILENCE_LIMIT {
                self.state().waiting = 0;
            } else if seen.elapsed() >= IN_USE_LIMIT {
                let mut state = self.state();
                state.waiting = state.waiting.min(HOLD_ABOVE - IN_USE_ROOM);
                return;
            } else {
                let acknowledged = self.acknowledged.notified();
                if tokio::time::timeout(LOOK_INTERVAL, acknowledged)
                    .await
                    .is_ok()
                {
                    heard = Instant::now();
                }
            }
        }
    }

    /// The window that has not caught up yet.
    fn behind(&self) -> Option<String> {
        let state = self.state();
        let window = state.window.as_ref()?;
        (state.waiting >= RESUME_BELOW).then(|| window.clone())
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use base64::Engine;
    use bytes::Bytes;
    use platform::LocalPtySession;
    use ssh_client_core::terminal::ShellMark;
    use tokio::sync::mpsc;

    use super::super::{MAX_CHUNK, Sink, forward, is_open};
    use super::*;
    use crate::terminal_event::TerminalEvent;
    use crate::{LocalSessions, Sessions};

    const WINDOW: &str = "main";
    const OTHER_WINDOW: &str = "detached-1";

    /// How long a test waits for what must happen.
    const PATIENCE: Duration = Duration::from_secs(20);

    /// How long nothing may happen before a test believes that nothing will.
    const QUIET: Duration = Duration::from_millis(250);

    /// The most that can be on its way. The pump looks before each read, and
    /// one read sends no more than itself and what was waiting for the tick.
    const MOST: usize = HOLD_ABOVE as usize + 2 * MAX_CHUNK;

    /// More than the pump and the channel behind it hold together.
    const FLOOD: usize = 32 * 1024 * 1024;

    /// The size of a read, and how many of them the channel to the pump holds,
    /// in the tests that print without a PTY.
    const READ: usize = 48 * 1024;
    const CHANNEL: usize = 8;

    /// The app as the pump sees it. The test plays its windows.
    struct App {
        session: Uuid,
        remote: Sessions,
        local: LocalSessions,
        windows: Arc<Mutex<Vec<&'static str>>>,
        events: mpsc::UnboundedSender<(Instant, TerminalEvent)>,
    }

    impl Sink for App {
        fn is_native(&self) -> bool {
            false
        }

        fn feed_native(&mut self, _data: &[u8]) {
            unreachable!("the UI draws this session")
        }

        fn native_mark(&mut self, _mark: &ShellMark) {
            unreachable!("the UI draws this session")
        }

        fn emit(&mut self, event: TerminalEvent) {
            let _ = self.events.send((Instant::now(), event));
        }

        fn is_shown_in(&self, window: &str) -> Option<bool> {
            if !self.windows.lock().unwrap().contains(&window) {
                return Some(false);
            }
            is_open(self.session, &self.remote, &self.local)
        }
    }

    /// The handle of a session whose output comes from the test.
    struct NoPty;

    impl LocalPtySession for NoPty {
        fn write(&mut self, _data: &[u8]) -> platform::Result<()> {
            Ok(())
        }

        fn resize(&mut self, _size: platform::PtySize) -> platform::Result<()> {
            Ok(())
        }

        fn close(self: Box<Self>) -> platform::Result<()> {
            Ok(())
        }
    }

    /// An open session whose output goes through the pump, and the window that
    /// shows it.
    struct Bench {
        session: Uuid,
        remote: Sessions,
        local: LocalSessions,
        windows: Arc<Mutex<Vec<&'static str>>>,
        /// Each event with the time at which it was sent. The test may get to
        /// it later, because the pump runs on the same thread.
        events: mpsc::UnboundedReceiver<(Instant, TerminalEvent)>,
        /// When the last event the test took was sent.
        last: Instant,
        /// The data events the window was sent so far. They are decoded at the
        /// end: while the test works, the pump waits for it and its clock runs.
        data: Vec<String>,
        /// How many bytes of output that is.
        sent: usize,
        /// Every other event, with how much output was sent before it.
        others: Vec<(usize, TerminalEvent)>,
    }

    impl Bench {
        fn new(handle: Box<dyn LocalPtySession>, output: mpsc::Receiver<Bytes>) -> Self {
            let session = Uuid::now_v7();
            let (remote, local) = (Sessions::default(), LocalSessions::default());
            local.try_lock().unwrap().insert(session, handle);
            let windows = Arc::new(Mutex::new(vec![WINDOW, OTHER_WINDOW]));
            let (sender, events) = mpsc::unbounded_channel();
            let app = App {
                session,
                remote: Arc::clone(&remote),
                local: Arc::clone(&local),
                windows: Arc::clone(&windows),
                events: sender,
            };
            tokio::spawn(forward(session, output, None, None, app, None));
            Self {
                session,
                remote,
                local,
                windows,
                events,
                last: Instant::now(),
                data: Vec::new(),
                sent: 0,
                others: Vec::new(),
            }
        }

        /// A session that prints the [`flood`] as fast as the pump takes it and
        /// then nothing more, and how many reads have found room so far.
        fn flooding() -> (Self, Arc<AtomicUsize>) {
            Self::printing(Bytes::from_static(flood()), READ)
        }

        /// The same with any output, in reads of `size` bytes.
        fn printing(mut output: Bytes, size: usize) -> (Self, Arc<AtomicUsize>) {
            let (reader, receiver) = mpsc::channel(CHANNEL);
            let reads = Arc::<AtomicUsize>::default();
            let counter = Arc::clone(&reads);
            tokio::spawn(async move {
                while !output.is_empty() {
                    let read = output.split_to(size.min(output.len()));
                    if reader.send(read).await.is_err() {
                        break;
                    }
                    counter.fetch_add(1, Ordering::SeqCst);
                }
                std::future::pending::<()>().await;
            });
            (Self::new(Box::new(NoPty), receiver), reads)
        }

        /// A session that runs `script` in a real PTY.
        #[cfg(unix)]
        fn running(script: &str) -> Self {
            use platform::LocalPty;

            let shell = platform::ShellSpec {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                cwd: None,
                env: Vec::new(),
            };
            let (handle, output) = platform_desktop::DesktopLocalPty
                .spawn(shell, platform::PtySize::new(80, 24))
                .expect("a PTY");
            Self::new(handle, output)
        }

        fn acknowledge(&self, bytes: usize) {
            acknowledge(self.session, WINDOW, bytes as u64);
        }

        /// Takes the next event. `false`: none came within `limit`.
        async fn next(&mut self, limit: Duration) -> bool {
            let Ok(event) = tokio::time::timeout(limit, self.events.recv()).await else {
                return false;
            };
            let (at, event) = event.expect("the session goes on");
            self.last = at;
            match event {
                TerminalEvent::Data { data, .. } => {
                    let padding = data.bytes().rev().take_while(|byte| *byte == b'=');
                    self.sent += data.len() / 4 * 3 - padding.count();
                    self.data.push(data);
                }
                event => self.others.push((self.sent, event)),
            }
            assert!(self.sent <= 2 * FLOOD, "the pump does not stop");
            true
        }

        /// The output the window was sent so far.
        fn output(&self) -> Vec<u8> {
            let mut output = Vec::with_capacity(self.sent);
            for data in &self.data {
                let data = base64::engine::general_purpose::STANDARD.decode(data);
                output.extend_from_slice(&data.unwrap());
            }
            assert_eq!(output.len(), self.sent);
            output
        }

        /// Waits until the window has been sent more than `bytes` in all.
        async fn receive_more_than(&mut self, bytes: usize) {
            while self.sent <= bytes {
                assert!(self.next(PATIENCE).await, "only {}", self.sent);
            }
        }

        /// Output that was held goes on, at least as far as a window may be
        /// behind, and it starts sooner than for a window that says nothing.
        async fn goes_on_soon(&mut self) {
            let (held, since) = (self.sent, Instant::now());
            assert!(self.next(PATIENCE).await, "the session stands still");
            let took = self.last - since;
            assert!(took < SILENCE_LIMIT / 2, "it took {took:?}");
            self.receive_more_than(held + HOLD_ABOVE as usize).await;
        }

        /// Takes everything that still comes, and says how much it is in all.
        async fn settle(&mut self) -> usize {
            while self.next(QUIET).await {}
            self.sent
        }

        /// Closes the session as the app does: out of its table first.
        async fn close(&mut self) {
            let handle = self.local.lock().await.remove(&self.session);
            let handle = handle.expect("the session is open");
            let closed = tokio::task::spawn_blocking(move || handle.close());
            let closed = tokio::time::timeout(PATIENCE, closed).await;
            closed.expect("the session closes").unwrap().unwrap();
        }

        /// Says that it acknowledges, and gets output until the pump holds it.
        async fn fill_up(&mut self) -> usize {
            self.acknowledge(0);
            self.receive_more_than(HOLD_ABOVE as usize).await;
            let held = self.settle().await;
            assert!(held <= MOST, "{held} bytes are on their way");
            held
        }
    }

    /// Output in which every place looks different, [`FLOOD`] bytes of it.
    fn flood() -> &'static [u8] {
        static OUTPUT: OnceLock<Vec<u8>> = OnceLock::new();
        OUTPUT.get_or_init(|| {
            let lines = (0..FLOOD / 16).map(|line| format!("{line:015}\n"));
            lines.collect::<String>().into_bytes()
        })
    }

    #[tokio::test]
    async fn output_is_held_above_four_mebibytes_and_goes_on_below_one() {
        let (mut bench, reads) = Bench::flooding();
        let held = bench.fill_up().await;
        // The window has all that the pump took, the channel is full, and the
        // reader behind it waits.
        let read = held / READ + CHANNEL;
        assert_eq!(held % READ, 0);
        assert_eq!(reads.load(Ordering::SeqCst), read);

        // One mebibyte left is not below one.
        bench.acknowledge(held - RESUME_BELOW as usize);
        assert_eq!(bench.settle().await, held);
        assert_eq!(reads.load(Ordering::SeqCst), read);

        bench.acknowledge(1);
        let acknowledged = held - RESUME_BELOW as usize + 1;
        bench
            .receive_more_than(acknowledged + HOLD_ABOVE as usize)
            .await;
        let held = bench.settle().await;
        assert!(held - acknowledged <= MOST, "{held}");
        assert!(bench.output() == flood()[..held], "the output changed");
    }

    #[tokio::test]
    async fn a_session_nobody_acknowledges_is_never_held() {
        let (mut bench, _) = Bench::flooding();
        bench.receive_more_than(FLOOD - 1).await;
        assert!(bench.output() == flood(), "the output changed");
    }

    #[tokio::test]
    async fn a_session_nobody_acknowledges_is_still_sent_in_large_chunks() {
        let small = 1024;
        let sent = 2 * HOLD_ABOVE as usize;
        let (mut bench, _) = Bench::printing(Bytes::from_static(&flood()[..sent]), small);
        bench.receive_more_than(sent - 1).await;
        let (events, reads) = (bench.data.len(), sent / small);
        assert!(
            events < reads / CHANNEL,
            "{events} events for {reads} reads"
        );
    }

    /// The rows of the terminal and the events beside them do not depend on
    /// how often the pump had to wait.
    #[tokio::test]
    async fn a_window_that_is_slow_gets_everything_in_its_place() {
        let mark = b"\x1b]133;D;0\x07";
        let mut output = Vec::new();
        let mut places = Vec::new();
        for part in flood().chunks(700_001) {
            output.extend_from_slice(part);
            output.extend_from_slice(mark);
            places.push(output.len());
        }
        let output = Bytes::from(output);
        let (mut bench, _) = Bench::printing(output.clone(), READ);
        bench.acknowledge(0);
        // It deals with 256 KiB at a time, and whenever nothing more comes.
        let mut acknowledged = 0;
        let mut holds = 0;
        while bench.sent < output.len() {
            let more = bench.next(Duration::from_millis(1)).await;
            let waiting = bench.sent - acknowledged;
            assert!(waiting <= MOST, "{waiting} bytes are on their way");
            if !more {
                holds += usize::from(waiting > HOLD_ABOVE as usize);
                let part = waiting.min(256 * 1024);
                bench.acknowledge(part);
                acknowledged += part;
            }
        }
        bench.settle().await;
        assert!(holds > 3, "the pump waited {holds} times");
        assert!(bench.output() == output, "the output changed");
        let told: Vec<usize> = bench.others.iter().map(|(at, _)| *at).collect();
        assert_eq!(told, places);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_waits_while_its_output_is_held() {
        // `stty`: a line end is one byte, as it is printed.
        let got_through = std::env::temp_dir().join(format!("tethra-{}", Uuid::now_v7()));
        let mut bench = Bench::running(&format!(
            "stty -opost; yes 0123456789abcde | head -c {FLOOD}; : > '{}'; sleep 60",
            got_through.display()
        ));
        let mut acknowledged = 0;
        bench.fill_up().await;
        assert!(!got_through.exists(), "the program did not wait");

        while bench.sent < FLOOD {
            let waiting = bench.sent - acknowledged;
            assert!(waiting <= MOST, "{waiting} bytes are on their way");
            bench.acknowledge(waiting);
            acknowledged += waiting;
            assert!(bench.next(PATIENCE).await, "only {}", bench.sent);
        }
        let expected = b"0123456789abcde\n".repeat(FLOOD / 16);
        assert!(bench.output() == expected, "the output changed");
        bench.settle().await;
        assert!(got_through.exists(), "the program is not through");
        std::fs::remove_file(got_through).unwrap();
        bench.close().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_a_held_session_does_not_wait_for_the_window() {
        let mut bench = Bench::running("exec yes");
        bench.fill_up().await;
        let started = Instant::now();
        bench.close().await;
        let took = started.elapsed();
        assert!(took < SILENCE_LIMIT / 2, "closing took {took:?}");

        // The window is told, after the rest of the output.
        while bench.next(PATIENCE).await {
            if let Some((_, TerminalEvent::Closed { .. })) = bench.others.last() {
                break;
            }
        }
        let (at, _) = bench.others.last().expect("the end of the session");
        assert_eq!(*at, bench.sent);
    }

    #[tokio::test]
    async fn a_session_that_was_closed_is_not_held() {
        let (mut bench, _) = Bench::flooding();
        bench.fill_up().await;
        bench.close().await;
        bench.goes_on_soon().await;
    }

    /// The app takes an SSH session out of its table and keeps the table until
    /// the session has ended. That one ends when its output has gone on.
    #[tokio::test]
    async fn a_session_whose_table_is_kept_while_it_closes_is_not_held() {
        let (mut bench, _) = Bench::flooding();
        bench.fill_up().await;
        let remote = Arc::clone(&bench.remote);
        let _closing = remote.lock().await;
        bench.close().await;
        bench.goes_on_soon().await;
    }

    /// The table stays in use for as long as that takes, or another session
    /// takes. Output must not pile up in the meantime.
    #[tokio::test]
    async fn only_a_little_goes_on_while_a_table_stays_in_use() {
        let (mut bench, _) = Bench::flooding();
        let held = bench.fill_up().await;
        let remote = Arc::clone(&bench.remote);
        let _in_use = remote.lock().await;
        bench.close().await;
        let since = Instant::now();
        while since.elapsed() < 5 * IN_USE_LIMIT {
            bench.next(QUIET).await;
        }
        let sent = bench.sent - held;
        assert!(sent > 0 && sent < HOLD_ABOVE as usize, "{sent} bytes");
    }

    #[tokio::test]
    async fn a_window_that_is_gone_holds_nothing() {
        let (mut bench, _) = Bench::flooding();
        bench.fill_up().await;
        bench
            .windows
            .lock()
            .unwrap()
            .retain(|window| *window != WINDOW);
        // Nobody acknowledges from here on.
        bench.goes_on_soon().await;
        bench.receive_more_than(FLOOD - 1).await;
    }

    /// It acknowledges nothing more, so what comes next is not held either.
    #[tokio::test]
    async fn nothing_is_held_until_another_window_acknowledges() {
        let flow = Flow::default();
        flow.acknowledge(WINDOW, 0);
        flow.sending(HOLD_ABOVE as usize + 1);
        assert!(flow.is_full());
        flow.room(|_| Some(false)).await;
        flow.sending(HOLD_ABOVE as usize + 1);
        assert!(!flow.is_full(), "the window is gone");
        flow.acknowledge(OTHER_WINDOW, 0);
        assert!(flow.is_full());
    }

    #[tokio::test]
    async fn another_window_takes_the_session_over() {
        let (mut bench, _) = Bench::flooding();
        let held = bench.fill_up().await;
        // The first window never finishes what it was sent.
        acknowledge(bench.session, OTHER_WINDOW, 0);
        bench.goes_on_soon().await;
        // What is sent to the second one is counted from here.
        let sent = bench.settle().await - held;
        assert!(sent <= MOST, "{sent} bytes are on their way");
    }

    #[tokio::test]
    async fn a_window_that_says_nothing_is_not_waited_for_for_ever() {
        let (mut bench, _) = Bench::flooding();
        let held = bench.fill_up().await;
        let since = Instant::now();
        assert!(bench.next(PATIENCE).await, "the session stands still");
        let waited = bench.last - since;
        assert!(waited > SILENCE_LIMIT / 2, "it was waited for {waited:?}");
        // It has been silent, and it is there: the next output is held too.
        let sent = bench.settle().await - held;
        assert!(sent > HOLD_ABOVE as usize && sent <= MOST, "{sent}");
    }

    /// The page of a window that is out of sight is slow, but it is heard of.
    #[tokio::test]
    async fn a_slow_window_is_waited_for_longer_than_a_silent_one() {
        let (mut bench, _) = Bench::flooding();
        let held = bench.fill_up().await;
        let since = Instant::now();
        while since.elapsed() < SILENCE_LIMIT + SILENCE_LIMIT / 4 {
            bench.acknowledge(1);
            assert_eq!(bench.settle().await, held, "the pump did not wait");
        }
    }

    #[tokio::test]
    async fn more_than_was_sent_stands_for_all_of_it() {
        let (mut bench, _) = Bench::flooding();
        let mut held = bench.fill_up().await;
        for _ in 0..3 {
            acknowledge(bench.session, WINDOW, u64::MAX);
            bench.receive_more_than(held + HOLD_ABOVE as usize).await;
            let sent = bench.settle().await - held;
            // No credit is left over from the excess.
            assert!(sent <= MOST, "{sent} bytes are on their way");
            held += sent;
        }
    }

    #[tokio::test]
    async fn a_session_that_is_not_there_needs_no_acknowledgement() {
        acknowledge(Uuid::now_v7(), WINDOW, 1);

        let (reader, receiver) = mpsc::channel(1);
        let mut bench = Bench::new(Box::new(NoPty), receiver);
        assert!(sessions().contains_key(&bench.session));
        drop(reader);
        assert!(bench.next(PATIENCE).await, "the session does not end");
        let since = Instant::now();
        while sessions().contains_key(&bench.session) {
            assert!(since.elapsed() < PATIENCE, "the session is still known");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        bench.acknowledge(1);
    }

    /// A terminal can get a new session under the id it had. The pump of the
    /// one before may still be at work then.
    #[test]
    fn the_end_of_an_earlier_session_does_not_touch_the_next_one() {
        let (session, flow) = (Uuid::now_v7(), Arc::<Flow>::default());
        let earlier = Registration::new(session, Arc::default());
        let registration = Registration::new(session, Arc::clone(&flow));
        drop(earlier);
        acknowledge(session, WINDOW, 0);
        flow.sending(HOLD_ABOVE as usize + 1);
        assert!(flow.is_full(), "the acknowledgement got lost");
        drop(registration);
        assert!(!sessions().contains_key(&session));
    }

    #[test]
    fn a_session_is_open_while_it_is_in_a_table() {
        let (remote, local) = (Sessions::default(), LocalSessions::default());
        let session = Uuid::now_v7();
        assert_eq!(is_open(session, &remote, &local), Some(false));
        local.try_lock().unwrap().insert(session, Box::new(NoPty));
        assert_eq!(is_open(session, &remote, &local), Some(true));
        // Somebody works with a table: that does not make the session closed.
        let in_use = remote.try_lock().unwrap();
        assert_eq!(is_open(session, &remote, &local), Some(true));
        local.try_lock().unwrap().remove(&session);
        assert_eq!(is_open(session, &remote, &local), None);
        drop(in_use);
        let in_use = local.try_lock().unwrap();
        assert_eq!(is_open(session, &remote, &local), None);
        drop(in_use);
        assert_eq!(is_open(session, &remote, &local), Some(false));
    }

    /// One read is not enough: the session may first have to take all that was
    /// typed before it was told to end.
    #[tokio::test]
    async fn a_few_reads_go_on_while_a_table_stays_in_use() {
        let flow = Flow::default();
        flow.acknowledge(WINDOW, 0);
        flow.sending(HOLD_ABOVE as usize + 1);
        flow.room(|_| None).await;
        flow.sending(IN_USE_ROOM as usize);
        assert!(!flow.is_full());
        flow.sending(1);
        assert!(flow.is_full());
    }

    /// The window that shows the session may be working all the time. It owes
    /// nothing it was not sent.
    #[tokio::test]
    async fn what_goes_on_then_adds_nothing_to_the_count() {
        let flow = Flow::default();
        flow.acknowledge(WINDOW, 0);
        flow.sending(HOLD_ABOVE as usize + 1);
        flow.acknowledge(WINDOW, HOLD_ABOVE / 2);
        flow.room(|_| None).await;
        flow.acknowledge(WINDOW, HOLD_ABOVE / 2 + 1);
        assert_eq!(flow.behind(), None);
    }

    /// Every key typed into any session uses a table for a moment.
    #[tokio::test]
    async fn a_table_in_use_now_and_then_does_not_end_the_wait() {
        let flow = Flow::default();
        flow.acknowledge(WINDOW, 0);
        flow.sending(HOLD_ABOVE as usize + 1);
        // The session is seen again and again, with gaps that are not long.
        let seen = Cell::new(Instant::now());
        let is_shown_in = |_: &str| {
            if seen.get().elapsed() < IN_USE_LIMIT / 2 {
                return None;
            }
            seen.set(Instant::now());
            Some(true)
        };
        let waited = tokio::time::timeout(5 * IN_USE_LIMIT, flow.room(is_shown_in)).await;
        assert!(waited.is_err(), "the pump did not wait");
    }

    #[test]
    fn the_count_does_not_run_over() {
        let flow = Flow::default();
        flow.acknowledge(WINDOW, u64::MAX);
        assert_eq!(flow.state().waiting, 0);
        flow.state().waiting = u64::MAX;
        flow.sending(usize::MAX);
        assert_eq!(flow.state().waiting, u64::MAX);
        assert!(flow.is_full());
    }
}
