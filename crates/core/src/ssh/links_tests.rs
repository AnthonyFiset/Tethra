//! What connects to a host, and what uses a connection that is there already.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use platform::PtyEnd;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

use super::links::{Door, Links, SoFar, VaultLock, dial, reach};
use super::session_end_tests::{LIMIT, SOON, end_of};
use super::test_server::{Line, TestServer, listen};
use super::{
    HostKeyDecision, HostKeyPolicy, HostStore, PresentedHostKey, ProbeAnswer, PtyOpenResult,
    SessionManager,
};
use crate::Error;
use crate::model::{Host, KnownHostKey, PtySize};

async fn open(manager: &SessionManager, host_id: Uuid) -> PtyOpenResult {
    open_named(manager, host_id, None).await
}

async fn open_named(manager: &SessionManager, host_id: Uuid, name: Option<&str>) -> PtyOpenResult {
    let opened = manager.open_pty_named(host_id, PtySize::new(80, 24), name);
    let opened = tokio::time::timeout(LIMIT, opened).await;
    opened.expect("it opens in time").expect("open a terminal")
}

/// The tmux session of a terminal in these tests.
const NAME: Option<&str> = Some("tethra-ab12cd34");

/// What a server does with the question whether it has that session.
const HAS_SESSION: &str = "has-session";
/// And two answers to it.
const THERE: &str = "echo 'tethra-session|there'";
const NO_TMUX: &str = "echo 'tethra-session|bare'";

async fn probe(manager: &SessionManager, pty: &PtyOpenResult) -> ProbeAnswer {
    let answer = manager.probe(&pty.handle.probe()).await;
    answer.expect("an answer")
}

/// Run a command and give back what it printed.
async fn ask(manager: &SessionManager, host_id: Uuid, command: &str) -> String {
    let asked = tokio::time::timeout(LIMIT, manager.exec(host_id, command)).await;
    let done = asked.expect("it ends in time").expect("the command runs");
    String::from_utf8(done.stdout).expect("text")
}

async fn still_echoes(pty: &mut PtyOpenResult, text: &str) {
    pty.handle.write(text.as_bytes()).await.expect("type");
    let mut seen = Vec::new();
    while seen.len() < text.len() {
        let more = tokio::time::timeout(LIMIT, pty.output.recv()).await;
        seen.extend_from_slice(&more.expect("it echoes").expect("it is open"));
    }
    assert_eq!(seen, text.as_bytes());
}

#[tokio::test]
async fn twenty_commands_take_one_login() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    for n in 0..20 {
        let said = ask(&manager, host_id, &format!("echo {n}")).await;
        assert_eq!(said, format!("{n}\n"));
    }
    assert_eq!(server.seen().logins(), 1);
}

#[tokio::test]
async fn a_command_runs_beside_the_terminal_of_its_host() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;

    assert_eq!(ask(&manager, host_id, "echo beside").await, "beside\n");

    assert_eq!(server.seen().logins(), 1);
    still_echoes(&mut pty, "still here").await;
}

#[tokio::test]
async fn a_command_leaves_its_connection_to_the_next_terminal() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    let mut pty = open(&manager, host_id).await;
    still_echoes(&mut pty, "here").await;
    assert_eq!(server.seen().logins(), 1);
}

/// `MaxSessions 1`: whatever runs beside a terminal needs a connection of its
/// own. That the host is like this is found out once.
#[tokio::test]
async fn a_host_that_allows_one_channel_is_asked_on_another_connection() {
    let server = TestServer::start_limited(1).await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;

    for _ in 0..3 {
        assert_eq!(ask(&manager, host_id, "echo asked").await, "asked\n");
    }

    assert_eq!(server.seen().logins(), 2);
    assert_eq!(server.seen().refused_channels(), 1);
    server.hang_up(1).await;
    connections_settle_at(&server, 1).await;
    assert_eq!(ask(&manager, host_id, "echo asked").await, "asked\n");
    assert_eq!(server.seen().logins(), 3);
    assert_eq!(server.seen().refused_channels(), 1);
    still_echoes(&mut pty, "still here").await;
}

/// The keys of a project reach a host as the input of a command.
#[tokio::test]
async fn a_command_reads_its_input_beside_a_terminal() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let _pty = open(&manager, host_id).await;
    // More than a host takes in before somebody reads what it prints.
    let mut input: Vec<u8> = (0..4 << 20).map(|n| (n % 251) as u8).collect();
    input.extend_from_slice("\r\n\0 \u{1b}]0;x\u{7} e\u{301} \u{4f60}".as_bytes());

    let copied = manager.exec_with_input(host_id, "cat", &input).await;
    assert!(copied.expect("cat").stdout == input);
    // One that does not read it, and one that gets none.
    let ended = manager.exec_with_input(host_id, "exit 3", &input).await;
    assert_eq!(ended.expect("exit 3").exit_code, 3);
    let alone = manager.exec_with_input(host_id, "echo out", &[]).await;
    assert_eq!(alone.expect("echo").stdout, b"out\n");

    assert_eq!(server.seen().logins(), 1);
    let commands = server.seen().commands().await;
    assert_eq!(commands[1..], ["cat", "exit 3", "echo out"]);
}

/// When the vault is unlocked, several things are asked of a host at once.
/// None of them waits for another to be over.
#[tokio::test]
async fn commands_that_start_together_take_one_login() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let meet = |own: &str, other: &str| {
        format!(
            "touch \"$HOME/{own}\"; until [ -e \"$HOME/{other}\" ]; do sleep 0.05; done; echo {own}"
        )
    };
    let (first, second, third) = (meet("1", "2"), meet("2", "3"), meet("3", "1"));
    let said = tokio::join!(
        ask(&manager, host_id, &first),
        ask(&manager, host_id, &second),
        ask(&manager, host_id, &third)
    );
    assert_eq!(said, ("1\n".into(), "2\n".into(), "3\n".into()));
    assert_eq!(server.seen().logins(), 1);
}

