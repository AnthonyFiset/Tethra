//! An SSH server for tests, inside the test process: the real protocol on a
//! loopback socket, commands run by `/bin/sh`.
//!
//! It lets in one password, made up when it starts and known to nobody but
//! the clients it hands out, so that no other program on the machine can run
//! commands through it while a test is under way.
//!
//! A channel that asked for a terminal runs nothing and echoes what it is
//! sent. A channel that did not is a plain remote command. [`Seen`] counts what
//! the client did, which is how a test tells one login from two.
//!
//! The server listens on a port the system picks. Set `TETHRA_TEST_PORTS` to
//! `first-last` to keep it inside a range instead.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use rand::RngCore;
use russh::keys::PrivateKey;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::server::{Auth, ChannelOpenHandle, Config, Handler, Msg, Server, Session};
use russh::{Channel, ChannelId, ChannelOpenFailure, ChannelWriteHalf, Pty};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify, oneshot};

use super::{HostStore, InMemoryHostStore, SessionManager, StaticAuthProvider};
use crate::model::Host;

/// What the server saw its clients do.
#[derive(Default)]
pub(crate) struct Seen {
    logins: AtomicUsize,
    channels: AtomicUsize,
    refused_channels: AtomicUsize,
    closed_channels: AtomicUsize,
    cut_short: AtomicUsize,
    commands: Mutex<Vec<String>>,
}

impl Seen {
    /// Authentications that succeeded: one per connection a client opened.
    pub(crate) fn logins(&self) -> usize {
        self.logins.load(Ordering::SeqCst)
    }

    /// Session channels the server accepted.
    pub(crate) fn channels(&self) -> usize {
        self.channels.load(Ordering::SeqCst)
    }

    /// Session channels the server turned down.
    pub(crate) fn refused_channels(&self) -> usize {
        self.refused_channels.load(Ordering::SeqCst)
    }

    /// Session channels the client has closed, by itself or in answer to the
    /// server. One that was accepted and not closed still holds its place.
    pub(crate) fn closed_channels(&self) -> usize {
        self.closed_channels.load(Ordering::SeqCst)
    }

    /// Commands whose channel the client closed while they were still running.
    pub(crate) fn cut_short(&self) -> usize {
        self.cut_short.load(Ordering::SeqCst)
    }

    /// Every command a client asked for, terminal or not, in order.
    pub(crate) async fn commands(&self) -> Vec<String> {
        self.commands.lock().await.clone()
    }
}

pub(crate) struct TestServer {
    port: u16,
    password: Arc<str>,
    seen: Arc<Seen>,
    hold: Option<Arc<Notify>>,
    accept: tokio::task::JoinHandle<()>,
}

impl TestServer {
    pub(crate) async fn start() -> Self {
        Self::start_with(usize::MAX, None).await
    }

    /// A server that accepts at most `max_channels` session channels on one
    /// connection, the way `MaxSessions` does.
    pub(crate) async fn start_limited(max_channels: usize) -> Self {
        Self::start_with(max_channels, None).await
    }

    /// A server that opens the first channel of a connection at once and is in
    /// no hurry with the others, as a host under load is: each of them waits
    /// for a call of [`TestServer::open_one_more`].
    pub(crate) async fn start_slow() -> Self {
        Self::start_with(usize::MAX, Some(Arc::new(Notify::new()))).await
    }

    async fn start_with(max_channels: usize, hold: Option<Arc<Notify>>) -> Self {
        let mut seed = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut seed);
        let config = Arc::new(Config {
            keys: vec![PrivateKey::from(Ed25519Keypair::from_seed(&seed))],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let mut secret = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut secret);
        let password: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
        let password: Arc<str> = password.into();
        let listener = listen().await;
        let port = listener.local_addr().expect("listener address").port();
        let seen = Arc::new(Seen::default());
        let mut factory = Factory {
            seen: Arc::clone(&seen),
            max_channels,
            hold: hold.clone(),
            password: Arc::clone(&password),
        };
        let accept = tokio::spawn(async move {
            let _ = factory.run_on_socket(config, &listener).await;
        });
        Self {
            port,
            password,
            seen,
            hold,
            accept,
        }
    }

    /// Let a server from [`TestServer::start_slow`] open the channel it holds
    /// back, or the next one.
    pub(crate) fn open_one_more(&self) {
        self.hold.as_ref().expect("a slow server").notify_one();
    }

    pub(crate) fn seen(&self) -> &Seen {
        &self.seen
    }

    /// A session manager with one host: this server. Returns the host's id.
    pub(crate) async fn client(&self) -> (SessionManager, uuid::Uuid) {
        self.client_with_gate(Arc::new(super::AlwaysApprove)).await
    }

    pub(crate) async fn client_with_gate(
        &self,
        gate: Arc<dyn super::ApprovalGate>,
    ) -> (SessionManager, uuid::Uuid) {
        self.client_with(&self.password, gate).await
    }

