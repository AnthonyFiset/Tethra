//! The questions of the other tests, asked of the system's own SSH server with
//! real shells and a real tmux. `TestServer` answers in every way a server
//! may; this is how OpenSSH does.
//!
//! The server listens on loopback, takes one key that is made for it, and
//! gives every command a home, a place for temporary files and a place for
//! tmux sockets inside a folder of its own. Nothing of whoever runs the tests
//! is read or reached.
//!
//! ```bash
//! cargo test -p core --lib real_server -- --ignored --test-threads=1
//! ```

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use platform::PtyEnd;
use rand::RngCore;
use russh::keys::ssh_key::LineEnding;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{PrivateKey, PublicKeyBase64};
use uuid::Uuid;

use super::session_end_tests::{LIMIT, end_of, exited};
use super::test_server::listen;
use super::{
    HostStore, InMemoryHostStore, KeptHistory, MuxClient, ProbeAnswer, PtyOpenResult,
    SessionManager, StaticAuthProvider,
};
use crate::model::{Host, PtySize};

struct RealServer {
    folder: tempfile::TempDir,
    port: u16,
    key: String,
    sshd: Child,
}

/// Run a program of this machine to its end: whether it succeeded, and what it
/// printed.
fn run(command: &mut Command) -> (bool, String) {
    let done = command.stdin(Stdio::null()).output().expect("run");
    let printed = String::from_utf8_lossy(&done.stdout).trim().to_owned();
    (done.status.success(), printed)
}

/// Type a line into a terminal and read on until `answer` has come.
async fn type_line(pty: &mut PtyOpenResult, line: &str, answer: &str) {
    let line = format!("{line}\n");
    pty.handle.write(line.as_bytes()).await.expect("type");
    let mut seen = String::new();
    while !seen.contains(answer) {
        let more = tokio::time::timeout(LIMIT, pty.output.recv()).await;
        let more = more.expect("the shell answers").expect("it is open");
        seen.push_str(&String::from_utf8_lossy(&more));
    }
}

/// The processes that a process has started.
fn children(parent: &str) -> Vec<String> {
    let (_, found) = run(Command::new("/usr/bin/pgrep").args(["-P", parent]));
    found.lines().map(str::to_owned).collect()
}

fn new_key() -> PrivateKey {
    let mut seed = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut seed);
    PrivateKey::from(Ed25519Keypair::from_seed(&seed))
}

fn write_private(path: &Path, text: &str) {
    use std::os::unix::fs::PermissionsExt;

    std::fs::write(path, text).expect("write a file");
    let mode = std::fs::Permissions::from_mode(0o600);
    std::fs::set_permissions(path, mode).expect("keep a file private");
}

