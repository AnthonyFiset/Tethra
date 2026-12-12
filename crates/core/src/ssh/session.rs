//! Session manager: connect, authenticate, open PTY / exec / SFTP.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use russh::client::Handle;
use russh::keys::{PrivateKey, PrivateKeyWithHashAlg};
use russh::{Channel, ChannelMsg, Disconnect, Pty};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use super::agent_forward::{AgentForwardStatus, LocalAgentEndpoint};
use super::approval::{Action, AlwaysApprove, ApprovalGate};
use super::fingerprint::PresentedHostKey;
use super::handler::ClientHandler;
use super::sftp::SftpSession;
use crate::model::{AuthMaterial, Host, KnownHostKey, PtySize, SecretBytes, SecretString};
use crate::{Error, Result};

/// Lookup / update host records (including known-host keys after TOFU).
#[async_trait]
pub trait HostStore: Send + Sync {
    async fn get(&self, id: Uuid) -> Result<Host>;
    async fn set_known_host_key(&self, id: Uuid, key: KnownHostKey) -> Result<()>;
}

/// Resolve authentication material for a host.
#[async_trait]
pub trait AuthProvider: Send + Sync {
    async fn credentials_for(&self, host: &Host) -> Result<AuthMaterial>;
}

/// Decision for an unknown (first-seen) host key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyDecision {
    AcceptAndRemember,
    AcceptOnce,
    Reject,
}

/// Called only when no known key exists. Mismatch is always refused by the Handler.
#[async_trait]
pub trait HostKeyPolicy: Send + Sync {
    async fn decide(
        &self,
        host_id: Uuid,
        presented: &PresentedHostKey,
        known: Option<&KnownHostKey>,
    ) -> Result<HostKeyDecision>;
}

/// TOFU: auto-accept and remember the first key. Mismatches never reach here.
#[derive(Debug, Default, Clone, Copy)]
pub struct TofuHostKeyPolicy;

#[async_trait]
impl HostKeyPolicy for TofuHostKeyPolicy {
    async fn decide(
        &self,
        _host_id: Uuid,
        _presented: &PresentedHostKey,
        _known: Option<&KnownHostKey>,
    ) -> Result<HostKeyDecision> {
        Ok(HostKeyDecision::AcceptAndRemember)
    }
}

/// In-memory host map for the CLI harness and tests.
#[derive(Default)]
pub struct InMemoryHostStore {
    hosts: Mutex<HashMap<Uuid, Host>>,
}

impl InMemoryHostStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn insert(&self, host: Host) -> Uuid {
        let id = host.id;
        self.hosts.lock().await.insert(id, host);
        id
    }
}

#[async_trait]
impl HostStore for InMemoryHostStore {
    async fn get(&self, id: Uuid) -> Result<Host> {
        self.hosts
            .lock()
            .await
            .get(&id)
            .cloned()
            .ok_or(Error::HostNotFound(id))
    }

    async fn set_known_host_key(&self, id: Uuid, key: KnownHostKey) -> Result<()> {
        let mut guard = self.hosts.lock().await;
        let host = guard.get_mut(&id).ok_or(Error::HostNotFound(id))?;
        host.known_host_key = Some(key);
        Ok(())
    }
}

/// Fixed credentials for every host — CLI / tests.
pub struct StaticAuthProvider {
    kind: AuthKind,
}

enum AuthKind {
    Password(SecretString),
    PrivateKey {
        key: SecretBytes,
        passphrase: Option<SecretString>,
    },
}

impl StaticAuthProvider {
    pub fn password(password: impl Into<String>) -> Self {
        Self {
            kind: AuthKind::Password(SecretString::new(password)),
        }
    }

    pub fn private_key(key: impl Into<Vec<u8>>, passphrase: Option<String>) -> Self {
        Self {
            kind: AuthKind::PrivateKey {
                key: SecretBytes::new(key),
                passphrase: passphrase.map(SecretString::new),
            },
        }
    }
}

#[async_trait]
impl AuthProvider for StaticAuthProvider {
    async fn credentials_for(&self, _host: &Host) -> Result<AuthMaterial> {
        match &self.kind {
            AuthKind::Password(p) => Ok(AuthMaterial::Password {
                password: SecretString::new(p.expose()),
            }),
            AuthKind::PrivateKey { key, passphrase } => Ok(AuthMaterial::PrivateKey {
                key: SecretBytes::new(key.expose().to_vec()),
                passphrase: passphrase.as_ref().map(|p| SecretString::new(p.expose())),
            }),
        }
    }
}

/// Result of a structured (non-PTY) remote command.
#[derive(Debug, Clone)]
pub struct ExecResult {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: u32,
}

enum PtyCommand {
    Data(Vec<u8>),
    Resize(PtySize),
    Close,
}

