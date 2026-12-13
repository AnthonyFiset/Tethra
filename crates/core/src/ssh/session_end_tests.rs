//! What the app is told when a terminal ends, and that a terminal ends when
//! the app wants it to, whatever is on its way at that moment.

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use platform::PtyEnd;
use russh::Sig;
use uuid::Uuid;

use super::test_server::{Line, TestServer};
use super::{Action, ApprovalGate, PtyOpenResult, SessionManager};
use crate::Result;
use crate::model::PtySize;

/// How long a test waits for what must happen. Long, because the machine may
/// be busy with something else.
pub(super) const LIMIT: Duration = Duration::from_secs(60);

/// What has a limit of its own, of a few seconds at most, is done by then.
pub(super) const SOON: Duration = Duration::from_secs(15);

const NAME: &str = "tethra-ab12cd34";

async fn open(manager: &SessionManager, host_id: Uuid, name: Option<&str>) -> PtyOpenResult {
    manager
        .open_pty_named(host_id, PtySize::new(80, 24), name)
        .await
        .expect("open a terminal")
}

/// A terminal on a server of its own.
async fn one_terminal(name: Option<&str>) -> (TestServer, SessionManager, PtyOpenResult) {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let pty = open(&manager, host_id, name).await;
    (server, manager, pty)
}

/// Read on until the host has said that there is no more.
async fn read_to_the_end(pty: &mut PtyOpenResult) {
    let read = async { while pty.output.recv().await.is_some() {} };
    let ended = tokio::time::timeout(LIMIT, read).await;
    ended.expect("the output ends");
}

/// Why the terminal ended. The reason comes once the output has ended, and
/// nobody takes the terminal for an open one then.
pub(super) async fn end_of(pty: &mut PtyOpenResult) -> PtyEnd {
    read_to_the_end(pty).await;
    let end = tokio::time::timeout(LIMIT, &mut pty.end)
        .await
        .expect("the reason comes in time")
        .expect("there is a reason");
    assert!(!pty.handle.is_open());
    end
}

pub(super) fn exited(status: Option<u32>, signal: Option<&str>, mux_alive: Option<bool>) -> PtyEnd {
    PtyEnd::Exited {
        status,
        signal: signal.map(str::to_owned),
        mux_alive,
    }
}

#[tokio::test]
async fn the_exit_status_of_a_shell_is_reported() {
    for status in [0, 3] {
        let (server, _manager, mut pty) = one_terminal(None).await;
        server.terminal().await.exit(status).await;
        assert_eq!(end_of(&mut pty).await, exited(Some(status), None, None));
    }
}

#[tokio::test]
async fn the_signal_that_ended_a_shell_is_reported() {
    for (signal, name) in [(Sig::KILL, "KILL"), (Sig::Custom("XCPU".into()), "XCPU")] {
        let (server, _manager, mut pty) = one_terminal(None).await;
        let terminal = server.terminal().await;
        terminal.eof().await;
        terminal.exit_signal(signal).await;
        terminal.close().await;
        assert_eq!(end_of(&mut pty).await, exited(None, Some(name), None));
    }
}

/// Some servers never say how a command ended. They do close its channel, and
/// the connection is still there.
#[tokio::test]
async fn a_shell_whose_server_reports_nothing_has_still_exited() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    let terminal = server.terminal().await;
    terminal.eof().await;
    terminal.close().await;
    assert_eq!(end_of(&mut pty).await, exited(None, None, None));
}

/// The same from a device that hangs up as soon as the shell is gone.
#[tokio::test]
async fn a_channel_the_server_closed_was_not_lost_when_the_connection_follows() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    server.terminal().await.close().await;
    server.hang_up(0).await;
    assert_eq!(end_of(&mut pty).await, exited(None, None, None));
}

#[tokio::test]
async fn a_server_that_never_closes_the_channel_does_not_hold_the_reason_back() {
    for status in [Some(7), None] {
        let (server, _manager, mut pty) = one_terminal(None).await;
        let terminal = server.terminal().await;
        terminal.eof().await;
        if let Some(status) = status {
            terminal.exit_status(status).await;
        }
        let told = Instant::now();
        assert_eq!(end_of(&mut pty).await, exited(status, None, None));
        assert!(told.elapsed() < SOON, "{:?}", told.elapsed());
    }
}

#[tokio::test]
async fn a_connection_that_goes_away_is_lost() {
    for name in [None, Some(NAME)] {
        let (server, _manager, mut pty) = one_terminal(name).await;
        server.terminal().await.print("last words").await;
        let words = tokio::time::timeout(LIMIT, pty.output.recv()).await;
        assert_eq!(words.expect("in time").expect("output"), "last words");

        server.set_line(0, Line::Cut).await;
        assert_eq!(end_of(&mut pty).await, PtyEnd::Lost);
    }
}