impl RealServer {
    /// Start a server whose configuration has `more` in it.
    async fn start(more: &str) -> Self {
        let folder = tempfile::tempdir().expect("a folder for the server");
        let at = |name: &str| folder.path().join(name);
        std::fs::create_dir(at("home")).expect("a home");
        std::fs::create_dir(at("tmp")).expect("a place for temporary files");
        // Without a start-up file zsh asks a new user what to put in one.
        for file in [".zshrc", ".bash_profile"] {
            std::fs::write(at("home").join(file), "PS1='ready> '\n").expect("a start-up file");
        }
        let text = |key: &PrivateKey| key.to_openssh(LineEnding::LF).expect("a key").to_string();
        let key = new_key();
        write_private(&at("host_key"), &text(&new_key()));
        let public = format!("ssh-ed25519 {}\n", key.public_key_base64());
        write_private(&at("authorized_keys"), &public);

        let home = at("home").display().to_string();
        let (tmp, tmux) = (at("tmp"), folder.path());
        // A port that is free now may be taken a moment later, so there are a
        // few goes at it.
        for _ in 0..20 {
            let port = {
                let held = listen().await;
                held.local_addr().expect("an address").port()
            };
            let config = format!(
                "Port {port}\n\
                 ListenAddress 127.0.0.1\n\
                 HostKey {folder}/host_key\n\
                 PidFile none\n\
                 AuthorizedKeysFile {folder}/authorized_keys\n\
                 PasswordAuthentication no\n\
                 KbdInteractiveAuthentication no\n\
                 UsePAM no\n\
                 StrictModes no\n\
                 PermitUserRC no\n\
                 PrintMotd no\n\
                 PrintLastLog no\n\
                 LogLevel VERBOSE\n\
                 SetEnv HOME={home} ZDOTDIR={home} TMPDIR={tmp} TMUX_TMPDIR={tmux}\n\
                 {more}\n",
                folder = folder.path().display(),
                tmp = tmp.display(),
                tmux = tmux.display(),
            );
            std::fs::write(at("sshd_config"), config).expect("a configuration");
            let log = std::fs::File::create(at("log")).expect("a log");
            let mut sshd = Command::new("/usr/sbin/sshd")
                .args(["-D", "-e", "-f"])
                .arg(at("sshd_config"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(log)
                .spawn()
                .expect("start sshd");
            let asked = Instant::now();
            while asked.elapsed() < LIMIT {
                let log = std::fs::read_to_string(at("log")).unwrap_or_default();
                if log.contains("Server listening on 127.0.0.1") {
                    let key = text(&key);
                    return Self {
                        folder,
                        port,
                        key,
                        sshd,
                    };
                }
                if sshd.try_wait().expect("ask for sshd").is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = sshd.kill();
            let _ = sshd.wait();
        }
        let log = std::fs::read_to_string(at("log")).unwrap_or_default();
        panic!("sshd did not start: {log}");
    }

    async fn client(&self) -> (SessionManager, Uuid) {
        let (_, user) = run(Command::new("/usr/bin/id").arg("-un"));
        let hosts = Arc::new(InMemoryHostStore::new());
        let host = Host::new("real server", "127.0.0.1", user).with_port(self.port);
        let host_id = hosts.insert(host).await;
        let manager = SessionManager::with_defaults(
            hosts as Arc<dyn HostStore>,
            Arc::new(StaticAuthProvider::private_key(self.key.as_bytes(), None)),
        );
        (manager, host_id)
    }

    /// A terminal whose shell has answered.
    async fn shell(&self, client: &(SessionManager, Uuid), name: Option<&str>) -> PtyOpenResult {
        let (manager, host_id) = client;
        let mut pty = manager
            .open_pty_named(*host_id, PtySize::new(80, 24), name)
            .await
            .expect("open a terminal");
        type_line(&mut pty, "echo up-$((1+1))", "up-2").await;
        pty
    }

    /// tmux on the server's side. Whether it succeeded, and what it printed.
    fn tmux(&self, args: &[&str]) -> (bool, String) {
        let path = std::env::var("PATH").unwrap_or_default();
        run(Command::new("tmux")
            .args(["-L", "tethra"])
            .args(args)
            .env("PATH", format!("/opt/homebrew/bin:/usr/local/bin:{path}"))
            .env("TMUX_TMPDIR", self.folder.path())
            .env("HOME", self.folder.path().join("home"))
            .env_remove("TMUX"))
    }

    fn log(&self) -> String {
        let path: PathBuf = self.folder.path().join("log");
        std::fs::read_to_string(path).expect("the server's log")
    }

    /// How many times somebody has logged in.
    fn logins(&self) -> usize {
        self.log().matches("Accepted publickey").count()
    }

    /// The processes that the server has started: one for each connection.
    fn connections(&self) -> Vec<String> {
        children(&self.sshd.id().to_string())
    }

    /// Wait until the server has no connection left. How long that took.
    async fn all_connections_end(&self) -> Duration {
        let asked = Instant::now();
        while !self.connections().is_empty() {
            assert!(asked.elapsed() < LIMIT, "a connection stays open");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        asked.elapsed()
    }

    /// The processes that serve the users of the connections: each is started
    /// by that of the connection, once somebody has logged in.
    fn users(&self) -> Vec<String> {
        let connections = self.connections();
        connections.iter().flat_map(|one| children(one)).collect()
    }

    /// What the users run.
    fn programs(&self) -> Vec<String> {
        self.users().iter().flat_map(|one| children(one)).collect()
    }

    /// Send a signal to every process that serves a connection or its user.
    fn signal(&self, signal: &str) {
        for process in [self.connections(), self.users()].concat() {
            run(Command::new("/bin/kill").args([signal, &process]));
        }
    }
}

impl Drop for RealServer {
    fn drop(&mut self) {
        self.tmux(&["kill-server"]);
        self.signal("-KILL");
        let _ = self.sshd.kill();
        let _ = self.sshd.wait();
    }
}

/// The reason a terminal gives, and how long it took from `asked`.
async fn told(what: &str, pty: &mut PtyOpenResult, asked: Instant) -> PtyEnd {
    let end = end_of(pty).await;
    println!("{what}: {end:?} after {:?}", asked.elapsed());
    end
}

#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn the_ways_a_shell_ends() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    for (typed, end) in [
        ("exit\n", exited(Some(0), None, None)),
        ("exit 3\n", exited(Some(3), None, None)),
        ("kill -9 $$\n", exited(None, Some("KILL"), None)),
        (
            "exec sh -c 'kill -HUP $$'\n",
            exited(None, Some("HUP"), None),
        ),
    ] {
        let mut pty = server.shell(&client, None).await;
        let asked = Instant::now();
        pty.handle.write(typed.as_bytes()).await.expect("type");
        assert_eq!(told(typed.trim(), &mut pty, asked).await, end);
    }
    // Every shell was on the connection of the one before.
    assert_eq!(server.logins(), 1, "{}", server.log());

    let mut pty = server.shell(&client, None).await;
    let asked = Instant::now();
    server.signal("-KILL");
    let end = told("the connection is killed", &mut pty, asked).await;
    assert_eq!(end, PtyEnd::Lost);

    let mut pty = server.shell(&client, None).await;
    let asked = Instant::now();
    pty.handle.close().await.expect("close");
    let end = tokio::time::timeout(LIMIT, &mut pty.end).await;
    println!("the app closes it: after {:?}", asked.elapsed());
    assert_eq!(end.expect("in time"), Ok(PtyEnd::Closed));
}

#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn the_ways_a_tmux_session_ends() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    // Its name is the start of another one's, which is there all the time.
    let name = "tethra-ab12";
    let other = "tethra-ab12cd34";
    let pty = server.shell(&client, Some(other)).await;
    pty.handle.close().await.expect("close");
    let is_there = |name: &str| server.tmux(&["has-session", "-t", &format!("={name}")]).0;
    assert!(is_there(other));

    let over = exited(Some(0), None, Some(false));
    let left = exited(Some(0), None, Some(true));

    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    pty.handle.write(b"exit\n").await.expect("type");
    assert_eq!(told("exit in tmux", &mut pty, asked).await, over);
    assert!(is_there(other));

    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    server.tmux(&["detach-client", "-s", &format!("={name}")]);
    assert_eq!(told("detach", &mut pty, asked).await, left);
    assert!(is_there(name));

    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    server.tmux(&["kill-session", "-t", &format!("={name}")]);
    assert_eq!(told("kill-session", &mut pty, asked).await, over);
    assert!(is_there(other));

    // The connection goes and the session stays.
    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    server.signal("-KILL");
    let end = told("the connection is killed", &mut pty, asked).await;
    assert_eq!(end, PtyEnd::Lost);
    assert!(is_there(name));

    // So it does when the app closes its tab.
    let pty = server.shell(&client, Some(name)).await;
    pty.handle.close().await.expect("close");
    assert_eq!(pty.end.await, Ok(PtyEnd::Closed));
    assert!(is_there(name));

    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    server.tmux(&["kill-server"]);
    let end = told("kill-server", &mut pty, asked).await;
    assert_eq!(end, exited(Some(1), None, Some(false)));
}

/// A host that allows one channel on a connection has room for the question
/// once the terminal's own channel has gone.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_host_that_allows_one_channel_is_asked_too() {
    let server = RealServer::start("MaxSessions 1").await;
    let client = server.client().await;
    let name = "tethra-ab12";
    let mut pty = server.shell(&client, Some(name)).await;
    let asked = Instant::now();
    server.tmux(&["detach-client", "-s", &format!("={name}")]);
    let end = told("detach with MaxSessions 1", &mut pty, asked).await;
    assert_eq!(end, exited(Some(0), None, Some(true)));
}