/// Interactive PTY session handle.
pub struct PtyHandle {
    cmds: mpsc::Sender<PtyCommand>,
    reader: Option<tokio::task::JoinHandle<()>>,
    side: PtyExec,
    mux_session: Option<String>,
}

/// Runs commands beside a live PTY on the connection the PTY already uses: a
/// second channel, no new login.
///
/// It is cheap to clone and does not borrow the [`PtyHandle`] it came from, so
/// a caller that keeps its handles behind a lock can take one, release the
/// lock, and only then wait for the remote command. It keeps neither the
/// connection nor the PTY open: once the PTY has ended, every call fails.
#[derive(Clone)]
pub struct PtyExec {
    host_id: Uuid,
    gate: Arc<dyn ApprovalGate>,
    /// Weak: the PTY's reader task owns the connection and hands it to the
    /// pool when the PTY ends.
    session: Weak<Handle<ClientHandler>>,
    /// Weak: a clone of the sender would keep the PTY's command queue open
    /// after its handle is dropped, and the PTY would never be closed.
    pty: mpsc::WeakSender<PtyCommand>,
}

impl PtyExec {
    /// Run `command` without a terminal and collect what it prints. Gives up
    /// after `limit`, and before that on a command that has printed more than
    /// 16 MB. Only the channel this call opened is ever closed; the PTY and the
    /// connection are left as they are, whatever happens.
    pub async fn exec(&self, command: &str, limit: Duration) -> Result<ExecResult> {
        self.gate
            .approve(&Action::Exec {
                host_id: self.host_id,
                command: command.to_string(),
            })
            .await?;
        let pty_is_live = self.pty.upgrade().is_some_and(|pty| !pty.is_closed());
        if !pty_is_live {
            return Err(Error::ChannelClosed);
        }
        let Some(session) = self.session.upgrade() else {
            return Err(Error::SessionClosed);
        };
        exec_on(session, command, limit).await
    }
}

/// Result of [`SessionManager::open_pty`].
pub struct PtyOpenResult {
    pub handle: PtyHandle,
    pub output: mpsc::Receiver<Bytes>,
    pub agent_forward: AgentForwardStatus,
}

impl PtyHandle {
    pub async fn write(&mut self, data: &[u8]) -> Result<()> {
        self.cmds
            .send(PtyCommand::Data(data.to_vec()))
            .await
            .map_err(|_| Error::ChannelClosed)?;
        Ok(())
    }

    pub async fn resize(&mut self, size: PtySize) -> Result<()> {
        self.cmds
            .send(PtyCommand::Resize(size))
            .await
            .map_err(|_| Error::ChannelClosed)?;
        Ok(())
    }

    pub async fn close(mut self) -> Result<()> {
        let _ = self.cmds.send(PtyCommand::Close).await;
        if let Some(reader) = self.reader.take() {
            let _ = reader.await;
        }
        Ok(())
    }

    /// The tmux session this PTY was asked to run in, when it was opened by
    /// name. A host without tmux runs a plain shell under the same name.
    pub fn mux_session(&self) -> Option<&str> {
        self.mux_session.as_deref()
    }

    /// Something that runs commands beside this PTY and can be used after a
    /// borrow of the handle has ended. See [`PtyExec`].
    pub fn side_exec(&self) -> PtyExec {
        self.side.clone()
    }

    /// Run `command` without a terminal on the connection this PTY already
    /// uses. See [`PtyExec::exec`].
    pub async fn exec(&self, command: &str, limit: Duration) -> Result<ExecResult> {
        self.side.exec(command, limit).await
    }
}

/// Owns host/auth/policy/gate and opens SSH sessions.
///
/// Authenticated connections are pooled per host so a second tab / split
/// reuses the TCP+auth handshake (channel-open only).
pub struct SessionManager {
    hosts: Arc<dyn HostStore>,
    auth: Arc<dyn AuthProvider>,
    policy: Arc<dyn HostKeyPolicy>,
    gate: Arc<dyn ApprovalGate>,
    /// Idle authenticated sessions available for a new channel.
    pool: SessionPool,
}

/// Idle authenticated sessions per host, ready for a new channel.
type SessionPool = Arc<Mutex<HashMap<Uuid, Vec<Arc<Handle<ClientHandler>>>>>>;

const POOL_MAX_PER_HOST: usize = 2;