/// And if the host is a new one, a person is asked about it once. However long
/// that takes, all of the commands still run.
#[tokio::test]
async fn a_person_is_asked_once_for_commands_that_start_together() {
    let server = TestServer::start().await;
    let limit = Duration::from_secs(5);
    let person = Arc::new(Person {
        takes: limit + Duration::from_millis(500),
        ..Default::default()
    });
    let asking = Arc::clone(&person) as Arc<dyn HostKeyPolicy>;
    let (manager, host_id, _) = server.client_that_asks(asking).await;

    let (first, second) = tokio::join!(
        manager.exec_within(host_id, "echo 1", limit),
        manager.exec_within(host_id, "echo 2", limit)
    );

    assert_eq!(first.expect("the first runs").stdout, b"1\n");
    assert_eq!(second.expect("the second runs").stdout, b"2\n");
    assert_eq!(person.asked.load(Ordering::SeqCst), 1);
    assert_eq!(server.seen().logins(), 1);
}

/// A no is for all of them as well. Those who come later ask again, and by
/// then the answer may be another.
#[tokio::test]
async fn a_person_who_says_no_says_it_once() {
    let server = TestServer::start().await;
    let person = Arc::new(Person {
        takes: Duration::from_millis(300),
        says_no: AtomicBool::new(true),
        ..Default::default()
    });
    let asking = Arc::clone(&person) as Arc<dyn HostKeyPolicy>;
    let (manager, host_id, _) = server.client_that_asks(asking).await;

    let together = async {
        tokio::join!(
            manager.exec_within(host_id, "echo 1", LIMIT),
            manager.exec_within(host_id, "echo 2", LIMIT),
            manager.exec_within(host_id, "echo 3", LIMIT)
        )
    };
    let done = tokio::time::timeout(LIMIT, together).await;
    let (first, second, third) = done.expect("they end");
    for done in [first, second, third] {
        assert!(matches!(done, Err(Error::HostKeyRejected)), "{done:?}");
    }
    assert_eq!(person.asked.load(Ordering::SeqCst), 1);
    assert_eq!(server.seen().logins(), 0);

    person.says_no.store(false, Ordering::SeqCst);
    let later = tokio::join!(
        ask(&manager, host_id, "echo 4"),
        ask(&manager, host_id, "echo 5")
    );
    assert_eq!(later, ("4\n".into(), "5\n".into()));
    assert_eq!(person.asked.load(Ordering::SeqCst), 2);
    assert_eq!(server.seen().logins(), 1);
}

/// Whoever waits for somebody else's connection waits no longer than it may
/// take itself, and tries on its own when that one fails.
#[tokio::test]
async fn a_command_does_not_depend_on_the_one_it_waits_for() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    manager.drain_pool(None).await;
    server.turn_everybody_away();

    let in_a_hurry = async {
        let asked = Instant::now();
        let limit = Duration::from_millis(100);
        let outcome = manager.exec_within(host_id, "echo 3", limit).await;
        (outcome, asked.elapsed())
    };
    let (first, second, (third, took), fourth) = tokio::join!(
        manager.exec_within(host_id, "echo 1", LIMIT),
        manager.exec_within(host_id, "echo 2", LIMIT),
        in_a_hurry,
        manager.exec_within(host_id, "echo 4", LIMIT)
    );
    assert!(first.is_err() && second.is_err() && third.is_err() && fourth.is_err());
    assert!(took < Duration::from_millis(400), "{took:?}");
    assert_eq!(server.turned_away(), 3);

    // One of those who are left makes the connection for the others.
    server.turn_away(1);
    let (first, second, third) = tokio::join!(
        manager.exec_within(host_id, "echo 1", LIMIT),
        manager.exec_within(host_id, "echo 2", LIMIT),
        manager.exec_within(host_id, "echo 3", LIMIT)
    );
    assert!(first.is_err() && second.is_ok() && third.is_ok());
    assert_eq!(server.seen().logins(), 2);
}

/// A person may take their time over a new host. A host that never says a word
/// may not, and neither may those who wait for whoever is connecting to it.
#[tokio::test]
async fn a_new_host_that_says_nothing_is_given_up_on() {
    let server = TestServer::start().await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    let mute = listen().await;
    let mut host = hosts.get(host_id).await.expect("the host");
    host.port = mute.local_addr().expect("an address").port();
    hosts.insert(host).await;

    tokio::time::pause();
    let hour = Duration::from_secs(3600);
    let together = async {
        tokio::join!(
            manager.exec_within(host_id, "echo 1", LIMIT),
            manager.exec_within(host_id, "echo 2", LIMIT)
        )
    };
    let (first, second) = tokio::time::timeout(hour, together)
        .await
        .expect("they end");
    assert!(first.is_err() && second.is_err());
}

/// A port that takes a call, says `greeting` and nothing more. The first word
/// that comes back says that somebody has called, the second that they have
/// gone.
pub(super) async fn says_only(
    greeting: &'static [u8],
) -> (u16, tokio::sync::mpsc::Receiver<&'static str>) {
    let listener = listen().await;
    let port = listener.local_addr().expect("an address").port();
    let (told, hears) = tokio::sync::mpsc::channel(2);
    tokio::spawn(async move {
        let (mut caller, _) = listener.accept().await.expect("a call");
        caller.write_all(greeting).await.expect("the line stands");
        let _ = caller.read_u8().await;
        let _ = told.send("called").await;
        let _ = tokio::io::copy(&mut caller, &mut tokio::io::sink()).await;
        let _ = told.send("gone").await;
    });
    (port, hears)
}