/// The host has gone between the last output and the word on how the shell
/// ended: nothing says that it did end.
#[tokio::test]
async fn a_connection_that_goes_away_before_the_report_is_lost() {
    for name in [None, Some(NAME)] {
        let (server, _manager, mut pty) = one_terminal(name).await;
        server.terminal().await.eof().await;
        read_to_the_end(&mut pty).await;
        server.set_line(0, Line::Cut).await;
        assert_eq!(end_of(&mut pty).await, PtyEnd::Lost);
    }
}

/// Nor does anything say so when it goes without a word. Then the question about
/// the tmux session shows it: there is no channel to ask it on. It shows in
/// time, also if it took a moment to be allowed to ask.
#[tokio::test]
async fn a_connection_that_goes_silent_before_the_report_is_lost() {
    struct Hesitant;

    #[async_trait]
    impl ApprovalGate for Hesitant {
        async fn approve(&self, _action: &Action) -> Result<()> {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(())
        }
    }

    let server = TestServer::start().await;
    let (manager, host_id) = server.client_with_gate(Arc::new(Hesitant)).await;
    let mut pty = open(&manager, host_id, Some(NAME)).await;
    server.terminal().await.eof().await;
    read_to_the_end(&mut pty).await;
    server.set_line(0, Line::Silent).await;
    assert_eq!(end_of(&mut pty).await, PtyEnd::Lost);
}

#[tokio::test]
async fn a_terminal_the_app_closes_says_so() {
    let (_server, _manager, pty) = one_terminal(Some(NAME)).await;
    pty.handle.close().await.expect("close");
    let end = tokio::time::timeout(LIMIT, pty.end).await;
    assert_eq!(end.expect("in time"), Ok(PtyEnd::Closed));

    // Letting go of the handle closes it as well.
    let (_server, _manager, pty) = one_terminal(None).await;
    drop(pty.handle);
    let end = tokio::time::timeout(LIMIT, pty.end).await;
    assert_eq!(end.expect("in time"), Ok(PtyEnd::Closed));
}

/// tmux exits with 0 when its session ended and when it was only detached, so
/// the host is asked which of the two it was.
#[tokio::test]
async fn a_detached_tmux_session_is_told_from_one_that_ended() {
    for (answer, alive) in [
        ("echo 'tethra-session|there'", Some(true)),
        ("echo 'tethra-session|none'", Some(false)),
        // No tmux there: nothing to ask, and no reason to say it is gone.
        ("echo 'tethra-session|bare'", None),
    ] {
        let (server, _manager, mut pty) = one_terminal(Some(NAME)).await;
        server.stand_in("has-session", answer).await;
        server.terminal().await.exit(0).await;
        assert_eq!(end_of(&mut pty).await, exited(Some(0), None, alive));

        // On the connection that is there already, and by its whole name: tmux
        // takes the start of one for the rest.
        assert_eq!(server.seen().logins(), 1);
        let asked = server.seen().commands().await.pop().expect("a question");
        let asked = asked.replace("' '", "");
        assert!(
            asked.contains(r"tmux -L tethra has-session -t \047=tethra-ab12cd34\047"),
            "{asked}"
        );
    }
}

/// Login shells that a host may have, and a file that each reads before it runs
/// a command.
const LOGIN_SHELLS: [(&str, &str); 3] = [
    ("/bin/sh", ".profile"),
    ("/bin/zsh", ".zshenv"),
    ("/bin/tcsh", ".tcshrc"),
];

/// A login shell may understand nothing of what is written for `sh`, and may
/// have something to say before the answer.
#[cfg(unix)]
#[tokio::test]
async fn a_session_is_found_behind_every_login_shell() {
    for (shell, start_up) in LOGIN_SHELLS {
        if !std::path::Path::new(shell).exists() {
            eprintln!("skipped: {shell}");
            continue;
        }
        for greeting in ["", "Welcome to web-1\\n", "no line end"] {
            for (tmux, there) in [("exit 0", true), ("exit 1", false)] {
                let server = TestServer::start().await;
                let (manager, host_id) = server.client().await;
                let greets = format!("printf '{greeting}'\n");
                server.log_in_with(shell, start_up, &greets, tmux);
                let mut pty = open(&manager, host_id, Some(NAME)).await;
                let seen = format!("{shell}, {greeting:?}, {tmux}");

                let found = manager.has_session(host_id, NAME, LIMIT).await;
                assert!(
                    matches!(found, Ok(Some(is)) if is == there),
                    "{seen}: {found:?}"
                );
                server.terminal().await.exit(0).await;
                let end = exited(Some(0), None, Some(there));
                assert_eq!(end_of(&mut pty).await, end, "{seen}");
            }
        }
    }
}