impl SessionManager {
    pub fn new(
        hosts: Arc<dyn HostStore>,
        auth: Arc<dyn AuthProvider>,
        policy: Arc<dyn HostKeyPolicy>,
        gate: Arc<dyn ApprovalGate>,
    ) -> Self {
        Self {
            hosts,
            auth,
            policy,
            gate,
            pool: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Convenience constructor with TOFU + always-approve.
    pub fn with_defaults(hosts: Arc<dyn HostStore>, auth: Arc<dyn AuthProvider>) -> Self {
        Self::new(
            hosts,
            auth,
            Arc::new(TofuHostKeyPolicy),
            Arc::new(AlwaysApprove),
        )
    }

    /// Interactive path. Raw bytes, ANSI intact.
    ///
    /// When the host's [`ShellIntegration`](crate::model::ShellIntegration) is
    /// `Auto`, starts a bash wrapper that emits OSC 133 / OSC 7. Falls back to
    /// a plain shell if the wrapper exec fails to start (caller still gets a
    /// usable PTY only when the remote accepts the command — exotic hosts can
    /// set `shell_integration: Disabled`).
    pub async fn open_pty(&self, host_id: Uuid, size: PtySize) -> Result<PtyOpenResult> {
        self.open_pty_named(host_id, size, None).await
    }

    /// Open a PTY whose remote shell runs inside a named tmux session
    /// (`tmux -L tethra new-session -A -s <name>`) so it survives app
    /// restarts and disconnects. Falls back to a plain shell when tmux is
    /// missing on the host.
    pub async fn open_pty_named(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: Option<&str>,
    ) -> Result<PtyOpenResult> {
        self.gate.approve(&Action::OpenPty { host_id }).await?;

        let host = self.hosts.get(host_id).await?;
        let integrate = host.shell_integration != crate::model::ShellIntegration::Disabled;

        let (agent_endpoint, agent_status) = if host.forward_agent {
            match LocalAgentEndpoint::detect() {
                Some(endpoint) => (Some(endpoint), AgentForwardStatus::Active),
                None => (
                    None,
                    AgentForwardStatus::Unavailable {
                        hint: LocalAgentEndpoint::unavailable_hint(),
                    },
                ),
            }
        } else {
            (None, AgentForwardStatus::Off)
        };

        let session = self.checkout(host_id, agent_endpoint.clone()).await?;
        let channel = match session.channel_open_session().await {
            Ok(ch) => ch,
            Err(err) => {
                tracing::warn!(%err, "pooled SSH channel_open failed; reconnecting");
                let session = Arc::new(self.connect(host_id, agent_endpoint.clone()).await?);
                let ch = session.channel_open_session().await?;
                return self
                    .finish_pty(
                        host_id,
                        session,
                        ch,
                        size,
                        integrate,
                        agent_endpoint.is_some(),
                        agent_status,
                        mux_session,
                    )
                    .await;
            }
        };

        self.finish_pty(
            host_id,
            session,
            channel,
            size,
            integrate,
            agent_endpoint.is_some(),
            agent_status,
            mux_session,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_pty(
        &self,
        host_id: Uuid,
        session: Arc<Handle<ClientHandler>>,
        channel: Channel<russh::client::Msg>,
        size: PtySize,
        integrate: bool,
        want_agent: bool,
        agent_status: AgentForwardStatus,
        mux_session: Option<&str>,
    ) -> Result<PtyOpenResult> {
        if want_agent && let Err(err) = channel.agent_forward(true).await {
            tracing::warn!(%err, "auth-agent-req@openssh.com failed");
        }

        channel
            .request_pty(
                false,
                "xterm-256color",
                size.cols,
                size.rows,
                size.pixel_width,
                size.pixel_height,
                &pty_modes(),
            )
            .await?;

        if integrate {
            let wrapper = match mux_session {
                Some(name) => crate::terminal::ssh_persistent_wrapper_command(name),
                None => crate::terminal::ssh_default_wrapper_command(),
            };
            channel.exec(true, wrapper.as_str()).await?;
        } else if let Some(name) = mux_session {
            let cmd = crate::terminal::ssh_persistent_plain_command(name);
            channel.exec(true, cmd.as_str()).await?;
        } else {
            channel.request_shell(true).await?;
        }

        let (cmd_tx, mut cmd_rx) = mpsc::channel::<PtyCommand>(32);
        let (out_tx, out_rx) = mpsc::channel::<Bytes>(256);
        let pool = Arc::clone(&self.pool);
        let side = PtyExec {
            host_id,
            gate: Arc::clone(&self.gate),
            session: Arc::downgrade(&session),
            pty: cmd_tx.downgrade(),
        };

        let reader = tokio::spawn(async move {
            // Handle stays alive (Arc) while the channel runs — do not disconnect
            // on PTY end so the next tab can open another channel (warm reuse).
            run_pty_loop(channel, &mut cmd_rx, out_tx).await;
            tracing::info!(%host_id, closed = session.is_closed(), "PTY channel ended — pool checkin");
            SessionManager::checkin(pool.as_ref(), host_id, session).await;
        });

        Ok(PtyOpenResult {
            handle: PtyHandle {
                cmds: cmd_tx,
                reader: Some(reader),
                side,
                mux_session: mux_session.map(str::to_owned),
            },
            output: out_rx,
            agent_forward: agent_status,
        })
    }

    /// Take an idle pooled connection or open a new one.
    async fn checkout(
        &self,
        host_id: Uuid,
        agent: Option<LocalAgentEndpoint>,
    ) -> Result<Arc<Handle<ClientHandler>>> {
        {
            let mut guard = self.pool.lock().await;
            if let Some(list) = guard.get_mut(&host_id) {
                while let Some(handle) = list.pop() {
                    if !handle.is_closed() {
                        tracing::info!(%host_id, "SSH pool hit (warm channel)");
                        return Ok(handle);
                    }
                }
            }
        }
        tracing::info!(%host_id, "SSH pool miss — fresh connect");
        Ok(Arc::new(self.connect(host_id, agent).await?))
    }

    async fn checkin(
        pool: &Mutex<HashMap<Uuid, Vec<Arc<Handle<ClientHandler>>>>>,
        host_id: Uuid,
        session: Arc<Handle<ClientHandler>>,
    ) {
        if session.is_closed() {
            tracing::info!(%host_id, "SSH pool checkin skipped (session closed)");
            return;
        }
        let mut guard = pool.lock().await;
        let list = guard.entry(host_id).or_default();
        if list.len() >= POOL_MAX_PER_HOST {
            // Dropping the Arc may disconnect when last ref goes away.
            return;
        }
        tracing::info!(%host_id, "SSH pool checkin");
        list.push(session);
    }

    /// Drop pooled connections for a host (vault lock / host delete).
    pub async fn drain_pool(&self, host_id: Option<Uuid>) {
        let mut guard = self.pool.lock().await;
        let drain: Vec<(Uuid, Vec<Arc<Handle<ClientHandler>>>)> = if let Some(id) = host_id {
            guard.remove(&id).map(|v| vec![(id, v)]).unwrap_or_default()
        } else {
            guard.drain().collect()
        };
        drop(guard);
        for (_, handles) in drain {
            for session in handles {
                let _ = session
                    .disconnect(Disconnect::ByApplication, "", "en")
                    .await;
            }
        }
    }

    /// Structured path. No PTY, parseable stdout/stderr/exit.
    pub async fn exec(&self, host_id: Uuid, cmd: &str) -> Result<ExecResult> {
        self.exec_with_input(host_id, cmd, &[]).await
    }

    /// [`exec`](Self::exec) for a command that reads `input`. Everybody on the
    /// host can see what a command is called with; nobody sees its input.
    pub async fn exec_with_input(
        &self,
        host_id: Uuid,
        cmd: &str,
        input: &[u8],
    ) -> Result<ExecResult> {
        self.gate
            .approve(&Action::Exec {
                host_id,
                command: cmd.to_string(),
            })
            .await?;

        let session = self.connect(host_id, None).await?;
        let mut channel = session.channel_open_session().await?;
        channel.exec(true, cmd).await?;
        if !input.is_empty() {
            channel.data(input).await?;
            channel.eof().await?;
        }
        let result = collect_exec(&mut channel, usize::MAX).await;

        let _ = session
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;

        result
    }

    pub async fn sftp(&self, host_id: Uuid) -> Result<SftpSession> {
        self.gate.approve(&Action::Sftp { host_id }).await?;
        let session = self.connect(host_id, None).await?;
        let channel = session.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        SftpSession::new(session, channel).await
    }

    async fn connect(
        &self,
        host_id: Uuid,
        agent: Option<LocalAgentEndpoint>,
    ) -> Result<Handle<ClientHandler>> {
        let host = self.hosts.get(host_id).await?;
        let auth = self.auth.credentials_for(&host).await?;

        let accepted = Arc::new(Mutex::new(None));
        let handler = ClientHandler {
            host_id,
            known: host.known_host_key.clone(),
            policy: Arc::clone(&self.policy),
            accepted: Arc::clone(&accepted),
            agent,
        };

        let config = russh::client::Config {
            inactivity_timeout: Some(Duration::from_secs(300)),
            keepalive_interval: Some(Duration::from_secs(30)),
            ..Default::default()
        };

        let mut session = russh::client::connect(
            Arc::new(config),
            (host.hostname.as_str(), host.port),
            handler,
        )
        .await?;

        if let Some(key) = accepted.lock().await.take() {
            self.hosts.set_known_host_key(host_id, key).await?;
        }

        let ok = match &auth {
            AuthMaterial::Password { password } => session
                .authenticate_password(host.username.clone(), password.expose())
                .await?
                .success(),
            AuthMaterial::PrivateKey { key, passphrase } => {
                let key_pair = load_private_key(key, passphrase.as_ref())?;
                let hash = session.best_supported_rsa_hash().await?.flatten();
                session
                    .authenticate_publickey(
                        host.username.clone(),
                        PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash),
                    )
                    .await?
                    .success()
            }
            AuthMaterial::DefaultKeys => {
                authenticate_with_default_keys(&mut session, &host.username).await?
            }
        };

        if !ok {
            return Err(Error::AuthenticationFailed);
        }

        Ok(session)
    }
}

/// Try the machine's default SSH keys (~/.ssh/id_*) in order — for servers
/// that already trust this machine. Encrypted keys are skipped (import those
/// as vault identities instead). Returns whether any key authenticated.
pub(crate) async fn authenticate_with_default_keys<H>(
    session: &mut russh::client::Handle<H>,
    username: &str,
) -> Result<bool>
where
    H: russh::client::Handler,
    crate::Error: From<<H as russh::client::Handler>::Error>,
{
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| {
            Error::InvalidKey("no home directory to look for default SSH keys".into())
        })?;
    let mut tried_any = false;
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        let path = home.join(".ssh").join(name);
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let Ok(key_pair) = load_private_key(&SecretBytes::new(bytes), None) else {
            continue;
        };
        tried_any = true;
        let hash = session.best_supported_rsa_hash().await?.flatten();
        let ok = session
            .authenticate_publickey(
                username.to_string(),
                PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash),
            )
            .await?
            .success();
        if ok {
            return Ok(true);
        }
    }
    if !tried_any {
        return Err(Error::InvalidKey(
            "no usable default key in ~/.ssh (id_ed25519 / id_ecdsa / id_rsa) — \
add one, or attach a key or password to this host"
                .into(),
        ));
    }
    Ok(false)
}