/// Let time pass for timers, and for nothing else.
pub(super) async fn time_passes(time: Duration) {
    // What is on its way arrives first.
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::time::pause();
    tokio::time::advance(time).await;
    tokio::time::resume();
    tokio::time::sleep(Duration::from_millis(100)).await;
}

/// The wrong port, or a host that has frozen: the connection stands, and
/// nothing comes of it.
#[tokio::test]
async fn a_host_that_does_not_say_who_it_is_is_given_up_on() {
    let server = TestServer::start().await;
    for greeting in [b"".as_slice(), b"SSH-2.0-OpenSSH_9.6\r\n"] {
        let (manager, host_id, hosts) = server.client_and_hosts().await;
        let (port, mut hears) = says_only(greeting).await;
        let mut host = hosts.get(host_id).await.expect("the host");
        host.port = port;
        hosts.insert(host).await;
        let opening = tokio::spawn(async move {
            let opened = manager.open_pty(host_id, PtySize::new(80, 24)).await;
            opened.map(|_| ())
        });
        assert_eq!(hears.recv().await, Some("called"));

        time_passes(Duration::from_secs(31)).await;
        let opened = tokio::time::timeout(SOON, opening).await;
        let opened = opened.expect("it ends").expect("no panic");
        let Err(Error::Ssh(message)) = opened else {
            panic!("{opened:?}");
        };
        assert!(message.contains("timed out"), "{message}");
        // Nothing is left of it, also nothing that goes on waiting.
        let gone = tokio::time::timeout(SOON, hears.recv()).await;
        assert_eq!(gone, Ok(Some("gone")));
    }
}

#[tokio::test]
async fn a_login_that_gets_no_answer_is_given_up() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    server.keep_everybody_waiting();
    let opening = tokio::spawn(async move {
        let opened = manager.open_pty(host_id, PtySize::new(80, 24)).await;
        opened.map(|_| ())
    });
    server.somebody_waits().await;

    // Somebody may have to look for their phone.
    time_passes(Duration::from_secs(55)).await;
    assert!(!opening.is_finished(), "too soon");
    time_passes(Duration::from_secs(10)).await;
    let opened = tokio::time::timeout(SOON, opening).await;

    let opened = opened.expect("it ends").expect("no panic");
    let Err(Error::Ssh(message)) = opened else {
        panic!("{opened:?}");
    };
    assert!(message.contains("timed out"), "{message}");
}

/// The time that a host has is not that of whoever looks at its key.
#[tokio::test]
async fn a_person_may_take_their_time_over_a_new_host() {
    let server = TestServer::start().await;
    let person = Arc::new(Person {
        takes: Duration::from_secs(300),
        ..Default::default()
    });
    let asking = Arc::clone(&person) as Arc<dyn HostKeyPolicy>;
    let (manager, host_id, _) = server.client_that_asks(asking).await;
    let opening = tokio::spawn(async move {
        let opened = manager.open_pty(host_id, PtySize::new(80, 24)).await;
        opened.map(|pty| pty.handle.is_open())
    });
    while person.asked.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    time_passes(Duration::from_secs(301)).await;

    let opened = tokio::time::timeout(LIMIT, opening).await.expect("it ends");
    assert!(opened.expect("no panic").expect("a terminal"));
}

/// A shell without a terminal prints its prompt and takes no keys. sshd starts
/// one all the same when it has no terminal left or may not give one.
#[tokio::test]
async fn a_host_that_gives_no_terminal_is_not_taken_for_one_that_does() {
    let server = TestServer::start().await;
    server.stand_in("", "echo '$ '; cat").await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    let size = PtySize::new(80, 24);
    for agent in [false, true] {
        let mut host = hosts.get(host_id).await.expect("the host");
        host.forward_agent = agent;
        hosts.insert(host).await;

        server.has_terminals(false);
        for name in [None, NAME] {
            let opened = manager.open_pty_named(host_id, size, name).await;
            let refused = opened.map(|_| ()).expect_err("there is none");
            assert!(matches!(refused, Error::NoTerminal), "{refused}");
        }
        server.has_terminals(true);
        let mut pty = open(&manager, host_id).await;
        still_echoes(&mut pty, "here").await;
        pty.handle.close().await.expect("close");
    }
    // The connection was good for the next attempt.
    assert!(server.seen().logins() <= 2, "{}", server.seen().logins());
}

/// Servers allow ten channels on a connection unless told otherwise, and a
/// terminal may come to need one.
#[tokio::test]
async fn four_commands_at_once_share_a_connection_and_no_more() {
    let server = TestServer::start_limited(4).await;
    let (manager, host_id) = server.client().await;
    let manager = Arc::new(manager);
    ask(&manager, host_id, "true").await;

    let started = Instant::now();
    let mut asked = Vec::new();
    for n in 0..5 {
        let manager = Arc::clone(&manager);
        let command =
            format!("touch \"$HOME/{n}\"; until [ -e \"$HOME/go\" ]; do sleep 0.05; done");
        asked.push(tokio::spawn(async move {
            manager
                .exec(host_id, &command)
                .await
                .map(|done| done.exit_code)
        }));
    }
    while server.seen().commands().await.len() < 6 {
        assert!(started.elapsed() < LIMIT, "the commands never ran");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    ask(&manager, host_id, "touch \"$HOME/go\"").await;
    for one in asked {
        assert_eq!(one.await.expect("no panic").expect("it runs"), 0);
    }

    // Four on the first connection, and the rest together on another.
    assert_eq!(server.seen().refused_channels(), 0);
    assert_eq!(server.seen().logins(), 2);
}

#[tokio::test]
async fn a_connection_that_has_gone_silent_holds_a_command_up_for_seconds() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    server.set_line(0, Line::Silent).await;

    let asked = Instant::now();
    assert_eq!(ask(&manager, host_id, "echo new").await, "new\n");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
    assert_eq!(server.seen().logins(), 2);

    // And only once: nobody tries the silent one again, not even when a
    // terminal has taken the new one.
    let _pty = open(&manager, host_id).await;
    let asked = Instant::now();
    assert_eq!(ask(&manager, host_id, "echo again").await, "again\n");
    assert!(
        asked.elapsed() < Duration::from_secs(3),
        "{:?}",
        asked.elapsed()
    );
    assert_eq!(server.seen().logins(), 2);
}