    /// A client that does not know the server's password.
    pub(crate) async fn stranger(&self) -> (SessionManager, uuid::Uuid) {
        self.client_with("guessed", Arc::new(super::AlwaysApprove))
            .await
    }

    async fn client_with(
        &self,
        password: &str,
        gate: Arc<dyn super::ApprovalGate>,
    ) -> (SessionManager, uuid::Uuid) {
        let hosts = Arc::new(InMemoryHostStore::new());
        let host = Host::new("test server", "127.0.0.1", "tester").with_port(self.port);
        let host_id = hosts.insert(host).await;
        let manager = SessionManager::new(
            hosts as Arc<dyn HostStore>,
            Arc::new(StaticAuthProvider::password(password)),
            Arc::new(super::TofuHostKeyPolicy),
            gate,
        );
        (manager, host_id)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

async fn listen() -> TcpListener {
    let Ok(range) = std::env::var("TETHRA_TEST_PORTS") else {
        return TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("a loopback port");
    };
    let (first, last) = range
        .split_once('-')
        .and_then(|(first, last)| Some((first.parse::<u16>().ok()?, last.parse::<u16>().ok()?)))
        .expect("TETHRA_TEST_PORTS is first-last");
    // Tests run side by side and each takes the first port that is free; one
    // that finds none waits for another test to finish.
    for _ in 0..600 {
        for port in first..=last {
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
                return listener;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no free port in TETHRA_TEST_PORTS={range}");
}

struct Factory {
    seen: Arc<Seen>,
    max_channels: usize,
    hold: Option<Arc<Notify>>,
    password: Arc<str>,
}

impl Server for Factory {
    type Handler = Connection;

    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Connection {
        Connection {
            seen: Arc::clone(&self.seen),
            max_channels: self.max_channels,
            hold: self.hold.clone(),
            password: Arc::clone(&self.password),
            channels: HashMap::new(),
        }
    }
}

enum Kind {
    /// Opened, nothing asked of it yet. Holds the end a command will print to.
    Fresh(ChannelWriteHalf<Msg>),
    /// Asked for a terminal: echoes its input.
    Terminal,
    /// Runs a command; dropping the sender stops it.
    Command { _stop: oneshot::Sender<()> },
}

struct Connection {
    seen: Arc<Seen>,
    max_channels: usize,
    hold: Option<Arc<Notify>>,
    password: Arc<str>,
    channels: HashMap<ChannelId, Kind>,
}

impl Handler for Connection {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        if password != &*self.password {
            return Ok(Auth::Reject {
                proceed_with_methods: None,
                partial_success: false,
            });
        }
        self.seen.logins.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.channels.len() >= self.max_channels {
            self.seen.refused_channels.fetch_add(1, Ordering::SeqCst);
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        if let Some(hold) = self.hold.as_ref().filter(|_| !self.channels.is_empty()) {
            hold.notified().await;
        }
        self.seen.channels.fetch_add(1, Ordering::SeqCst);
        let (_input, output) = channel.split();
        self.channels.insert(output.id(), Kind::Fresh(output));
        reply.accept().await;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel, Kind::Terminal);
        session.channel_success(channel)
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data).into_owned();
        self.seen.commands.lock().await.push(command.clone());
        session.channel_success(channel)?;
        if matches!(self.channels.get(&channel), Some(Kind::Terminal)) {
            return Ok(());
        }

        let (stop, stopped) = oneshot::channel();
        let kind = Kind::Command { _stop: stop };
        let Some(Kind::Fresh(output)) = self.channels.insert(channel, kind) else {
            return Ok(());
        };
        let handle = session.handle();
        let seen = Arc::clone(&self.seen);
        tokio::spawn(async move {
            let run = async {
                let mut command = tokio::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(&command)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()?;
                let stdout = command.stdout.take().expect("a pipe was asked for");
                let stderr = command.stderr.take().expect("a pipe was asked for");
                // What the command prints is passed on as it prints it and no
                // faster than the client takes it, as by any SSH server.
                let _ = tokio::join!(output.data(stdout), output.extended_data(1, stderr));
                command.wait().await
            };
            tokio::select! {
                status = run => {
                    let Ok(status) = status else { return };
                    let code = status.code().unwrap_or(255);
                    let _ = handle.exit_status_request(channel, code as u32).await;
                    let _ = handle.eof(channel).await;
                    let _ = handle.close(channel).await;
                }
                // The client closed the channel first. Leaving this block
                // drops `run`, which kills the command.
                _ = stopped => {
                    seen.cut_short.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if matches!(self.channels.get(&channel), Some(Kind::Terminal)) {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.seen.closed_channels.fetch_add(1, Ordering::SeqCst);
        // Dropping a command's sender is what tells its task to stop.
        self.channels.remove(&channel);
        Ok(())
    }
}