fn pty_modes() -> [(Pty, u32); 7] {
    [
        (Pty::ECHO, 1),
        (Pty::ICANON, 1),
        (Pty::ISIG, 1),
        (Pty::ICRNL, 1),
        (Pty::OPOST, 1),
        (Pty::ONLCR, 1),
        (Pty::CS8, 1),
    ]
}

/// The most a command beside a terminal may print. It answers a question of
/// the app's, a few thousand rows of history at the longest, and the answer is
/// held in memory, so a host that never stops printing is cut off.
const SIDE_ANSWER_MAX: usize = 16 << 20;

/// Read what a remote command prints until its channel ends, or until it has
/// printed more than `most` bytes, which is an error.
async fn collect_exec(
    channel: &mut Channel<russh::client::Msg>,
    most: usize,
) -> Result<ExecResult> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;

    loop {
        if stdout.len() + stderr.len() > most {
            return Err(Error::Ssh("remote command printed too much".into()));
        }
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => stdout.extend_from_slice(&data),
            Some(ChannelMsg::ExtendedData { data, .. }) => stderr.extend_from_slice(&data),
            Some(ChannelMsg::ExitStatus { exit_status }) => {
                exit_code = Some(exit_status);
                // Keep draining until EOF so we don't miss trailing data.
            }
            Some(ChannelMsg::Eof) if exit_code.is_some() => break,
            Some(ChannelMsg::Eof) => {}
            None => break,
            _ => {}
        }
    }

    Ok(ExecResult {
        stdout,
        stderr,
        exit_code: exit_code
            .ok_or_else(|| Error::Ssh("remote command sent no exit status".into()))?,
    })
}