/// A command that has waited for long may have next to no time left when it gets
/// its turn. That the host does not answer by then says nothing about it.
#[tokio::test]
async fn a_command_that_is_short_of_time_gives_no_connection_up() {
    let server = TestServer::start_slow().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;

    let moment = Duration::from_millis(100);
    let hurried = manager.exec_within(host_id, "echo late", moment).await;
    assert!(hurried.is_err(), "{hurried:?}");

    // The channel that came too late is closed again.
    server.open_one_more();
    let asked = Instant::now();
    while server.seen().closed_channels() < 1 {
        assert!(asked.elapsed() < SOON, "it stays open");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    server.open_one_more();
    assert_eq!(ask(&manager, host_id, "echo next").await, "next\n");
    assert_eq!(server.seen().logins(), 1);
    still_echoes(&mut pty, "here").await;
}

/// Each of them finds out by itself that the connection is dead, one after the
/// other. All but the first find a new one when they have.
#[tokio::test]
async fn commands_that_find_a_connection_silent_make_one_new_one() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    server.set_line(0, Line::Silent).await;
    let after = async |wait: u64| {
        tokio::time::sleep(Duration::from_millis(wait)).await;
        ask(&manager, host_id, "echo new").await
    };

    let said = tokio::join!(after(0), after(700), after(1400), after(2100));

    let new = || "new\n".to_owned();
    assert_eq!(said, (new(), new(), new(), new()));
    assert_eq!(server.seen().logins(), 2);
}

/// The new one may also be that of a terminal.
#[tokio::test]
async fn a_command_that_gives_a_connection_up_finds_one_made_meanwhile() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    // A terminal has it now, so the next one needs another.
    let _first = open(&manager, host_id).await;
    server.set_line(0, Line::Silent).await;
    let terminal = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        open(&manager, host_id).await
    };

    let (said, _second) = tokio::join!(ask(&manager, host_id, "echo new"), terminal);

    assert_eq!(said, "new\n");
    assert_eq!(server.seen().logins(), 2);
}

/// A line that moves nothing for some seconds may come back. A terminal does
/// not wait for that. What runs on the connection already does.
#[tokio::test]
async fn a_terminal_that_goes_elsewhere_leaves_a_running_command_alone() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;
    let terminal = async {
        let asked = Instant::now();
        while server.seen().commands().await.len() < 2 {
            assert!(asked.elapsed() < LIMIT, "the command never ran");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.set_line(0, Line::Silent).await;
        let mut pty = open(&manager, host_id).await;
        still_echoes(&mut pty, "here").await;
        server.set_line(0, Line::Up).await;
        pty
    };

    let (said, _pty) = tokio::join!(ask(&manager, host_id, "sleep 1; echo done"), terminal);

    assert_eq!(said, "done\n");
    assert_eq!(server.seen().logins(), 2);
    // The first connection had nothing else to stay for.
    let done = Instant::now();
    while server.seen().connections() > 1 {
        assert!(done.elapsed() < SOON, "it stays open");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn a_connection_that_has_ended_is_not_tried() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    for n in 0..3 {
        assert_eq!(ask(&manager, host_id, "echo new").await, "new\n");
        assert_eq!(server.seen().logins(), n + 1);
        server.hang_up(n).await;
        all_connections_end(&server).await;
    }
}

/// The record of a host says how to reach it and whom to expect there. A
/// connection that was opened by another record proves nothing about this one.
#[tokio::test]
async fn a_host_whose_record_has_changed_is_connected_to_anew() {
    let server = TestServer::start().await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    ask(&manager, host_id, "true").await;
    let pty = open(&manager, host_id).await;
    assert_eq!(server.seen().logins(), 1);

    let mut host = hosts.get(host_id).await.expect("the host");
    host.username = "somebody".into();
    hosts.insert(host).await;

    assert_eq!(ask(&manager, host_id, "echo new").await, "new\n");
    assert_eq!(server.seen().logins(), 2);
    drop(pty);

    // Another key than the one on record is refused, however well the host
    // was known a moment ago.
    let mut host = hosts.get(host_id).await.expect("the host");
    let key = host.known_host_key.as_mut().expect("a key on record");
    key.fingerprint_sha256 = "somebody else's".into();
    hosts.insert(host).await;

    let refused = manager.exec(host_id, "echo refused").await;
    assert!(
        matches!(refused, Err(Error::HostKeyMismatch { .. })),
        "{refused:?}"
    );
    let refused = manager.open_pty(host_id, PtySize::new(80, 24)).await;
    assert!(matches!(refused, Err(Error::HostKeyMismatch { .. })));
    assert_eq!(server.seen().logins(), 2);
}

/// With agent forwarding on, the host can have the user's keys sign for it, and
/// what it can reach is settled when the connection is opened.
#[cfg(unix)]
#[tokio::test]
async fn only_a_terminal_that_forwards_the_agent_gets_a_connection_that_does() {
    use super::agent_forward::LocalAgentEndpoint;

    let server = TestServer::start().await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    let links = Links::default();
    let an_agent = LocalAgentEndpoint::UnixSocket("/nowhere".into());
    for agent in [None, Some(an_agent)] {
        let host = hosts.get(host_id).await.expect("the host");
        let link = manager.connect(&host, agent).await.expect("connect");
        links.add(host_id, &link, SoFar::default());
        assert!(links.keep(host_id, &link));
    }
    let host = hosts.get(host_id).await.expect("the host");
    let door = Door::of(&host);
    // Commands open nothing that a host could reach the agent by.
    assert_eq!(links.for_commands(host_id, &door).len(), 2);
    for agent in [false, true] {
        let link = links.take(host_id, &door, agent).expect("one of each");
        assert_eq!(link.agent, agent);
        assert!(links.take(host_id, &door, agent).is_none());
    }
}

#[tokio::test]
async fn a_command_ends_at_its_limit_and_its_connection_does_not() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let limit = Duration::from_millis(500);

    let asked = Instant::now();
    let late = manager.exec_within(host_id, "sleep 120", limit).await;
    assert!(matches!(late, Err(Error::Ssh(_))), "{late:?}");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());

    assert_eq!(ask(&manager, host_id, "echo next").await, "next\n");
    assert_eq!(server.seen().logins(), 1);
}