#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn twenty_commands_take_one_login() {
    let server = RealServer::start("").await;
    let (manager, host_id) = server.client().await;
    for n in 0..20 {
        let done = manager.exec(host_id, &format!("echo {n}")).await;
        assert_eq!(done.expect("run").stdout, format!("{n}\n").as_bytes());
    }
    println!("20 commands: {} login", server.logins());
    assert_eq!(server.logins(), 1, "{}", server.log());
}

/// The answer to a command that was cut short fills the connection, and the
/// next command runs on it all the same.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_command_runs_after_one_that_never_stopped_printing() {
    let server = RealServer::start("").await;
    let (manager, host_id) = server.client().await;
    for _ in 0..10 {
        let endless = manager.exec(host_id, "yes out").await;
        assert!(endless.is_err(), "it has no end");
        let long = manager.exec(host_id, "head -c 8388608 /dev/zero").await;
        assert_eq!(long.expect("run").stdout.len(), 8 << 20);
    }
    assert_eq!(server.logins(), 1, "{}", server.log());
}

#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_connection_that_has_gone_silent_is_found_out_in_seconds() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let name = Some("tethra-ab12");
    let mut pty = server.shell(&client, name).await;
    type_line(&mut pty, "KEPT=here; echo set-$((1+1))", "set-2").await;
    server.signal("-STOP");

    let asked = Instant::now();
    let answer = client.0.probe(&pty.handle.probe()).await;
    assert_eq!(answer.expect("an answer"), ProbeAnswer::Ended);
    let end = told("the host has stopped answering", &mut pty, asked).await;
    assert_eq!(end, PtyEnd::Lost);
    assert!(asked.elapsed() < Duration::from_secs(5));

    // Opened again, it is the same shell, and there was one login for it.
    let mut pty = server.shell(&client, name).await;
    type_line(&mut pty, "echo still-$KEPT", "still-here").await;
    assert_eq!(server.logins(), 2, "{}", server.log());
}