/// Run `command` on a channel of its own on `session`, for at most `limit`.
/// One that prints more than [`SIDE_ANSWER_MAX`] fails before that.
///
/// A server allows only so many channels on a connection, so each one opened
/// here has to be closed, also one the server grants only after the caller has
/// given up. That can take as long as the server and the connection please.
/// The channel therefore belongs to a task of its own, and the caller waits
/// for the task's answer and for nothing else.
async fn exec_on(
    session: Arc<Handle<ClientHandler>>,
    command: &str,
    limit: Duration,
) -> Result<ExecResult> {
    let command = command.to_owned();
    let (mut caller, answer) = oneshot::channel();
    tokio::spawn(async move {
        let mut channel = match session.channel_open_session().await {
            Ok(channel) => channel,
            Err(refused) => {
                let _ = caller.send(Err(refused.into()));
                return;
            }
        };
        let outcome = tokio::select! {
            biased;
            () = caller.closed() => None,
            outcome = async {
                channel.exec(true, command).await?;
                collect_exec(&mut channel, SIDE_ANSWER_MAX).await
            } => Some(outcome),
        };
        if let Some(outcome) = outcome {
            let _ = caller.send(outcome);
        }
        // Nobody reads the output any more. Should the server go on sending,
        // the connection must not wait for a reader. Closing a channel the
        // server has closed already does nothing.
        let (output, channel) = channel.split();
        drop(output);
        let _ = channel.close().await;
    });
    match tokio::time::timeout(limit, answer).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_gone)) => Err(Error::SessionClosed),
        Err(_elapsed) => Err(Error::Ssh("remote command timed out".into())),
    }
}