/// Is asked whether an unknown host is the right one, and looks at it for a
/// while before saying yes or no.
#[derive(Default)]
struct Person {
    takes: Duration,
    says_no: AtomicBool,
    asked: AtomicUsize,
}

#[async_trait]
impl HostKeyPolicy for Person {
    async fn decide(
        &self,
        _host_id: Uuid,
        _presented: &PresentedHostKey,
        _known: Option<&KnownHostKey>,
    ) -> crate::Result<HostKeyDecision> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(self.takes).await;
        Ok(if self.says_no.load(Ordering::SeqCst) {
            HostKeyDecision::Reject
        } else {
            HostKeyDecision::AcceptAndRemember
        })
    }
}

#[tokio::test]
async fn the_limit_of_a_command_does_not_count_the_time_a_person_takes() {
    let server = TestServer::start().await;
    let limit = Duration::from_secs(5);
    let person = Arc::new(Person {
        takes: limit + Duration::from_millis(500),
        ..Default::default()
    });
    let (manager, host_id, _) = server.client_that_asks(person).await;

    let done = manager.exec_within(host_id, "echo in", limit).await;

    assert_eq!(done.expect("the command runs").stdout, b"in\n");
}

#[tokio::test]
async fn a_host_that_turns_commands_down_is_not_waited_for() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    server.refuse_commands();

    let asked = Instant::now();
    let refused = manager.exec(host_id, "echo in").await;
    let Err(Error::Ssh(message)) = refused else {
        panic!("the host ran nothing, got {refused:?}");
    };
    assert_eq!(message, "the host did not run the command");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
}

/// Some commands write files. When a connection ends under one, nobody can
/// tell how far it got, so it is reported and not repeated.
#[tokio::test]
async fn a_command_that_has_started_is_not_run_again() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    ask(&manager, host_id, "true").await;

    let command = "echo once; sleep 120";
    let cut = async {
        let asked = Instant::now();
        while server.seen().commands().await.len() < 2 {
            assert!(asked.elapsed() < LIMIT, "the command never ran");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.set_line(0, Line::Cut).await;
    };
    let ran = tokio::time::timeout(LIMIT, manager.exec(host_id, command));
    let (ran, ()) = tokio::join!(ran, cut);

    assert!(ran.expect("it ends in time").is_err());
    let commands = server.seen().commands().await;
    let times = commands.iter().filter(|seen| *seen == command).count();
    assert_eq!(times, 1);
}