#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn no_connection_outlives_the_lock() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let first = server.shell(&client, None).await;
    let second = server.shell(&client, Some("tethra-ab12")).await;
    let (manager, host_id) = &client;
    first.handle.close().await.expect("close");
    manager.exec(*host_id, "true").await.expect("run");
    assert_eq!(server.connections().len(), 2);

    manager.set_locked(true);
    second.handle.close().await.expect("close");
    manager.drain_pool(None).await;

    let took = server.all_connections_end().await;
    println!("after the lock: no connection left after {took:?}");
    assert!(took < Duration::from_secs(2));
    let refused = manager.exec(*host_id, "true").await;
    assert!(
        matches!(refused, Err(crate::Error::VaultLocked)),
        "{refused:?}"
    );
    assert_eq!(server.logins(), 2, "{}", server.log());
}

/// After a lock the same shell is there again, with what it knew and with the
/// program that ran in it. Nothing is typed into it for that.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_shell_goes_on_behind_the_lock() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let (manager, host_id) = &client;
    let name = "tethra-ab12";
    let mut pty = server.shell(&client, Some(name)).await;
    type_line(&mut pty, "KEPT=yes; echo set-$((1+1))", "set-2").await;
    let pane = ["list-panes", "-t", "=tethra-ab12:", "-F", "#{pane_pid}"];
    let before = server.tmux(&pane);
    assert!(before.0, "{before:?}");

    let then = manager.unlocked().expect("it is unlocked");
    manager.set_locked(true);
    pty.handle.close().await.expect("close");
    manager.drain_pool(None).await;
    assert!(server.all_connections_end().await < Duration::from_secs(2));
    let size = PtySize::new(80, 24);
    let refused = manager.open_pty_named(*host_id, size, Some(name)).await;
    assert!(matches!(refused, Err(crate::Error::VaultLocked)));
    let refused = manager.attach_pty(*host_id, size, name, None).await;
    assert!(matches!(refused, Err(crate::Error::VaultLocked)));

    manager.set_locked(false);
    assert!(!manager.is_still(then), "there was a lock");
    let mut pty = manager.open_pty_named(*host_id, size, Some(name)).await;
    let pty = pty.as_mut().expect("open it again");
    type_line(pty, "echo kept-$KEPT", "kept-yes").await;
    assert_eq!(server.tmux(&pane), before);
}

