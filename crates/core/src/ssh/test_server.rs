//! An SSH server for tests, inside the test process: the real protocol on a
//! loopback socket, commands run by `/bin/sh`.
//!
//! It lets in one password, made up when it starts and known to nobody but
//! the clients it hands out, so that no other program on the machine can run
//! commands through it while a test is under way.
//!
//! A channel that asked for a terminal runs nothing and echoes what it is
//! sent; [`TestServer::terminal`] gives a test the server's end of it, to print
//! on it and to end it in whatever way a server might. A channel that did not
//! ask for one is a plain remote command. [`Seen`] counts what the client did,
//! which is how a test tells one login from two.
//!
//! Commands get a home and a place for tmux sockets of their own, away from
//! those of whoever runs the tests. [`TestServer::stand_in`] puts a script in
//! the place of one, so that a test can ask what happens when the host answers
//! this or that.
//!
//! Every connection runs through a [`Line`], which a test can silence or cut.
//! [`TestServer::serve_files`] lets clients read files, which are what the test
//! says they are.
//!
//! The server listens on a port the system picks. Set `TETHRA_TEST_PORTS` to
//! `first-last` to keep it inside a range instead.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bytes::{Buf, BytesMut};
use rand::RngCore;
use russh::keys::PrivateKey;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::server::{Auth, ChannelOpenHandle, Config, Handle, Handler, Msg, Session};
use russh::{Channel, ChannelId, ChannelOpenFailure, ChannelWriteHalf, Disconnect, Pty, Sig};
use russh_sftp::protocol as sftp;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::{Mutex, Notify, mpsc, oneshot, watch};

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
    connections: AtomicUsize,
    commands: Mutex<Vec<String>>,
    typed: Mutex<Vec<u8>>,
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

    /// Connections that are open now.
    pub(crate) fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    /// Every command a client asked for, terminal or not, in order.
    pub(crate) async fn commands(&self) -> Vec<String> {
        self.commands.lock().await.clone()
    }

    /// The same once there are `count` of them. A terminal is open for its
    /// client before the server has read what it is to run.
    pub(crate) async fn commands_once(&self, count: usize) -> Vec<String> {
        let asked = Instant::now();
        loop {
            let commands = self.commands().await;
            if commands.len() >= count {
                return commands;
            }
            assert!(
                asked.elapsed() < Duration::from_secs(10),
                "the server saw {} commands, not {count}",
                commands.len()
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Everything clients sent to their terminals, in order.
    pub(crate) async fn typed(&self) -> Vec<u8> {
        self.typed.lock().await.clone()
    }
}

/// What a connection carries.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Line {
    /// Everything, both ways.
    Up,
    /// Nothing, and neither end is told: a cable pulled out, a host that hangs.
    Silent,
    /// It has ended, without a word of goodbye.
    Cut,
}

/// The server's end of a terminal a client opened.
#[derive(Clone)]
pub(crate) struct ServerTerminal {
    connection: Handle,
    channel: ChannelId,
}

impl ServerTerminal {
    pub(crate) async fn print(&self, text: impl Into<Vec<u8>>) {
        self.connection
            .data(self.channel, text.into())
            .await
            .expect("print on the terminal");
    }

    /// No more output. A server says so once the shell is gone.
    pub(crate) async fn eof(&self) {
        self.connection.eof(self.channel).await.expect("send eof");
    }

    pub(crate) async fn exit_status(&self, status: u32) {
        self.connection
            .exit_status_request(self.channel, status)
            .await
            .expect("send an exit status");
    }

    pub(crate) async fn exit_signal(&self, signal: Sig) {
        self.connection
            .exit_signal_request(self.channel, signal, false, String::new(), String::new())
            .await
            .expect("send an exit signal");
    }

    pub(crate) async fn close(&self) {
        self.connection
            .close(self.channel)
            .await
            .expect("close the channel");
    }

    /// The shell ends the way a shell ends on OpenSSH.
    pub(crate) async fn exit(&self, status: u32) {
        self.eof().await;
        self.exit_status(status).await;
        self.close().await;
    }
}

/// What a test can reach of the connections while they run.
#[derive(Default)]
struct Reach {
    full: AtomicBool,
    runs_nothing: AtomicBool,
    has_no_terminal: AtomicBool,
    /// Nobody who logs in gets an answer.
    keeps_waiting: AtomicBool,
    /// How many wait for that.
    waiting: AtomicUsize,
    /// How many of the next clients are turned away.
    unwelcome: AtomicUsize,
    turned_away: AtomicUsize,
    lines: Mutex<Vec<watch::Sender<Line>>>,
    /// Every connection that got as far as a login.
    calls: Mutex<Vec<Handle>>,
    terminals: Mutex<Vec<ServerTerminal>>,
    stand_ins: Mutex<Vec<(String, String)>>,
    login_shell: std::sync::OnceLock<String>,
    files: Mutex<Option<Listing>>,
}

/// Says what is in a folder: names, and whether each is a folder itself.
type Listing = Arc<dyn Fn(&str) -> Vec<(String, bool)> + Send + Sync>;

pub(crate) struct TestServer {
    port: u16,
    password: Arc<str>,
    seen: Arc<Seen>,
    hold: Option<Arc<Notify>>,
    reach: Arc<Reach>,
    accept: tokio::task::JoinHandle<()>,
    /// Home of the commands clients run. Gone with the server.
    _home: tempfile::TempDir,
}

impl TestServer {
    pub(crate) async fn start() -> Self {
        Self::start_with(usize::MAX, None).await
    }

    /// A server that accepts at most `max_channels` session channels on one
    /// connection, the way `MaxSessions` does. It leaves it to the client to
    /// close the channel of a command that is over, and counts it until then.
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
            event_buffer_size: ON_THE_WAY_MAX,
            ..Default::default()
        });
        let mut secret = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut secret);
        let password: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
        let password: Arc<str> = password.into();
        let listener = listen().await;
        let port = listener.local_addr().expect("listener address").port();
        let seen = Arc::new(Seen::default());
        let reach = Arc::new(Reach::default());
        let home = tempfile::tempdir().expect("a home for commands");
        let visitor = Visitor {
            seen: Arc::clone(&seen),
            max_channels,
            hold: hold.clone(),
            password: Arc::clone(&password),
            reach: Arc::clone(&reach),
            home: home.path().to_path_buf(),
        };
        let accept = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let unwelcome = &visitor.reach.unwelcome;
                if unwelcome.load(Ordering::SeqCst) > 0 {
                    unwelcome.fetch_sub(1, Ordering::SeqCst);
                    visitor.reach.turned_away.fetch_add(1, Ordering::SeqCst);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        drop(socket);
                    });
                    continue;
                }
                let (line, carried) = watch::channel(Line::Up);
                visitor.reach.lines.lock().await.push(line);
                let connection = visitor.connection();
                let config = Arc::clone(&config);
                tokio::spawn(serve(socket, carried, config, connection));
            }
        });
        Self {
            port,
            password,
            seen,
            hold,
            reach,
            accept,
            _home: home,
        }
    }

    /// The server's end of the terminal a client opened last. A client does
    /// not wait for the server when it opens one, so this does.
    pub(crate) async fn terminal(&self) -> ServerTerminal {
        for _ in 0..1000 {
            if let Some(terminal) = self.reach.terminals.lock().await.last() {
                return terminal.clone();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no client opened a terminal");
    }

    /// Set what connection number `which` carries, counted from 0 in the order
    /// clients arrived.
    pub(crate) async fn set_line(&self, which: usize, line: Line) {
        self.reach.lines.lock().await[which].send_replace(line);
    }

    /// End connection number `which` in good order: everything the server has
    /// sent before arrives first.
    pub(crate) async fn hang_up(&self, which: usize) {
        self.reach.calls.lock().await[which]
            .disconnect(Disconnect::ByApplication, String::new(), String::new())
            .await
            .expect("hang up");
    }

    /// From now on whoever connects is hung up on after a moment, as by a box
    /// on the way that is in trouble. The connections there are stay. The port
    /// is not given up: a test that runs beside this one would take it.
    pub(crate) fn turn_everybody_away(&self) {
        self.turn_away(usize::MAX);
    }

    /// Do that to so many, and let in those who come after them.
    pub(crate) fn turn_away(&self, count: usize) {
        self.reach.unwelcome.store(count, Ordering::SeqCst);
    }

    /// How many have been turned away.
    pub(crate) fn turned_away(&self) -> usize {
        self.reach.turned_away.load(Ordering::SeqCst)
    }

    /// From now on whoever logs in gets no answer, neither yes nor no.
    pub(crate) fn keep_everybody_waiting(&self) {
        self.reach.keeps_waiting.store(true, Ordering::SeqCst);
    }

    /// Returns once somebody waits for that answer.
    pub(crate) async fn somebody_waits(&self) {
        while self.reach.waiting.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// From now on every further channel is turned down.
    pub(crate) fn refuse_channels(&self) {
        self.reach.full.store(true, Ordering::SeqCst);
    }

    /// Further channels are taken again.
    pub(crate) fn allow_channels(&self) {
        self.reach.full.store(false, Ordering::SeqCst);
    }

    /// From now on every command is turned down, as by a host that only
    /// carries files.
    pub(crate) fn refuse_commands(&self) {
        self.reach.runs_nothing.store(true, Ordering::SeqCst);
    }

    /// Whether there is a terminal for whoever asks for one from now on. A
    /// command runs without it, as it does with OpenSSH.
    pub(crate) fn has_terminals(&self, yes: bool) {
        self.reach.has_no_terminal.store(!yes, Ordering::SeqCst);
    }

    /// From now on a plain command that contains `needle` runs `script` in its
    /// place. A later stand-in wins over an earlier one.
    pub(crate) async fn stand_in(&self, needle: &str, script: &str) {
        let mut stand_ins = self.reach.stand_ins.lock().await;
        stand_ins.push((needle.to_owned(), script.to_owned()));
    }

    /// From now on commands are run by `shell`, which reads `start_up`, a file
    /// in their home that holds `lines`. There is a tmux in that home that does
    /// `tmux` whatever it is asked.
    pub(crate) fn log_in_with(&self, shell: &str, start_up: &str, lines: &str, tmux: &str) {
        let shell = shell.to_owned();
        self.reach.login_shell.set(shell).expect("one login shell");
        let home = self._home.path();
        std::fs::write(home.join(start_up), lines).expect("a start-up file");
        // Scripts look here too, and here first.
        let programs = home.join(".local/bin");
        std::fs::create_dir_all(&programs).expect("a folder");
        let program = programs.join("tmux");
        std::fs::write(&program, format!("#!/bin/sh\n{tmux}\n")).expect("a program");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let runs = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(program, runs).expect("it can be run");
        }
    }

    /// From now on clients can read files: every folder holds what `listing`
    /// says, and every file [`FILE`].
    pub(crate) async fn serve_files(
        &self,
        listing: impl Fn(&str) -> Vec<(String, bool)> + Send + Sync + 'static,
    ) {
        *self.reach.files.lock().await = Some(Arc::new(listing));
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
        let policy = Arc::new(super::TofuHostKeyPolicy);
        let (manager, host_id, _) = self.client_with(&self.password, policy, gate).await;
        (manager, host_id)
    }

    /// A client whose record of the host can be changed under it.
    pub(crate) async fn client_and_hosts(
        &self,
    ) -> (SessionManager, uuid::Uuid, Arc<InMemoryHostStore>) {
        self.client_that_asks(Arc::new(super::TofuHostKeyPolicy))
            .await
    }

    /// The same, for a client that asks `policy` about a key it does not know.
    pub(crate) async fn client_that_asks(
        &self,
        policy: Arc<dyn super::HostKeyPolicy>,
    ) -> (SessionManager, uuid::Uuid, Arc<InMemoryHostStore>) {
        self.client_with(&self.password, policy, Arc::new(super::AlwaysApprove))
            .await
    }

    /// A client that does not know the server's password.
    pub(crate) async fn stranger(&self) -> (SessionManager, uuid::Uuid) {
        let policy = Arc::new(super::TofuHostKeyPolicy);
        let gate = Arc::new(super::AlwaysApprove);
        let (manager, host_id, _) = self.client_with("guessed", policy, gate).await;
        (manager, host_id)
    }

    /// Somebody who may start tunnels on this server.
    pub(crate) async fn tunnels(&self) -> (super::TunnelOpener, uuid::Uuid) {
        let hosts = Arc::new(InMemoryHostStore::new());
        let host = Host::new("test server", "127.0.0.1", "tester").with_port(self.port);
        let host_id = hosts.insert(host).await;
        let opener = super::TunnelOpener::new(
            hosts,
            Arc::new(StaticAuthProvider::password(&*self.password)),
            Arc::new(super::TofuHostKeyPolicy),
            Arc::new(super::AlwaysApprove),
        );
        (opener, host_id)
    }

    async fn client_with(
        &self,
        password: &str,
        policy: Arc<dyn super::HostKeyPolicy>,
        gate: Arc<dyn super::ApprovalGate>,
    ) -> (SessionManager, uuid::Uuid, Arc<InMemoryHostStore>) {
        let hosts = Arc::new(InMemoryHostStore::new());
        let host = Host::new("test server", "127.0.0.1", "tester").with_port(self.port);
        let host_id = hosts.insert(host).await;
        let manager = SessionManager::new(
            Arc::clone(&hosts) as Arc<dyn HostStore>,
            Arc::new(StaticAuthProvider::password(password)),
            policy,
            gate,
        );
        (manager, host_id, hosts)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

/// Take in little that nobody has read yet, so that a line which has gone
/// silent soon holds up whoever sends on it. Left to itself the system makes
/// room for megabytes.
const UNREAD_MAX: u32 = 64 * 1024;

fn listen_on(port: u16) -> std::io::Result<TcpListener> {
    let socket = TcpSocket::new_v4()?;
    socket.set_reuseaddr(true)?;
    socket.set_recv_buffer_size(UNREAD_MAX)?;
    socket.bind(SocketAddr::from(([127, 0, 0, 1], port)))?;
    socket.listen(64)
}

/// A loopback port, inside `TETHRA_TEST_PORTS` when that is set.
pub(super) async fn listen() -> TcpListener {
    let Ok(range) = std::env::var("TETHRA_TEST_PORTS") else {
        return listen_on(0).expect("a loopback port");
    };
    let (first, last) = range
        .split_once('-')
        .and_then(|(first, last)| Some((first.parse::<u16>().ok()?, last.parse::<u16>().ok()?)))
        .expect("TETHRA_TEST_PORTS is first-last");
    // Tests run side by side and each takes the first port that is free; one
    // that finds none waits for another test to finish.
    for _ in 0..600 {
        for port in first..=last {
            if let Ok(listener) = listen_on(port) {
                return listener;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no free port in TETHRA_TEST_PORTS={range}");
}

/// Speak SSH with one client, over a line that a test can silence or cut.
async fn serve(
    socket: TcpStream,
    line: watch::Receiver<Line>,
    config: Arc<Config>,
    connection: Connection,
) {
    let (server_end, line_end) = tokio::io::duplex(64 * 1024);
    let (from_client, to_client) = socket.into_split();
    let (from_server, to_server) = tokio::io::split(line_end);
    let speak = async {
        if let Ok(session) = russh::server::run_stream(config, server_end, connection).await {
            let _ = session.await;
        }
    };
    // Whichever ends first takes the others with it.
    tokio::select! {
        () = speak => {}
        () = carry(from_client, to_server, line.clone()) => {}
        () = carry(from_server, to_client, line) => {}
    }
}

/// Carry one direction of a connection for as long as the line is not cut.
///
/// What the far side is not ready for is kept, however much it is. OpenSSH
/// goes on reading while its own output waits; the library's server does not,
/// and two ends that each wait for the other to read never move again.
async fn carry(
    mut from: impl AsyncRead + Unpin,
    mut to: impl AsyncWrite + Unpin,
    mut line: watch::Receiver<Line>,
) {
    let mut buffer = vec![0; 32 * 1024];
    let mut kept = BytesMut::new();
    let mut more = true;
    loop {
        let state = *line.borrow_and_update();
        if state == Line::Cut || (kept.is_empty() && !more) {
            return;
        }
        let up = state == Line::Up;
        tokio::select! {
            changed = line.changed() => if changed.is_err() { return },
            read = from.read(&mut buffer), if up && more => match read {
                Ok(count) if count > 0 => kept.extend_from_slice(&buffer[..count]),
                _ => more = false,
            },
            written = to.write(&kept), if up && !kept.is_empty() => match written {
                Ok(count) if count > 0 => kept.advance(count),
                _ => return,
            },
        }
    }
}

/// How many messages of commands may be on their way to the connection.
const ON_THE_WAY_MAX: usize = 1;

/// Pass on what a command prints as it prints it and no faster than the client
/// takes it, as any SSH server does.
///
/// Data is sent only while there is room for all that is on its way. Once a
/// client closes a channel for which data waits for room, the library sends
/// nothing more on any channel of that connection.
async fn pass_on(
    output: &ChannelWriteHalf<Msg>,
    stream: Option<u32>,
    mut from: impl AsyncRead + Unpin,
) {
    let mut buffer = vec![0; 8 * 1024];
    while let Ok(count) = from.read(&mut buffer).await
        && count > 0
    {
        // One message of each stream, and those that are sent already.
        let room = (2 + 2 * ON_THE_WAY_MAX) * buffer.len();
        while output.writable_packet_size().await < room {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let data = buffer[..count].to_vec();
        let sent = match stream {
            None => output.data_bytes(data).await,
            Some(stream) => output.extended_data_bytes(stream, data).await,
        };
        if sent.is_err() {
            return;
        }
    }
}

/// Everything a new connection starts with.
struct Visitor {
    seen: Arc<Seen>,
    max_channels: usize,
    hold: Option<Arc<Notify>>,
    password: Arc<str>,
    reach: Arc<Reach>,
    home: std::path::PathBuf,
}

impl Visitor {
    fn connection(&self) -> Connection {
        self.seen.connections.fetch_add(1, Ordering::SeqCst);
        Connection {
            seen: Arc::clone(&self.seen),
            max_channels: self.max_channels,
            hold: self.hold.clone(),
            password: Arc::clone(&self.password),
            reach: Arc::clone(&self.reach),
            home: self.home.clone(),
            channels: HashMap::new(),
        }
    }
}

/// What every file holds that the server lets clients read.
pub(crate) const FILE: &[u8] = b"from the host";

/// A folder that has always more in it.
pub(crate) const ENDLESS: &str = "endless";

/// A folder that nobody may look into, wherever it is.
pub(crate) const CLOSED: &str = "closed";

/// The server's end of a client's file browser.
struct Files {
    listing: Listing,
    /// The folders of which the client has been told everything.
    told: HashSet<String>,
}

impl Files {
    fn attributes(is_folder: bool) -> sftp::FileAttributes {
        let mut attributes = sftp::FileAttributes::empty();
        attributes.size = Some(FILE.len() as u64);
        attributes.set_type(if is_folder {
            sftp::FileMode::DIR
        } else {
            sftp::FileMode::REG
        });
        attributes
    }
}

/// A path is the handle of what is there.
impl russh_sftp::server::Handler for Files {
    type Error = sftp::StatusCode;

    fn unimplemented(&self) -> Self::Error {
        sftp::StatusCode::OpUnsupported
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<sftp::Handle, Self::Error> {
        if path.ends_with(CLOSED) {
            return Err(sftp::StatusCode::PermissionDenied);
        }
        self.told.remove(&path);
        Ok(sftp::Handle { id, handle: path })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<sftp::Name, Self::Error> {
        let files = (self.listing)(&handle);
        if handle != ENDLESS && !self.told.insert(handle) {
            return Err(sftp::StatusCode::Eof);
        }
        let file = |(name, is_folder)| sftp::File::new(name, Self::attributes(is_folder));
        let files = files.into_iter().map(file).collect();
        Ok(sftp::Name { id, files })
    }

    async fn close(&mut self, id: u32, _handle: String) -> Result<sftp::Status, Self::Error> {
        Ok(sftp::Status {
            id,
            status_code: sftp::StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }

    async fn stat(&mut self, id: u32, _path: String) -> Result<sftp::Attrs, Self::Error> {
        let attrs = Self::attributes(false);
        Ok(sftp::Attrs { id, attrs })
    }

    async fn fstat(&mut self, id: u32, handle: String) -> Result<sftp::Attrs, Self::Error> {
        self.stat(id, handle).await
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        _flags: sftp::OpenFlags,
        _attributes: sftp::FileAttributes,
    ) -> Result<sftp::Handle, Self::Error> {
        let handle = filename;
        Ok(sftp::Handle { id, handle })
    }

    async fn read(
        &mut self,
        id: u32,
        _handle: String,
        offset: u64,
        _len: u32,
    ) -> Result<sftp::Data, Self::Error> {
        let rest = FILE.get(offset as usize..).filter(|rest| !rest.is_empty());
        let data = rest.ok_or(sftp::StatusCode::Eof)?.to_vec();
        Ok(sftp::Data { id, data })
    }
}

enum Kind {
    /// Opened, nothing asked of it yet.
    Fresh(Channel<Msg>),
    /// Asked for a terminal: echoes its input.
    Terminal,
    /// Runs a command; dropping `_stop` stops it. `input` takes what the
    /// client sends it, and dropping that says that there is no more.
    Command {
        _stop: oneshot::Sender<()>,
        input: Option<mpsc::UnboundedSender<Vec<u8>>>,
    },
}

struct Connection {
    seen: Arc<Seen>,
    max_channels: usize,
    hold: Option<Arc<Notify>>,
    password: Arc<str>,
    reach: Arc<Reach>,
    home: std::path::PathBuf,
    channels: HashMap<ChannelId, Kind>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.seen.connections.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Handler for Connection {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        if self.reach.keeps_waiting.load(Ordering::SeqCst) {
            self.reach.waiting.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }
        if password != &*self.password {
            return Ok(Auth::Reject {
                proceed_with_methods: None,
                partial_success: false,
            });
        }
        self.seen.logins.fetch_add(1, Ordering::SeqCst);
        Ok(Auth::Accept)
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        self.reach.calls.lock().await.push(session.handle());
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        _address: &str,
        _port: &mut u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        _port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let full = self.reach.full.load(Ordering::SeqCst);
        if full || self.channels.len() >= self.max_channels {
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
        self.channels.insert(channel.id(), Kind::Fresh(channel));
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
        if self.reach.has_no_terminal.load(Ordering::SeqCst) {
            return session.channel_failure(channel);
        }
        self.channels.insert(channel, Kind::Terminal);
        self.reach.terminals.lock().await.push(ServerTerminal {
            connection: session.handle(),
            channel,
        });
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
        if self.reach.runs_nothing.load(Ordering::SeqCst) {
            return session.channel_failure(channel);
        }
        let command = String::from_utf8_lossy(data).into_owned();
        self.seen.commands.lock().await.push(command.clone());
        session.channel_success(channel)?;
        if matches!(self.channels.get(&channel), Some(Kind::Terminal)) {
            return Ok(());
        }

        let (stop, stopped) = oneshot::channel();
        let (input, mut to_read) = mpsc::unbounded_channel::<Vec<u8>>();
        let kind = Kind::Command {
            _stop: stop,
            input: Some(input),
        };
        let Some(Kind::Fresh(fresh)) = self.channels.insert(channel, kind) else {
            return Ok(());
        };
        let (_input, output) = fresh.split();
        let handle = session.handle();
        let closes = self.max_channels == usize::MAX;
        let seen = Arc::clone(&self.seen);
        let home = self.home.clone();
        let stand_ins = self.reach.stand_ins.lock().await;
        let stand_in = stand_ins
            .iter()
            .rev()
            // A script travels in words that end anywhere.
            .find(|(needle, _)| command.replace("' '", "").contains(needle));
        let command = stand_in.map_or(command.clone(), |(_, script)| script.clone());
        drop(stand_ins);
        let login_shell = self.reach.login_shell.get().cloned();
        let login_shell = login_shell.unwrap_or_else(|| "/bin/sh".to_owned());
        tokio::spawn(async move {
            let run = async {
                let mut command = tokio::process::Command::new(login_shell)
                    .arg("-c")
                    .arg(&command)
                    .env("HOME", &home)
                    .env_remove("ZDOTDIR")
                    .env("TMUX_TMPDIR", &home)
                    .env_remove("TMUX")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()?;
                let mut stdin = command.stdin.take().expect("a pipe was asked for");
                tokio::spawn(async move {
                    while let Some(data) = to_read.recv().await
                        && stdin.write_all(&data).await.is_ok()
                    {}
                });
                let stdout = command.stdout.take().expect("a pipe was asked for");
                let stderr = command.stderr.take().expect("a pipe was asked for");
                tokio::join!(
                    pass_on(&output, None, stdout),
                    pass_on(&output, Some(1), stderr)
                );
                command.wait().await
            };
            tokio::select! {
                status = run => {
                    let Ok(status) = status else { return };
                    let code = status.code().unwrap_or(255);
                    let _ = handle.exit_status_request(channel, code as u32).await;
                    let _ = handle.eof(channel).await;
                    if closes {
                        let _ = handle.close(channel).await;
                    }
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

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let listing = self.reach.files.lock().await.clone();
        let (Some(listing), "sftp") = (listing, name) else {
            return session.channel_failure(channel);
        };
        let Some(Kind::Fresh(fresh)) = self.channels.remove(&channel) else {
            return session.channel_failure(channel);
        };
        session.channel_success(channel)?;
        let told = HashSet::new();
        russh_sftp::server::run(fresh.into_stream(), Files { listing, told }).await;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        match self.channels.get(&channel) {
            Some(Kind::Terminal) => {
                self.seen.typed.lock().await.extend_from_slice(data);
                session.data(channel, data.to_vec())?;
            }
            Some(Kind::Command {
                input: Some(input), ..
            }) => {
                let _ = input.send(data.to_vec());
            }
            _ => {}
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(Kind::Command { input, .. }) = self.channels.get_mut(&channel) {
            *input = None;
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