/// Wait until the server has no connection left.
async fn all_connections_end(server: &TestServer) {
    let asked = Instant::now();
    while server.seen().connections() > 0 {
        assert!(asked.elapsed() < SOON, "a connection stays open");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Wait until the server has no more connections than `n`, and see that it
/// stays at that.
async fn connections_settle_at(server: &TestServer, n: usize) {
    let asked = Instant::now();
    while server.seen().connections() > n {
        assert!(asked.elapsed() < SOON, "a connection stays open");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.seen().connections(), n);
}

/// An open connection lets its user in without asking for the key again. With
/// the vault locked it is nobody's, whoever has it.
#[tokio::test]
async fn nobody_reaches_a_host_while_the_vault_is_locked() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;
    let other = open(&manager, host_id).await;
    let (side, probe) = (pty.handle.side_exec(), pty.handle.probe());
    // One connection is idle now and the other has a terminal on it.
    other.handle.close().await.expect("close");
    ask(&manager, host_id, "true").await;
    let reached = || (server.seen().logins(), server.seen().channels());
    let before = reached();
    assert_eq!(before, (2, 3));

    manager.set_locked(true);
    assert!(manager.is_locked());

    let refused = [
        ("a command", manager.exec(host_id, "echo in").await.err()),
        (
            "a command with input",
            manager.exec_with_input(host_id, "cat", b"in").await.err(),
        ),
        (
            "a command beside a terminal",
            side.exec("echo in", LIMIT).await.err(),
        ),
        (
            "a terminal",
            manager.open_pty(host_id, PtySize::new(80, 24)).await.err(),
        ),
        ("a file transfer", manager.sftp(host_id).await.err()),
        ("a probe", manager.probe(&probe).await.err()),
    ];
    for (what, err) in refused {
        assert!(matches!(err, Some(Error::VaultLocked)), "{what}: {err:?}");
    }
    assert_eq!(reached(), before);
    assert_eq!(server.seen().commands().await.len(), 3);

    // Closing the terminals is for whoever locks the vault to do.
    still_echoes(&mut pty, "still here").await;
    manager.set_locked(false);
    assert_eq!(ask(&manager, host_id, "echo in").await, "in\n");
    assert_eq!(server.seen().logins(), 2);
}

#[tokio::test]
async fn locking_the_vault_ends_what_is_under_way() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let pty = open(&manager, host_id).await;
    let side = pty.handle.side_exec();
    let lock = async {
        let asked = Instant::now();
        while server.seen().commands().await.len() < 3 {
            assert!(asked.elapsed() < LIMIT, "the commands never ran");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        manager.set_locked(true);
        Instant::now()
    };

    let (first, second, locked) = tokio::join!(
        manager.exec(host_id, "sleep 120"),
        side.exec("sleep 120", LIMIT * 2),
        lock
    );

    assert!(matches!(first, Err(Error::VaultLocked)), "{first:?}");
    assert!(matches!(second, Err(Error::VaultLocked)), "{second:?}");
    assert!(locked.elapsed() < SOON, "{:?}", locked.elapsed());
    while server.seen().cut_short() < 2 {
        assert!(locked.elapsed() < SOON, "the commands run on");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// A terminal that is closed leaves its connection to the next one, and the
/// vault may be locked by then.
#[tokio::test]
async fn no_connection_outlives_the_lock() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let pty = open(&manager, host_id).await;
    let other = open(&manager, host_id).await;
    other.handle.close().await.expect("close");
    assert_eq!(server.seen().connections(), 2);

    manager.set_locked(true);
    pty.handle.close().await.expect("close");
    connections_settle_at(&server, 1).await;
    manager.drain_pool(None).await;

    all_connections_end(&server).await;
    manager.set_locked(false);
    assert_eq!(ask(&manager, host_id, "echo new").await, "new\n");
    assert_eq!(server.seen().logins(), 3);
}

/// The window closes the terminals of a host only after the host has been
/// deleted, and nobody will ever ask for their connections again.
#[tokio::test]
async fn a_terminal_of_a_deleted_host_leaves_no_connection_behind() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;

    manager.drain_pool(Some(host_id)).await;
    still_echoes(&mut pty, "still here").await;
    pty.handle.close().await.expect("close");

    all_connections_end(&server).await;
}

/// A connection takes as long as a person takes to look at the key of the
/// host, and somebody may delete the host in that time.
#[tokio::test]
async fn a_host_deleted_while_it_is_connected_to_keeps_no_connection() {
    for terminal in [false, true] {
        let server = TestServer::start().await;
        let person = Arc::new(Person {
            takes: Duration::from_millis(300),
            ..Default::default()
        });
        let asking = Arc::clone(&person) as Arc<dyn HostKeyPolicy>;
        let (manager, host_id, _) = server.client_that_asks(asking).await;
        let use_it = async {
            if terminal {
                let pty = open(&manager, host_id).await;
                pty.handle.close().await.expect("close");
            } else {
                assert_eq!(ask(&manager, host_id, "echo in").await, "in\n");
            }
        };
        let delete = async {
            while person.asked.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            manager.drain_pool(Some(host_id)).await;
        };

        tokio::join!(use_it, delete);

        assert_eq!(server.seen().logins(), 1);
        all_connections_end(&server).await;
    }
}

#[tokio::test]
async fn the_connections_to_one_host_can_be_ended() {
    let server = TestServer::start().await;
    let (manager, host_id, hosts) = server.client_and_hosts().await;
    let end = async {
        let asked = Instant::now();
        while server.seen().commands().await.is_empty() {
            assert!(asked.elapsed() < LIMIT, "the command never ran");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        manager.drain_pool(Some(Uuid::now_v7())).await;
        assert_eq!(server.seen().connections(), 1);
        manager.drain_pool(Some(host_id)).await;
    };

    // Also one that is in use.
    let ran = tokio::time::timeout(LIMIT, manager.exec(host_id, "sleep 120"));
    let (ran, ()) = tokio::join!(ran, end);

    assert!(ran.expect("it ends in time").is_err());
    all_connections_end(&server).await;

    // Whoever ends them gets to say goodbye to those that nobody uses, too.
    let links = Links::default();
    let host = hosts.get(host_id).await.expect("the host");
    let link = manager.connect(&host, None).await.expect("connect");
    links.add(host_id, &link, SoFar::default());
    assert!(links.keep(host_id, &link));
    drop(link);
    assert_eq!(links.drain(None).len(), 1);
    assert!(links.drain(None).is_empty());
}

/// Terminals leave their connections behind, and of those two are kept for a
/// host. One that has ended meanwhile does not take the place of one that
/// works.
#[tokio::test]
async fn two_connections_are_kept_for_later() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let first = open(&manager, host_id).await;
    let second = open(&manager, host_id).await;
    let third = open(&manager, host_id).await;
    let fourth = open(&manager, host_id).await;
    assert_eq!(server.seen().logins(), 4);

    first.handle.close().await.expect("close");
    second.handle.close().await.expect("close");
    connections_settle_at(&server, 4).await;
    server.hang_up(1).await;
    connections_settle_at(&server, 3).await;
    third.handle.close().await.expect("close");
    connections_settle_at(&server, 3).await;
    fourth.handle.close().await.expect("close");
    connections_settle_at(&server, 2).await;

    // They serve the next two terminals.
    let _fifth = open(&manager, host_id).await;
    let _sixth = open(&manager, host_id).await;
    assert_eq!(server.seen().logins(), 4);
}

#[tokio::test]
async fn a_connection_that_works_passes_the_probe() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;

    let asked = Instant::now();
    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Alive);

    assert!(
        asked.elapsed() < Duration::from_secs(3),
        "{:?}",
        asked.elapsed()
    );
    assert!(pty.handle.is_open());
    still_echoes(&mut pty, "still here").await;
    assert_eq!(server.seen().logins(), 1);
}