/// The session of a project is made by the line that starts its agent, and has
/// none of the marks of a host tab's. To open it as one of those ends it. Who
/// attaches to it finds the agent, and no shell where there is none.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_session_that_a_project_has_made_is_attached_to_and_left_alone() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let (manager, host_id) = &client;
    let (size, name) = (PtySize::new(80, 24), "tethra-0190aaaa-bbbb-7ccc-8ddd");
    let limit = Duration::from_secs(10);
    assert_eq!(
        manager.has_session(*host_id, name, limit).await.unwrap(),
        Some(false)
    );
    let nothing = manager.attach_pty(*host_id, size, name, None).await;
    let nothing = nothing.expect("the host runs the command");
    let end = nothing.end.await.expect("an end");
    assert!(
        matches!(
            end,
            PtyEnd::Exited {
                status: Some(1),
                ..
            }
        ),
        "{end:?}"
    );
    assert!(!server.tmux(&["list-sessions"]).0, "it made a session");

    let agent = "echo agent-is-here; exec sleep 600";
    let made = server.tmux(&["new-session", "-d", "-s", name, "--", "sh", "-c", agent]);
    assert!(made.0, "{made:?}");
    let pane = [
        "list-panes",
        "-t",
        "=tethra-0190aaaa-bbbb-7ccc-8ddd:",
        "-F",
        "#{pane_pid}",
    ];
    let before = server.tmux(&pane);
    assert_eq!(
        manager.has_session(*host_id, name, limit).await.unwrap(),
        Some(true)
    );
    // Not the beginning of a name either.
    let part = manager.has_session(*host_id, "tethra-0190", limit).await;
    assert_eq!(part.unwrap(), Some(false));
    for _ in 0..2 {
        let mut pty = manager
            .attach_pty(*host_id, size, name, None)
            .await
            .unwrap();
        let mut seen = String::new();
        while !seen.contains("agent-is-here") {
            let more = tokio::time::timeout(LIMIT, pty.output.recv()).await;
            seen.push_str(&String::from_utf8_lossy(&more.unwrap().unwrap()));
        }
        assert_eq!(pty.handle.mux_session(), Some(name));
        pty.handle.close().await.expect("close");
        assert_eq!(server.tmux(&pane), before, "the agent goes on");
    }
    let pty = manager.open_pty_named(*host_id, size, Some(name)).await;
    let mut pty = pty.expect("open it as a host tab");
    type_line(&mut pty, "echo up-$((1+1))", "up-2").await;
    assert_ne!(server.tmux(&pane), before, "a host tab ends such a session");
}

/// Reads a terminal until it has printed nothing for a while.
async fn until_quiet(pty: &mut PtyOpenResult, quiet: Duration) -> Vec<u8> {
    let mut seen = Vec::new();
    while let Ok(Some(more)) = tokio::time::timeout(quiet, pty.output.recv()).await {
        seen.extend_from_slice(&more);
    }
    seen
}