async fn run_pty_loop(
    mut channel: Channel<russh::client::Msg>,
    cmd_rx: &mut mpsc::Receiver<PtyCommand>,
    out_tx: mpsc::Sender<Bytes>,
) {
    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(PtyCommand::Data(data)) => {
                        if channel.data(&data[..]).await.is_err() {
                            break;
                        }
                    }
                    Some(PtyCommand::Resize(size)) => {
                        let _ = channel
                            .window_change(
                                size.cols,
                                size.rows,
                                size.pixel_width,
                                size.pixel_height,
                            )
                            .await;
                    }
                    Some(PtyCommand::Close) | None => {
                        let _ = channel.eof().await;
                        let _ = channel.close().await;
                        break;
                    }
                }
            }
            msg = channel.wait() => {
                match msg {
                    Some(ChannelMsg::Data { data }) => {
                        if out_tx.send(Bytes::copy_from_slice(&data)).await.is_err() {
                            break;
                        }
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        let _ = out_tx.send(Bytes::copy_from_slice(&data)).await;
                    }
                    Some(ChannelMsg::Eof) | None => break,
                    _ => {}
                }
            }
        }
    }
}

pub(crate) fn load_private_key(
    key: &SecretBytes,
    passphrase: Option<&SecretString>,
) -> Result<PrivateKey> {
    parse_private_key_bytes(key.expose(), passphrase.map(SecretString::expose))
}

/// Parse OpenSSH or PEM (RSA/PKCS#8) private key bytes. Used by connect and import.
pub fn parse_private_key_bytes(key_bytes: &[u8], passphrase: Option<&str>) -> Result<PrivateKey> {
    let text = std::str::from_utf8(key_bytes).map_err(|_| {
        Error::InvalidKey("private key is not UTF-8 text (expected OpenSSH or PEM)".into())
    })?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(Error::InvalidKey("private key file is empty".into()));
    }

    match russh::keys::decode_secret_key(trimmed, passphrase) {
        Ok(key) => Ok(key),
        Err(err) => {
            let hint = if trimmed.contains("BEGIN OPENSSH PRIVATE KEY") {
                "OpenSSH private key"
            } else if trimmed.contains("BEGIN RSA PRIVATE KEY") {
                "PEM RSA private key"
            } else if trimmed.contains("BEGIN ENCRYPTED PRIVATE KEY") {
                "encrypted PKCS#8 private key"
            } else if trimmed.contains("BEGIN PRIVATE KEY") {
                "PKCS#8 private key"
            } else if trimmed.contains("BEGIN EC PRIVATE KEY") {
                "PEM EC private key"
            } else if trimmed.contains("PuTTY-User-Key-File") {
                "PuTTY PPK private key"
            } else {
                "unrecognized private key format"
            };
            let needs_pass = passphrase.is_none()
                && (trimmed.contains("ENCRYPTED")
                    || trimmed.contains("Proc-Type: 4,ENCRYPTED")
                    || err.to_string().to_lowercase().contains("password")
                    || err.to_string().to_lowercase().contains("passphrase")
                    || err.to_string().to_lowercase().contains("encrypted"));
            if needs_pass {
                return Err(Error::InvalidKey(
                    "private key is encrypted; passphrase required".into(),
                ));
            }
            Err(Error::InvalidKey(format!("could not read {hint}: {err}")))
        }
    }
}