/// The computer has slept, and nobody has told it that its connections are
/// gone. The terminal ends within seconds and not within a minute, and what
/// opens it again does not have to log in.
#[tokio::test]
async fn the_probe_ends_a_terminal_whose_connection_is_dead() {
    let server = TestServer::start().await;
    server.stand_in(HAS_SESSION, THERE).await;
    let (manager, host_id) = server.client().await;
    let mut pty = open_named(&manager, host_id, NAME).await;
    server.set_line(0, Line::Silent).await;

    let asked = Instant::now();
    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Ended);
    assert_eq!(end_of(&mut pty).await, PtyEnd::Lost);
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
    assert!(!pty.handle.is_open());

    assert_eq!(server.seen().logins(), 2);
    open(&manager, host_id).await;
    assert_eq!(server.seen().logins(), 2);
    // Asked again, it knows at once.
    let asked = Instant::now();
    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Ended);
    assert!(
        asked.elapsed() < Duration::from_secs(3),
        "{:?}",
        asked.elapsed()
    );
}

/// No network at all looks the same from here. Ending the terminal would only
/// take it away: it cannot be opened again now, and may well recover.
#[tokio::test]
async fn the_probe_leaves_a_terminal_alone_while_the_host_is_out_of_reach() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open_named(&manager, host_id, NAME).await;
    server.set_line(0, Line::Silent).await;
    server.turn_everybody_away();

    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Unknown);

    server.set_line(0, Line::Up).await;
    still_echoes(&mut pty, "still here").await;
}

/// After a sleep the connection that the last terminal has left behind is as
/// dead as that of the one asked about. It is no sign that there is a way to
/// the host.
#[tokio::test]
async fn the_probe_does_not_take_a_dead_connection_for_a_way_to_the_host() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let left = open(&manager, host_id).await;
    let mut pty = open_named(&manager, host_id, NAME).await;
    left.handle.close().await.expect("close");
    connections_settle_at(&server, 2).await;
    for which in 0..2 {
        server.set_line(which, Line::Silent).await;
    }
    server.turn_everybody_away();

    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Unknown);

    assert!(pty.handle.is_open());
    server.set_line(1, Line::Up).await;
    still_echoes(&mut pty, "still here").await;
}

/// The record names another host now, one that nobody has looked at yet. The
/// connection that the probe would make is nobody's wish, so nobody is asked
/// about it.
#[tokio::test]
async fn the_probe_shows_nobody_the_key_of_a_host() {
    let server = TestServer::start().await;
    let person = Arc::new(Person::default());
    let asking = Arc::clone(&person) as Arc<dyn HostKeyPolicy>;
    let (manager, host_id, hosts) = server.client_that_asks(asking).await;
    let pty = open_named(&manager, host_id, NAME).await;
    let mut host = hosts.get(host_id).await.expect("the host");
    host.known_host_key = None;
    hosts.insert(host).await;
    server.set_line(0, Line::Silent).await;

    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Unknown);

    assert_eq!(person.asked.load(Ordering::SeqCst), 1);
}

/// A host's terminals are all asked about at the same time, and it can take a
/// while to find out that there is no way to a host.
#[tokio::test]
async fn a_host_out_of_reach_is_tried_once_for_all_its_terminals() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let first = open_named(&manager, host_id, NAME).await;
    let second = open_named(&manager, host_id, NAME).await;
    let third = open(&manager, host_id).await;
    for which in 0..3 {
        server.set_line(which, Line::Silent).await;
    }
    server.turn_everybody_away();

    let answers = tokio::join!(
        probe(&manager, &first),
        probe(&manager, &second),
        probe(&manager, &third)
    );
    let unknown = ProbeAnswer::Unknown;
    assert_eq!(answers, (unknown, unknown, unknown));
    assert_eq!(server.turned_away(), 1);

    // It is tried again for the next question.
    assert_eq!(probe(&manager, &first).await, unknown);
    assert_eq!(server.turned_away(), 2);
}

/// With no tmux to come back to, the shell and what runs in it end with the
/// terminal. Such a connection is given time to come back to life. A host
/// without tmux runs a plain shell, whatever the terminal was opened for.
#[tokio::test]
async fn the_probe_waits_longer_for_a_shell_that_would_be_lost() {
    let server = TestServer::start().await;
    server.stand_in(HAS_SESSION, NO_TMUX).await;
    let (manager, host_id) = server.client().await;
    let mut plain = open(&manager, host_id).await;
    let mut named = open_named(&manager, host_id, NAME).await;
    for which in 0..2 {
        server.set_line(which, Line::Silent).await;
    }
    let wake = async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        for which in 0..2 {
            server.set_line(which, Line::Up).await;
        }
    };

    let (first, second, ()) = tokio::join!(probe(&manager, &plain), probe(&manager, &named), wake);

    assert_eq!((first, second), (ProbeAnswer::Alive, ProbeAnswer::Alive));
    still_echoes(&mut plain, "still here").await;
    still_echoes(&mut named, "here as well").await;
}