/// A tab that has nothing yet gets the lines above the screen, also while the
/// program goes on to print: every line once and in order.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_terminal_that_comes_to_a_session_gets_its_history() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let (manager, host_id) = &client;
    let (size, quiet) = (PtySize::new(80, 24), Duration::from_millis(600));
    let wait = "while [ ! -e go ]; do sleep 0.01; done";
    let script = format!(
        "i=0; while [ $i -lt 400 ]; do i=$((i+1)); printf 'line %d \\033[31mred\\033[0m \\302\\2359;bad\\302\\234\\n' $i; done; {wait}; \
         while [ $i -lt 1500 ]; do i=$((i+1)); echo line $i; [ $((i%20)) = 0 ] && sleep 0.005; done; exec sleep 600"
    );
    let folder = server.folder.path().join("home");
    let made = server.tmux(&[
        "new-session",
        "-d",
        "-s",
        "kept",
        "-c",
        folder.to_str().unwrap(),
        "--",
        "sh",
        "-c",
        &script,
    ]);
    assert!(made.0, "{made:?}");
    // As every tab of the app has it: the lines reach the scrollback.
    let scrolls = ",*:smcup@:rmcup@:indn@";
    server.tmux(&["set", "-g", "status", "off"]);
    server.tmux(&["set", "-ga", "terminal-overrides", scrolls]);
    tokio::time::sleep(Duration::from_millis(400)).await;

    for (nth, busy) in [false, true, true].into_iter().enumerate() {
        let mut pty = manager
            .attach_pty(*host_id, size, "kept", None)
            .await
            .unwrap();
        if busy {
            std::fs::write(folder.join("go"), "").expect("let it print");
        }
        let side = pty.handle.side_exec();
        let history = KeptHistory::ask(side, "kept", 5000);
        pty.output = history.put_into(size, pty.output).await;
        let seen = until_quiet(&mut pty, quiet).await;
        if let Some(folder) = std::env::var_os("TETHRA_TEST_KEEP") {
            let name = format!("history-{nth}.bin");
            std::fs::write(Path::new(&folder).join(name), &seen).expect("keep it");
        }
        assert_eq!(
            server
                .tmux(&["display", "-p", "-t", "=kept:", "#{session_attached}"])
                .1,
            "1"
        );
        let seen = String::from_utf8(seen).expect("text");
        // Behind it comes the screen, as tmux draws it. Where the answer was late
        // tmux has drawn it before as well.
        let end = seen.rfind("\x1b8").expect("a history");
        let start = seen[..end].rfind("\x1b7").expect("its beginning");
        let history = &seen[start..end];
        assert!(!history.contains(['\u{9c}', '\u{9d}']), "{history:?}");
        assert!(seen.contains("\x1b[0;31mred\x1b[0m"), "no colour");
        let last = seen.rfind("\x1b[3J").unwrap_or(0);
        let numbers: Vec<u32> = seen[last..]
            .split("line ")
            .skip(1)
            .filter_map(|text| {
                text.split(|c: char| !c.is_ascii_digit())
                    .next()?
                    .parse()
                    .ok()
            })
            .collect();
        // Each time the whole screen is drawn its rows come once more.
        let mut reached = 0;
        for number in &numbers {
            assert!(*number <= reached + 1, "{number} after {reached}");
            reached = reached.max(*number);
        }
        assert_eq!(numbers[0], 1);
        let all = if busy { 1500 } else { 400 };
        assert_eq!(reached, all);
        pty.handle.close().await.expect("close");
    }
}

/// The client that a connection leaves behind is ended by the tab that comes
/// back, and by nobody who has not had it.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_tab_ends_the_client_that_it_has_left_behind_and_no_other() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let (manager, host_id) = &client;
    let (size, quiet) = (PtySize::new(80, 24), Duration::from_millis(400));
    let count = || {
        let (_, all) = server.tmux(&["list-clients", "-t", "=one", "-F", "#{client_tty}"]);
        all.lines().map(str::to_owned).collect::<Vec<_>>()
    };
    let mut left = server.shell(&client, Some("one")).await;
    let former = left
        .handle
        .client()
        .expect("the host says which client it is");
    let first = count();
    // Another computer is another connection.
    let other = server.client().await;
    let mut elsewhere = server.shell(&other, Some("one")).await;
    assert_eq!(count().len(), 2);

    // The wrong process, and the right one of another connection.
    for wrong in [
        MuxClient {
            process: former.process + 1,
            ..former
        },
        MuxClient {
            parent: former.parent + 1,
            ..former
        },
    ] {
        let mut pty = manager
            .open_pty_again(*host_id, size, "one", false, Some(wrong))
            .await
            .unwrap();
        until_quiet(&mut pty, quiet).await;
        assert_eq!(count().len(), 3, "{wrong:?} is nobody's");
        pty.handle.close().await.expect("close");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let mut back = manager
        .open_pty_again(*host_id, size, "one", false, Some(former))
        .await
        .unwrap();
    let seen = until_quiet(&mut back, quiet).await;
    let text = String::from_utf8_lossy(&seen);
    assert!(!text.contains("7701;tethra-client"), "{text:?}");
    assert_eq!(count().len(), 2);
    assert!(!count().contains(&first[0]), "{:?}", count());
    let end = end_of(&mut left).await;
    assert!(
        matches!(
            end,
            PtyEnd::Exited {
                mux_alive: Some(true),
                ..
            }
        ),
        "{end:?}"
    );

    // And all the others go when the user says so.
    let me = back.handle.client().expect("a client");
    let said = back
        .handle
        .exec(&me.end_others_command("one"), LIMIT)
        .await
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&said.stdout), "ended\n");
    assert_eq!(count().len(), 1);
    end_of(&mut elsewhere).await;
    type_line(&mut back, "echo up-$((2+2))", "up-4").await;
}