/// A host that has run nothing has not said that the session is gone.
#[cfg(unix)]
#[tokio::test]
async fn a_login_shell_that_gives_up_leaves_the_question_open() {
    let (shell, start_up) = LOGIN_SHELLS[1];
    if !std::path::Path::new(shell).exists() {
        eprintln!("skipped: {shell}");
        return;
    }
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    server.log_in_with(shell, start_up, "exit 1\n", "exit 0");
    let mut pty = open(&manager, host_id, Some(NAME)).await;

    let found = manager.has_session(host_id, NAME, LIMIT).await;
    assert!(found.is_err(), "{found:?}");
    server.terminal().await.exit(0).await;
    assert_eq!(end_of(&mut pty).await, exited(Some(0), None, None));
}

#[tokio::test]
async fn a_terminal_outside_tmux_asks_the_host_nothing() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    server.terminal().await.exit(0).await;
    end_of(&mut pty).await;
    assert_eq!(server.seen().channels(), 1);
}

#[tokio::test]
async fn a_host_that_cannot_be_asked_leaves_the_question_open() {
    // It takes no second channel.
    let (server, _manager, mut pty) = one_terminal(Some(NAME)).await;
    server.refuse_channels();
    server.terminal().await.exit(0).await;
    assert_eq!(end_of(&mut pty).await, exited(Some(0), None, None));
    assert!(server.seen().refused_channels() > 0);

    // It takes one and never answers.
    let (server, _manager, mut pty) = one_terminal(Some(NAME)).await;
    server.stand_in("has-session", "sleep 120").await;
    server.terminal().await.exit(0).await;
    let told = Instant::now();
    assert_eq!(end_of(&mut pty).await, exited(Some(0), None, None));
    assert!(told.elapsed() < SOON, "{:?}", told.elapsed());
}

/// Where `MaxSessions` is 1 there is no room for the question until the server
/// has noticed that the terminal's channel is closed.
#[tokio::test]
async fn a_host_that_has_no_room_yet_is_asked_again() {
    let (server, _manager, mut pty) = one_terminal(Some(NAME)).await;
    let there = "echo 'tethra-session|there'";
    server.stand_in("has-session", there).await;
    server.refuse_channels();
    server.terminal().await.exit(0).await;
    let make_room = async {
        while server.seen().refused_channels() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.allow_channels();
    };

    let (end, ()) = tokio::join!(end_of(&mut pty), make_room);

    assert_eq!(end, exited(Some(0), None, Some(true)));
}

/// The app may be slower than the host. Whatever was printed before the end
/// is still delivered, all of it, and only then the reason.
#[tokio::test]
async fn nothing_printed_before_the_end_is_lost() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    let terminal = server.terminal().await;
    let printed: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
    let sent = printed.clone();
    let host = tokio::spawn(async move {
        terminal.print(sent).await;
        terminal.exit(0).await;
    });

    let mut seen = Vec::new();
    while let Some(chunk) = tokio::time::timeout(LIMIT, pty.output.recv())
        .await
        .expect("output in time")
    {
        seen.extend_from_slice(&chunk);
        if seen.len() < 500_000 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
    host.await.expect("the host has printed it all");
    assert_eq!(seen.len(), printed.len());
    assert!(seen == printed, "the output arrived changed");
    let end = tokio::time::timeout(LIMIT, pty.end).await;
    assert_eq!(end.expect("in time"), Ok(exited(Some(0), None, None)));
}

/// A paste that the host echoes comes back while most of it is still waiting
/// to be sent. Reading must go on, or neither side ever moves again.
#[tokio::test]
async fn a_long_paste_that_the_host_echoes_goes_through() {
    let (_server, _manager, mut pty) = one_terminal(None).await;
    let paste = vec![b'x'; 12 << 20];
    pty.handle.write(&paste).await.expect("write");
    let mut back = 0;
    let echoed = tokio::time::timeout(LIMIT, async {
        while back < paste.len() {
            back += pty.output.recv().await.expect("the terminal is open").len();
        }
    })
    .await;
    assert!(echoed.is_ok(), "it stopped after {back} bytes");
}

/// The app takes the output of a program that prints without end only as fast
/// as it can show it. The key that stops the program must not wait for that.
#[tokio::test]
async fn a_key_reaches_the_host_while_the_app_is_behind_with_the_output() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    let terminal = server.terminal().await;
    for _ in 0..320 {
        terminal.print("flood\r\n").await;
    }
    // All of it has arrived: more than is kept for the app.
    tokio::time::sleep(Duration::from_millis(300)).await;

    pty.handle.write(b"\x03").await.expect("write");
    let pressed = Instant::now();
    while server.seen().typed().await.is_empty() {
        assert!(pressed.elapsed() < LIMIT, "the key never reached the host");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(server.seen().typed().await, b"\x03");
}