/// Output the app has no room for holds the whole connection up, and the
/// answer to the probe waits behind it.
#[tokio::test]
async fn the_probe_does_not_take_a_busy_app_for_a_dead_connection() {
    let server = TestServer::start().await;
    server.stand_in(HAS_SESSION, THERE).await;
    let (manager, host_id) = server.client().await;
    let mut pty = open_named(&manager, host_id, NAME).await;
    let terminal = server.terminal().await;
    let printed = Arc::new(AtomicUsize::new(0));
    let lines = 3000;
    let flood = tokio::spawn({
        let printed = Arc::clone(&printed);
        async move {
            for _ in 0..lines {
                terminal.print(vec![b'x'; 1000]).await;
                printed.fetch_add(1, Ordering::SeqCst);
            }
        }
    });
    // Until nothing moves any more.
    let mut before = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let now = printed.load(Ordering::SeqCst);
        if now > 0 && now == before {
            break;
        }
        before = now;
    }

    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Unknown);

    let mut taken = 0;
    while taken < lines * 1000 {
        let more = tokio::time::timeout(LIMIT, pty.output.recv()).await;
        taken += more.expect("the rest comes").expect("it is open").len();
    }
    flood.await.expect("no panic");
    assert_eq!(probe(&manager, &pty).await, ProbeAnswer::Alive);
    assert_eq!(server.seen().logins(), 1);
}

/// A name can lead to a machine that is off before it leads to one that is on,
/// or to an address that the network here has no way to.
#[tokio::test]
async fn a_host_is_called_at_its_next_address_while_nobody_answers_at_the_first() {
    let listener = listen().await;
    let here = listener.local_addr().expect("an address");
    // On a Mac nobody answers there. Elsewhere the call is refused at once.
    let nobody = SocketAddr::from(([127, 0, 0, 2], here.port()));
    for addresses in [
        vec![nobody, here],
        vec![here, nobody],
        vec![nobody, nobody, here],
    ] {
        let called = tokio::time::timeout(LIMIT, reach(addresses)).await;
        let socket = called.expect("in time").expect("connect");
        assert_eq!(socket.peer_addr().expect("an address"), here);
    }
    drop(listener);
    assert!(reach(vec![here]).await.is_err());
    assert!(reach(Vec::new()).await.is_err());
}

/// Without tmux the shell ends with its connection, so a network that is away
/// for less than a minute must not end that.
#[tokio::test]
async fn a_terminal_lives_through_a_network_that_is_away_for_a_while() {
    let server = TestServer::start().await;
    let (manager, host_id) = server.client().await;
    let mut pty = open(&manager, host_id).await;
    server.set_line(0, Line::Silent).await;
    for _ in 0..2 {
        time_passes(Duration::from_secs(31)).await;
    }
    assert!(pty.handle.is_open());
    server.set_line(0, Line::Up).await;
    still_echoes(&mut pty, "still here").await;

    server.set_line(0, Line::Silent).await;
    for _ in 0..4 {
        time_passes(Duration::from_secs(31)).await;
    }
    assert!(matches!(end_of(&mut pty).await, PtyEnd::Lost));
}

/// The SSH library does not get round to ending a connection while input waits
/// for a host that takes none in. Its socket has to see to that by itself.
#[tokio::test]
async fn a_socket_closes_when_told_to_and_soon_after_nobody_holds_it() {
    let listener = listen().await;
    let port = listener.local_addr().expect("an address").port();
    let host = Host::new("a host", "127.0.0.1", "tester").with_port(port);
    for told in [true, false] {
        let (dialled, accepted) = tokio::join!(dial(&host), listener.accept());
        let (mut wire, end) = dialled.expect("connect");
        let (mut far, _) = accepted.expect("accept");
        // It waits for something to read, as the library does all the time.
        let library = tokio::spawn(async move {
            let mut buffer = [0; 16];
            while wire.read(&mut buffer).await.is_ok_and(|count| count > 0) {}
            let write = wire.write(b"more").await;
            assert!(write.is_err(), "the library can still write");
        });
        far.write_all(b"hello").await.expect("write");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!library.is_finished());

        let asked = Instant::now();
        if told {
            end.cut();
        }
        drop(end);
        let mut rest = [0; 16];
        let closed = tokio::time::timeout(LIMIT, far.read(&mut rest)).await;
        assert_eq!(closed.expect("in time").expect("in good order"), 0);
        library.await.expect("no panic");
        let took = asked.elapsed();
        assert!(took < SOON, "{took:?}");
        // What was on its way when the last one let go has had its time.
        assert_eq!(took < Duration::from_millis(900), told, "{took:?}");
    }
}

/// A lock can be short: the Mac sleeps and is woken at once. What was under way
/// before it is over all the same, and whoever waited for a host is told so.
#[tokio::test]
async fn a_short_lock_ends_what_was_under_way() {
    let vault = VaultLock::default();
    let then = vault.unlocked().expect("it is unlocked");
    let work = std::future::pending::<crate::Result<()>>();
    let waiting = vault.unless_set(work);
    tokio::pin!(waiting);
    let moment = Duration::from_millis(20);
    assert!(tokio::time::timeout(moment, &mut waiting).await.is_err());

    vault.set(true);
    assert_eq!(vault.unlocked(), None);
    vault.set(false);

    let ended = tokio::time::timeout(LIMIT, waiting).await.expect("it ends");
    assert!(matches!(ended, Err(crate::Error::VaultLocked)), "{ended:?}");
    assert_ne!(vault.unlocked(), Some(then));
    // Told twice that it is unlocked, it is the same time still.
    let now = vault.unlocked();
    vault.set(false);
    assert_eq!(vault.unlocked(), now);
}