/// The server passes on to a program all that was typed before it hangs up on
/// it, and waits for as long as the program does not read. Closing the terminal
/// ends such a program all the same, and what comes next does not wait for it.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_terminal_can_be_closed_in_the_middle_of_a_paste() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    let mut pty = server.shell(&client, None).await;
    let reads_some =
        "stty raw -echo; echo in-$((1+1)); head -c 5000000 >/dev/null; exec sleep 1000";
    type_line(&mut pty, reads_some, "in-2").await;
    let paste = vec![b'x'; 64 * 1024];
    let mut taken = 0;
    while let Ok(typed) =
        tokio::time::timeout(Duration::from_secs(1), pty.handle.write(&paste)).await
    {
        typed.expect("type");
        taken += paste.len();
    }
    assert!(
        taken > 5_000_000,
        "the program read {taken} bytes at the most"
    );

    let asked = Instant::now();
    pty.handle.close().await.expect("close");
    println!("closing took {:?}", asked.elapsed());
    let (manager, host_id) = &client;
    let next = manager.exec(*host_id, "echo next").await.expect("run");
    assert_eq!(next.stdout, b"next\n");
    println!("the next command was done after {:?}", asked.elapsed());
    while !server.programs().is_empty() {
        assert!(asked.elapsed() < LIMIT, "the program runs on");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    println!("the program was gone after {:?}", asked.elapsed());
}

/// The command with the key in it gets to the shell through sshd and the login
/// shell of the account, in a plain tab, in a new tmux session, and in one that
/// a tab comes back to, whose shell signs with the key that the host kept.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_shell_behind_a_real_server_proves_what_it_says() {
    use super::mark_key_tests::Reader;
    const LINE: &str = "cd /; echo \"one; 100%\" | cat";
    let server = RealServer::start("").await;
    let client = server.client().await;
    let (manager, host_id) = &client;
    let mut kept = None;
    for (name, visit) in [
        (None, 0),
        (Some("tethra-ab12"), 0),
        (Some("tethra-ab12"), 1),
    ] {
        let mut pty = manager
            .open_pty_named(*host_id, PtySize::new(80, 24), name)
            .await
            .expect("open a terminal");
        let mut secret = pty.secret.take().expect("a secret");
        if visit == 1 {
            let (_, text) =
                server.tmux(&["show-options", "-qv", "-t", "=tethra-ab12:", "@tethra_k"]);
            let stored = crate::terminal::SessionSecret::from_hex(&text).expect("kept");
            assert_ne!(stored, secret);
            assert_eq!(Some(&stored), kept.as_ref());
            secret = stored;
        }
        let mut reader = Reader::new(Some(secret.mark_key()));
        if name.is_none() {
            reader.prompt(&mut pty).await;
        } else {
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        let (told, cwd) = reader.run(&mut pty, LINE).await;
        println!("{name:?} visit {visit}: {told:?} directory {cwd:?}");
        assert_eq!(told.as_deref(), Some(LINE));
        assert_eq!(cwd, ("/".to_owned(), true));
        if name.is_some() {
            kept = Some(secret);
        }
        pty.handle.close().await.expect("close");
    }
}

/// A page that is loaded anew has nothing of what a terminal shows. The same
/// connection goes on, and what runs at its end draws again when its size
/// changes and changes back.
#[tokio::test]
#[ignore = "starts the system's sshd on loopback"]
async fn a_terminal_on_a_host_draws_again_when_its_size_changes_and_back() {
    let server = RealServer::start("").await;
    let client = server.client().await;
    for name in [None, Some("redraw")] {
        let mut pty = server.shell(&client, name).await;
        let quiet = Duration::from_millis(600);
        until_quiet(&mut pty, quiet).await;
        let full_screen =
            "sh -c \"trap 'printf DRAWN-%d 2' WINCH; while :; do sleep 0.05; done\"\n";
        for (line, drawn) in [("", "ready> "), (full_screen, "DRAWN-2")] {
            pty.handle.write(line.as_bytes()).await.expect("type");
            until_quiet(&mut pty, quiet).await;
            for rows in [23, 24] {
                let size = PtySize::new(80, rows);
                pty.handle.resize(size).await.expect("a new size");
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            let again = until_quiet(&mut pty, quiet).await;
            let again = String::from_utf8_lossy(&again);
            assert!(again.contains(drawn), "{name:?} {line:?} drew {again:?}");
        }
        pty.handle.close().await.expect("close");
    }
}