/// True when the key material looks encrypted and needs a passphrase.
pub fn private_key_appears_encrypted(key_bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(key_bytes) else {
        return false;
    };
    let upper = text.to_ascii_uppercase();
    upper.contains("ENCRYPTED") || upper.contains("PROC-TYPE: 4,ENCRYPTED")
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::super::AlwaysApprove;
    use super::super::test_server::TestServer;
    use super::*;

    const LIMIT: Duration = Duration::from_secs(10);

    async fn open(manager: &SessionManager, host_id: Uuid, name: Option<&str>) -> PtyOpenResult {
        manager
            .open_pty_named(host_id, PtySize::new(80, 24), name)
            .await
            .expect("open a terminal")
    }

    /// The test server's terminal echoes: what goes in comes back.
    async fn terminal_still_echoes(pty: &mut PtyOpenResult, text: &[u8]) {
        pty.handle.write(text).await.expect("write to the terminal");
        let mut seen = Vec::new();
        while seen.len() < text.len() {
            let chunk = tokio::time::timeout(LIMIT, pty.output.recv())
                .await
                .expect("the terminal answers in time")
                .expect("the terminal is open");
            seen.extend_from_slice(&chunk);
        }
        assert_eq!(seen, text);
    }

    #[tokio::test]
    async fn a_command_beside_a_terminal_runs_on_the_terminals_connection() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, Some("tethra-ab12cd34")).await;

        let result = pty
            .handle
            .exec("printf out; printf err >&2; exit 7", LIMIT)
            .await
            .expect("the command runs");

        assert_eq!(result.stdout, b"out");
        assert_eq!(result.stderr, b"err");
        assert_eq!(result.exit_code, 7);
        // One login carried both: the terminal's channel and the command's.
        assert_eq!(server.seen().logins(), 1);
        assert_eq!(server.seen().channels(), 2);
        terminal_still_echoes(&mut pty, b"still here").await;
    }

    /// The test server runs commands on this machine, so it must not do that
    /// for whoever finds its port.
    #[tokio::test]
    async fn the_test_server_lets_in_only_the_clients_it_made() {
        let server = TestServer::start().await;
        let (stranger, host_id) = server.stranger().await;

        let refused = stranger
            .open_pty_named(host_id, PtySize::new(80, 24), None)
            .await;
        assert!(refused.is_err(), "a guessed password opened a terminal");
        let refused = stranger.exec(host_id, "echo in").await;
        assert!(refused.is_err(), "a guessed password ran a command");

        assert_eq!(server.seen().logins(), 0);
        assert_eq!(server.seen().channels(), 0);
        assert!(server.seen().commands().await.is_empty());
    }

    #[tokio::test]
    async fn a_terminal_remembers_the_tmux_session_it_was_opened_in() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;

        let named = open(&manager, host_id, Some("tethra-ab12cd34")).await;
        assert_eq!(named.handle.mux_session(), Some("tethra-ab12cd34"));
        // The name the handle reports is the one the host was asked for.
        let asked = Instant::now();
        let wrapper = loop {
            if let Some(first) = server.seen().commands().await.into_iter().next() {
                break first;
            }
            assert!(asked.elapsed() < LIMIT, "the server saw no command");
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        // In the form a command travels in: see `stage0_encode`.
        let script = wrapper.replace("' '", "");
        assert!(script.contains(r"new-session -A -s \047tethra-ab12cd34\047"));

        let plain = open(&manager, host_id, None).await;
        assert_eq!(plain.handle.mux_session(), None);
    }

    #[tokio::test]
    async fn a_command_that_overruns_its_limit_is_dropped_and_nothing_else_is() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;

        let started = Instant::now();
        let outcome = pty
            .handle
            .exec("sleep 30", Duration::from_millis(300))
            .await;

        let Err(Error::Ssh(message)) = outcome else {
            panic!("a command that never ends must fail, got {outcome:?}");
        };
        assert_eq!(message, "remote command timed out");
        assert!(started.elapsed() < Duration::from_secs(5));
        // The server was told to let go of the command's channel.
        let told = Instant::now();
        while server.seen().cut_short() == 0 {
            assert!(told.elapsed() < LIMIT, "the channel was never closed");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // The terminal and the connection are untouched.
        terminal_still_echoes(&mut pty, b"after the limit").await;
        let again = pty.handle.exec("echo again", LIMIT).await.expect("runs");
        assert_eq!(again.stdout, b"again\n");
        assert_eq!(server.seen().logins(), 1);
    }

    /// A host whose start-up file prints in a loop, or one that means harm,
    /// sends as much as the link carries until the limit is up. The answer is
    /// held in memory, so there is an end to how much of it is taken.
    #[tokio::test]
    async fn a_command_that_never_stops_printing_is_dropped_before_its_limit() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;

        for endless in ["yes out", "yes err >&2"] {
            let dropped = server.seen().cut_short();
            let outcome = pty.handle.exec(endless, LIMIT).await;

            let Err(Error::Ssh(message)) = outcome else {
                panic!("`{endless}` has no end, got an answer");
            };
            assert_eq!(message, "remote command printed too much", "{endless}");
            let told = Instant::now();
            while server.seen().cut_short() == dropped {
                assert!(told.elapsed() < LIMIT, "the channel was never closed");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        terminal_still_echoes(&mut pty, b"after the flood").await;

        // A long answer that does end comes back whole.
        let long = "head -c 8388608 /dev/zero";
        let answer = pty.handle.exec(long, LIMIT).await.expect("runs");
        assert_eq!(answer.stdout.len(), 8 << 20);
        assert_eq!(server.seen().logins(), 1);
    }

    /// A host under load, or at the end of a link that has only just come back,
    /// may open the channel after the caller has given up. Nobody waits for
    /// that channel any more, and left open it would hold one of the few places
    /// a server has for them until the connection ends.
    #[tokio::test]
    async fn a_channel_that_opens_after_the_limit_is_closed_unused() {
        let server = TestServer::start_slow().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;

        let outcome = pty
            .handle
            .exec("echo late", Duration::from_millis(100))
            .await;

        let Err(Error::Ssh(message)) = outcome else {
            panic!("the server has not opened a channel yet, got {outcome:?}");
        };
        assert_eq!(message, "remote command timed out");
        assert_eq!(server.seen().channels(), 1);
        server.open_one_more();
        let told = Instant::now();
        while server.seen().closed_channels() == 0 {
            assert!(
                told.elapsed() < LIMIT,
                "the server opened {} channels and none was closed",
                server.seen().channels()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(server.seen().channels(), 2);
        // The terminal's own command is the only one that ever ran.
        assert_eq!(server.seen().commands().await.len(), 1);
        terminal_still_echoes(&mut pty, b"still here").await;
        assert_eq!(server.seen().logins(), 1);
    }

    /// Output that nobody takes in fills every buffer up to the connection, and
    /// then nothing more can be sent on it, not even word that a channel is
    /// done with. Whoever asked still gets an answer in time.
    #[tokio::test]
    async fn the_limit_holds_on_a_connection_that_has_stalled() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;
        let side = pty.handle.side_exec();
        let asked =
            tokio::spawn(async move { side.exec("sleep 30", Duration::from_secs(1)).await });
        let started = Instant::now();
        while server.seen().commands().await.len() < 2 {
            assert!(started.elapsed() < LIMIT, "the command never ran");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // The terminal echoes all of this, and its output is never read.
        pty.handle
            .write(&vec![b'x'; 16 << 20])
            .await
            .expect("write to the terminal");

        let outcome = tokio::time::timeout(LIMIT, asked)
            .await
            .expect("the caller is still waiting, long after its limit")
            .expect("the call ended by itself");
        let Err(Error::Ssh(message)) = outcome else {
            panic!("the command cannot have ended, got {outcome:?}");
        };
        assert_eq!(message, "remote command timed out");
    }

    #[tokio::test]
    async fn no_command_runs_beside_a_terminal_that_has_ended() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let pty = open(&manager, host_id, None).await;
        let side = pty.handle.side_exec();
        side.exec("true", LIMIT)
            .await
            .expect("runs while it is open");

        // Closing the terminal hands its connection to the pool, still open.
        pty.handle.close().await.expect("close");
        let channels = server.seen().channels();

        let outcome = side.exec("echo late", LIMIT).await;
        assert!(matches!(outcome, Err(Error::ChannelClosed)), "{outcome:?}");
        assert_eq!(server.seen().channels(), channels);
        assert!(
            !server
                .seen()
                .commands()
                .await
                .contains(&"echo late".to_string())
        );
    }

    #[tokio::test]
    async fn a_holder_of_the_side_channel_does_not_keep_the_terminal_open() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;
        let side = pty.handle.side_exec();

        // Dropping the handle, with no call to close, must still end the
        // terminal: its output stream finishes.
        drop(pty.handle);
        let end =
            tokio::time::timeout(LIMIT, async { while pty.output.recv().await.is_some() {} }).await;
        assert!(end.is_ok(), "the terminal outlived its handle");
        drop(side);
    }

    #[tokio::test]
    async fn the_approval_gate_is_asked_before_a_command_beside_a_terminal() {
        /// Lets terminals open and turns every command down.
        struct NoCommands;

        #[async_trait]
        impl ApprovalGate for NoCommands {
            async fn approve(&self, action: &Action) -> Result<()> {
                match action {
                    Action::Exec { .. } => Err(Error::ApprovalDenied),
                    _ => AlwaysApprove.approve(action).await,
                }
            }
        }

        let server = TestServer::start().await;
        let (manager, host_id) = server.client_with_gate(Arc::new(NoCommands)).await;
        let pty = open(&manager, host_id, None).await;

        let outcome = pty.handle.exec("echo denied", LIMIT).await;

        assert!(matches!(outcome, Err(Error::ApprovalDenied)), "{outcome:?}");
        assert_eq!(server.seen().channels(), 1);
    }

    #[tokio::test]
    async fn a_server_that_allows_one_channel_refuses_the_command_and_keeps_the_terminal() {
        let server = TestServer::start_limited(1).await;
        let (manager, host_id) = server.client().await;
        let mut pty = open(&manager, host_id, None).await;

        let outcome = pty.handle.exec("echo refused", LIMIT).await;

        assert!(matches!(outcome, Err(Error::Ssh(_))), "{outcome:?}");
        assert_eq!(server.seen().refused_channels(), 1);
        terminal_still_echoes(&mut pty, b"one channel").await;
        assert_eq!(server.seen().logins(), 1);
    }
}