/// The same in the other direction: a paste the host does not take in must not
/// keep the terminal open. Locking the app closes every terminal in turn.
#[tokio::test]
async fn a_terminal_closes_at_once_whatever_is_on_its_way() {
    let (server, _manager, pty) = one_terminal(None).await;
    let mut handle = pty.handle;
    // It comes back, and nobody reads it: every buffer on the way is full.
    handle.write(&vec![b'x'; 24 << 20]).await.expect("write");
    tokio::time::sleep(Duration::from_millis(300)).await;

    let asked = Instant::now();
    let closed = tokio::time::timeout(LIMIT, handle.close()).await;
    assert!(closed.is_ok(), "the terminal is still open after {LIMIT:?}");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
    assert_eq!(pty.end.await, Ok(PtyEnd::Closed));
    // The host was told, so that its shell ends too.
    while server.seen().closed_channels() == 0 {
        assert!(asked.elapsed() < LIMIT, "the channel was never closed");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// And on a host that says nothing any more.
#[tokio::test]
async fn a_terminal_on_a_silent_host_closes_at_once() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id, None).await;
    server.set_line(0, Line::Silent).await;
    pty.handle
        .write(&vec![b'x'; 24 << 20])
        .await
        .expect("write");
    tokio::time::sleep(Duration::from_millis(300)).await;

    let asked = Instant::now();
    let closed = tokio::time::timeout(LIMIT, pty.handle.close()).await;
    assert!(closed.is_ok(), "the terminal is still open after {LIMIT:?}");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
    assert_eq!(pty.end.await, Ok(PtyEnd::Closed));

    // The next terminal is not put behind the paste that is still there.
    let next = manager.open_pty_named(host_id, PtySize::new(80, 24), None);
    let next = tokio::time::timeout(LIMIT, next).await;
    let next = next.expect("it opens in time");
    assert!(next.is_ok(), "{:?}", next.err());
    assert_eq!(server.seen().logins(), 2);

    // And nothing holds on to the old connection once it moves again.
    server.set_line(0, Line::Up).await;
    let moved = Instant::now();
    while server.seen().connections() > 1 {
        assert!(moved.elapsed() < LIMIT, "the connection is still there");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// What was typed before the close is still sent: an `exit` followed at once
/// by the end of the tab is an exit.
#[tokio::test]
async fn what_was_typed_before_the_close_still_reaches_the_host() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    for key in b"exit\r" {
        pty.handle.write(&[*key]).await.expect("write");
    }
    pty.handle.close().await.expect("close");
    let closed = Instant::now();
    while server.seen().typed().await != b"exit\r" {
        assert!(
            closed.elapsed() < LIMIT,
            "{:?}",
            server.seen().typed().await
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// The app looks after many terminals at once and cannot wait for one of them.
/// It asks, and comes back later if it would have to wait: a write that finds
/// room is done at once, and one that is given up has sent nothing.
#[tokio::test]
async fn a_write_that_is_given_up_has_sent_nothing() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    // Nothing else runs from here on, so nothing leaves the queue. The first
    // key leaves an odd number of places in it: a write of two parts, or four,
    // would come to its end in the middle of one.
    pty.handle.write(b"k").await.expect("write");
    let mut taken = String::from("k");
    let mut given_up = 0;
    for n in 0..40 {
        let typed = format!(" {n:03}");
        tokio::select! {
            biased;
            written = pty.handle.write(typed.as_bytes()) => {
                written.expect("write");
                taken.push_str(&typed);
            }
            () = std::future::ready(()) => given_up += 1,
        }
    }
    assert!(taken.len() > 1 && given_up > 0, "{taken:?}");
    tokio::select! {
        biased;
        _ = pty.handle.resize(PtySize::new(100, 30)) => panic!("there was room"),
        () = std::future::ready(()) => {}
    }

    pty.handle.write(b" last").await.expect("write");
    taken.push_str(" last");
    let asked = Instant::now();
    while server.seen().typed().await.len() < taken.len() {
        assert!(asked.elapsed() < LIMIT, "{:?}", server.seen().typed().await);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let typed = server.seen().typed().await;
    assert_eq!(String::from_utf8_lossy(&typed), taken);
}

/// Once the host has said that there will be no more output, nobody is left to
/// take input, and the app is told so.
#[tokio::test]
async fn a_terminal_that_has_ended_takes_no_input() {
    let (server, _manager, mut pty) = one_terminal(None).await;
    server.terminal().await.eof().await;
    read_to_the_end(&mut pty).await;
    assert!(pty.handle.write(b"late").await.is_err());
    assert!(server.seen().typed().await.is_empty());
}
