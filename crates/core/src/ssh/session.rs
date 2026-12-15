//! Session manager: connect, authenticate, open PTY / exec / SFTP.

use std::collections::HashMap;
use std::convert::Infallible;
use std::future::poll_fn;
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::task::Poll;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use platform::PtyEnd;
use russh::keys::{PrivateKey, PrivateKeyWithHashAlg};
use russh::{Channel, ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Pty, Sig};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{Mutex, OwnedSemaphorePermit, mpsc, oneshot};
use tokio::task::JoinSet;
use uuid::Uuid;

use super::agent_forward::{AgentForwardStatus, LocalAgentEndpoint};
use super::approval::{Action, AlwaysApprove, ApprovalGate};
use super::fingerprint::PresentedHostKey;
use super::handler::ClientHandler;
use super::links::{
    ANSWER_LIMIT, Asking, Door, Link, Links, Tried, UnlockedTime, VaultLock, call, let_in,
};
use super::mux_client::{ClientInOutput, MuxClient, TELL_CLIENT};
use super::sftp::SftpSession;
use crate::model::{AuthMaterial, Host, KnownHostKey, PtySize, SecretBytes, SecretString};
use crate::terminal::{SessionSecret, fill_mark_key, is_start_dir, with_start_dir};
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
}

/// The app wants a terminal to end. It does not wait in line behind the
/// commands: those may be stuck behind a host that takes nothing in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stop {
    /// It is not needed any more.
    Close,
    /// Its connection is dead.
    GiveUp,
}

/// Interactive PTY session handle.
pub struct PtyHandle {
    cmds: mpsc::Sender<PtyCommand>,
    /// Letting go of it ends the terminal as well.
    stop: mpsc::Sender<Stop>,
    reader: tokio::task::JoinHandle<()>,
    side: PtyExec,
    /// Set while the app has no room for more output.
    behind: Arc<AtomicBool>,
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
    vault: VaultLock,
    /// Weak: the PTY's reader task owns the connection and leaves it to the
    /// next one when the PTY ends.
    link: Weak<Link>,
    /// Weak: a clone of the sender would keep the PTY's command queue open
    /// after its handle is dropped, and the PTY would never be closed.
    pty: mpsc::WeakSender<PtyCommand>,
    client: Arc<OnceLock<MuxClient>>,
}

impl PtyExec {
    /// The tmux client at the host that the terminal is, or was. The host says it
    /// before anything else; until then, and without tmux, there is none.
    pub fn client(&self) -> Option<MuxClient> {
        self.client.get().copied()
    }

    /// Run `command` without a terminal and collect what it prints. Gives up
    /// after `limit`, and before that on a command that has printed more than
    /// 16 MB. Only the channel this call opened is ever closed; the PTY and the
    /// connection are left as they are, whatever happens.
    ///
    /// While the vault is locked every call fails, and so does one that is
    /// under way when it gets locked.
    pub async fn exec(&self, command: &str, limit: Duration) -> Result<ExecResult> {
        let run = async {
            self.gate
                .approve(&Action::Exec {
                    host_id: self.host_id,
                    command: command.to_string(),
                })
                .await?;
            let started = Instant::now();
            let pty_is_live = self.pty.upgrade().is_some_and(|pty| !pty.is_closed());
            if !pty_is_live {
                return Err(Error::ChannelClosed);
            }
            let Some(link) = self.link.upgrade() else {
                return Err(Error::SessionClosed);
            };
            let place = tokio::time::timeout(limit, link.next_place()).await;
            let place = place.map_err(|_elapsed| timed_out())??;
            let left = limit.saturating_sub(started.elapsed());
            exec_on(link, place, command, &[], left, left)
                .await
                .map_err(Error::from)?
        };
        self.vault.unless_set(run).await
    }
}

/// Finds out whether a terminal's connection still works. Like [`PtyExec`] it
/// can be used after a borrow of the [`PtyHandle`] has ended, and keeps
/// nothing open. See [`SessionManager::probe`].
#[derive(Clone)]
pub struct PtyProbe {
    host_id: Uuid,
    link: Weak<Link>,
    stop: mpsc::WeakSender<Stop>,
    behind: Arc<AtomicBool>,
    mux_session: Option<String>,
}

/// What [`SessionManager::probe`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeAnswer {
    /// The connection works.
    Alive,
    /// Nobody can tell now. The terminal is as it was.
    Unknown,
    /// The terminal has ended, now or before, and its [`PtyOpenResult::end`]
    /// says how.
    Ended,
}

/// Result of [`SessionManager::open_pty`].
pub struct PtyOpenResult {
    pub handle: PtyHandle,
    pub output: mpsc::Receiver<Bytes>,
    pub agent_forward: AgentForwardStatus,
    /// What the shell can sign its marks with, if the command that starts it
    /// had a place for that. A tmux session that was there before has a
    /// secret of its own, or none, and never sees this one.
    pub secret: Option<SessionSecret>,
    /// Why the terminal ended: sent once, after `output` has ended.
    pub end: oneshot::Receiver<PtyEnd>,
}

impl PtyHandle {
    /// Type `data` into the terminal. It goes into a queue, and this waits for
    /// nothing but room there: whoever gives up on it has sent nothing.
    pub async fn write(&mut self, data: &[u8]) -> Result<()> {
        self.cmds
            .send(PtyCommand::Data(data.to_vec()))
            .await
            .map_err(|_| Error::ChannelClosed)?;
        Ok(())
    }

    /// Give the terminal a new size, in line with what is typed. It waits as
    /// [`PtyHandle::write`] does.
    pub async fn resize(&mut self, size: PtySize) -> Result<()> {
        self.cmds
            .send(PtyCommand::Resize(size))
            .await
            .map_err(|_| Error::ChannelClosed)?;
        Ok(())
    }

    /// End the terminal. What was written before still goes out if the host
    /// takes it in at once; a host or a connection that takes nothing holds
    /// the close up for about a second and no longer.
    pub async fn close(self) -> Result<()> {
        drop(self.cmds);
        let _ = self.stop.try_send(Stop::Close);
        let _ = self.reader.await;
        Ok(())
    }

    /// Whether there is still a terminal at the other end.
    pub fn is_open(&self) -> bool {
        !self.cmds.is_closed()
    }

    /// The tmux session this PTY was asked to run in, when it was opened by
    /// name. A host without tmux runs a plain shell under the same name.
    pub fn mux_session(&self) -> Option<&str> {
        self.mux_session.as_deref()
    }

    /// See [`PtyExec::client`].
    pub fn client(&self) -> Option<MuxClient> {
        self.side.client()
    }

    /// Something that runs commands beside this PTY and can be used after a
    /// borrow of the handle has ended. See [`PtyExec`].
    pub fn side_exec(&self) -> PtyExec {
        self.side.clone()
    }

    /// Something that tells whether this PTY's connection still works. See
    /// [`SessionManager::probe`].
    pub fn probe(&self) -> PtyProbe {
        PtyProbe {
            host_id: self.side.host_id,
            link: self.side.link.clone(),
            stop: self.stop.downgrade(),
            behind: Arc::clone(&self.behind),
            mux_session: self.mux_session.clone(),
        }
    }

    /// Run `command` without a terminal on the connection this PTY already
    /// uses. See [`PtyExec::exec`].
    pub async fn exec(&self, command: &str, limit: Duration) -> Result<ExecResult> {
        self.side.exec(command, limit).await
    }
}

/// How long a command may take when the caller does not say.
const EXEC_LIMIT: Duration = Duration::from_secs(120);

/// How much longer a silent connection is given when the shell on it would end
/// with it. The network may have been away for a while, and it takes a
/// connection up to as long again to come back to life.
const LAST_LIMIT: Duration = Duration::from_secs(15);

/// How long a host may take to let us in anew before it counts as out of
/// reach.
const REACH_LIMIT: Duration = Duration::from_secs(10);

/// How much longer it may take to connect to a new host: a person is asked
/// whether it is the right one.
const PERSON_LIMIT: Duration = Duration::from_secs(120);

/// The time a command has. It starts over when a person has been asked.
struct Clock {
    limit: Duration,
    started: Instant,
}

impl Clock {
    fn start(limit: Duration) -> Self {
        let started = Instant::now();
        Self { limit, started }
    }

    fn left(&self) -> Duration {
        self.limit.saturating_sub(self.started.elapsed())
    }

    /// Wait for a connection to `host`, made by the command or by another.
    async fn while_connecting<T>(
        &mut self,
        host: &Host,
        work: impl Future<Output = T>,
    ) -> Result<T> {
        let is_new = host.known_host_key.is_none();
        let person = if is_new { PERSON_LIMIT } else { Duration::ZERO };
        let done = tokio::time::timeout(self.left() + person, work).await;
        if is_new {
            self.started = Instant::now();
        }
        done.map_err(|_elapsed| timed_out())
    }
}

/// The command that attaches to a tmux session and leaves it as it is. `-u`:
/// the app's terminal is UTF-8 whatever locale the host has.
fn attach_command(name: &str, former: Option<MuxClient>, control: bool) -> String {
    let client = if control { "-u -CC" } else { "-u" };
    let script =
        format!("{PATH_PRELUDE}exec tmux {client} -L tethra attach-session -t '={name}'\n");
    in_tmux(name, former, &script)
}

/// The command for a tab in the tmux session `name`: `script`, after it has told
/// which client this is and has ended the `former` one.
fn in_tmux(name: &str, former: Option<MuxClient>, script: &str) -> String {
    let ends = former.map_or_else(String::new, |former| former.end_script(name));
    crate::terminal::stage0_encode(&format!("{PATH_PRELUDE}{TELL_CLIENT}{ends}{script}"))
}

/// What a terminal on a host is opened for.
#[derive(Clone, Copy)]
enum Opens<'a> {
    /// A shell, inside the tmux session of this name where the host has tmux.
    /// `prompt_row`: whether it leaves an empty row in front of its prompts.
    /// `start_dir`: the directory a new shell starts in, or the home directory.
    /// `former`: the client that this tab had there before, see [`MuxClient`].
    Shell {
        mux_session: Option<&'a str>,
        prompt_row: bool,
        start_dir: Option<&'a str>,
        former: Option<MuxClient>,
        /// `tmux -CC`: this process draws the pane. Off, tmux draws the screen.
        control: bool,
    },
    /// A tmux session that is there, as it is. The flag is the same `control`.
    Session(&'a str, Option<MuxClient>, bool),
}

impl<'a> Opens<'a> {
    fn mux_session(self) -> Option<&'a str> {
        match self {
            Self::Shell { mux_session, .. } => mux_session,
            Self::Session(name, _, _) => Some(name),
        }
    }
}

/// Owns host/auth/policy/gate and opens SSH sessions.
///
/// Connections are used more than once: a terminal that ends leaves its own to
/// the next one, and commands run on whatever connection to the host is open.
pub struct SessionManager {
    hosts: Arc<dyn HostStore>,
    auth: Arc<dyn AuthProvider>,
    policy: Arc<dyn HostKeyPolicy>,
    gate: Arc<dyn ApprovalGate>,
    links: Arc<Links>,
}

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
            links: Arc::default(),
        }
    }

    /// Tell the manager that the vault was locked or unlocked. While it is
    /// locked nothing here reaches a host, not even on a connection that is
    /// open: every call fails with [`Error::VaultLocked`], and so does what is
    /// under way. Terminals that are open stay so until they are closed, and
    /// what they leave behind is not kept.
    pub fn set_locked(&self, locked: bool) {
        self.links.vault.set(locked);
    }

    pub fn is_locked(&self) -> bool {
        self.links.vault.is_set()
    }

    /// The time without a lock that it is now. Ask before anything waits for
    /// a host, and [`is_still`](Self::is_still) once what came of it is about
    /// to be put where a lock finds it.
    pub fn unlocked(&self) -> Result<UnlockedTime> {
        self.links.vault.unlocked().ok_or(Error::VaultLocked)
    }

    /// Whether the vault has not been locked since `then`, not even for a
    /// moment.
    pub fn is_still(&self, then: UnlockedTime) -> bool {
        self.links.vault.unlocked() == Some(then)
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
        self.open_pty_spaced(host_id, size, mux_session, false, None)
            .await
    }

    /// As [`Self::open_pty_named`]. `prompt_row`: whether the shell leaves an
    /// empty row between a command and the next prompt. `start_dir`: where it
    /// starts, if the host has such a directory and lets the user in; see
    /// [`with_start_dir`](crate::terminal::with_start_dir).
    pub async fn open_pty_spaced(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: Option<&str>,
        prompt_row: bool,
        start_dir: Option<&str>,
    ) -> Result<PtyOpenResult> {
        let opens = Opens::Shell {
            mux_session,
            prompt_row,
            start_dir: start_dir.filter(|dir| is_start_dir(dir)),
            former: None,
            control: false,
        };
        let open = self.open_unlocked(host_id, size, opens);
        self.links.vault.unless_set(open).await
    }

    /// [`open_pty_spaced`](Self::open_pty_spaced) with `tmux -CC`. The app draws
    /// the pane. The shell, the server and the settings are the same.
    pub async fn open_pty_control(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: Option<&str>,
        prompt_row: bool,
        start_dir: Option<&str>,
    ) -> Result<PtyOpenResult> {
        let opens = Opens::Shell {
            mux_session,
            prompt_row,
            start_dir: start_dir.filter(|dir| is_start_dir(dir)),
            former: None,
            control: true,
        };
        let open = self.open_unlocked(host_id, size, opens);
        self.links.vault.unless_set(open).await
    }

    /// [`open_pty_spaced`](Self::open_pty_spaced) for a tab that had the session
    /// before. Its `former` client is ended first, if the host still has it.
    pub async fn open_pty_again(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        prompt_row: bool,
        former: Option<MuxClient>,
    ) -> Result<PtyOpenResult> {
        self.open_again(host_id, size, mux_session, prompt_row, former, false)
            .await
    }

    /// [`open_pty_again`](Self::open_pty_again) with `tmux -CC`.
    pub async fn open_pty_again_control(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        prompt_row: bool,
        former: Option<MuxClient>,
    ) -> Result<PtyOpenResult> {
        self.open_again(host_id, size, mux_session, prompt_row, former, true)
            .await
    }

    async fn open_again(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        prompt_row: bool,
        former: Option<MuxClient>,
        control: bool,
    ) -> Result<PtyOpenResult> {
        let opens = Opens::Shell {
            mux_session: Some(mux_session),
            prompt_row,
            start_dir: None,
            former,
            control,
        };
        let open = self.open_unlocked(host_id, size, opens);
        self.links.vault.unless_set(open).await
    }

    /// Open a PTY on a tmux session that is there, whoever made it, and do
    /// nothing to it. Where there is none the PTY ends at once:
    /// [`open_pty_named`](Self::open_pty_named) would start a shell in its
    /// place, and replace a session that another kind of tab has made. The
    /// `former` client of the same tab is ended first.
    pub async fn attach_pty(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        former: Option<MuxClient>,
    ) -> Result<PtyOpenResult> {
        self.attach_in(host_id, size, mux_session, former, false)
            .await
    }

    /// [`attach_pty`](Self::attach_pty) with `tmux -CC`.
    pub async fn attach_pty_control(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        former: Option<MuxClient>,
    ) -> Result<PtyOpenResult> {
        self.attach_in(host_id, size, mux_session, former, true)
            .await
    }

    async fn attach_in(
        &self,
        host_id: Uuid,
        size: PtySize,
        mux_session: &str,
        former: Option<MuxClient>,
        control: bool,
    ) -> Result<PtyOpenResult> {
        let open = self.open_unlocked(host_id, size, Opens::Session(mux_session, former, control));
        self.links.vault.unless_set(open).await
    }

    /// Whether a host has a tmux session of this name. `None`: it has no tmux
    /// that could tell.
    pub async fn has_session(
        &self,
        host_id: Uuid,
        name: &str,
        limit: Duration,
    ) -> Result<Option<bool>> {
        let question = session_question(name);
        let answer = self.exec_within(host_id, &question, limit).await?;
        session_answer(&answer.stdout)
            .ok_or_else(|| Error::Other("the host did not say what it has".into()))
    }

    async fn open_unlocked(
        &self,
        host_id: Uuid,
        size: PtySize,
        opens: Opens<'_>,
    ) -> Result<PtyOpenResult> {
        self.gate.approve(&Action::OpenPty { host_id }).await?;

        let before = self.links.so_far(host_id);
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

        let want_agent = agent_endpoint.is_some();
        let (link, channel) = match self.warm_channel(&host, want_agent).await {
            Some(warm) => {
                tracing::info!(%host_id, "terminal opens on a connection that was there");
                warm
            }
            None => {
                tracing::info!(%host_id, "terminal opens on a new connection");
                let link = self.connect(&host, agent_endpoint).await?;
                let channel = link.session.channel_open_session().await?;
                self.links.add(host_id, &link, before);
                (link, channel)
            }
        };
        self.links.lend(&link);

        self.finish_pty(
            host_id,
            link,
            channel,
            size,
            integrate,
            want_agent,
            agent_status,
            opens,
        )
        .await
    }

    /// A channel for a terminal on a connection that nobody uses, if there is
    /// one that works.
    async fn warm_channel(
        &self,
        host: &Host,
        want_agent: bool,
    ) -> Option<(Arc<Link>, Channel<russh::client::Msg>)> {
        let link = self.links.take(host.id, &Door::of(host), want_agent)?;
        let opened = link.session.channel_open_session();
        match tokio::time::timeout(ANSWER_LIMIT, opened).await {
            Ok(Ok(channel)) => Some((link, channel)),
            Ok(Err(russh::Error::ChannelOpenFailure(_))) => {
                // It works. Commands are using all the room there is on it.
                self.links.keep(host.id, &link);
                None
            }
            _silent => {
                // A command may still run on it, and the line may come back.
                self.links.retire(host.id, &link);
                None
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_pty(
        &self,
        host_id: Uuid,
        link: Arc<Link>,
        mut channel: Channel<russh::client::Msg>,
        size: PtySize,
        integrate: bool,
        want_agent: bool,
        agent_status: AgentForwardStatus,
        opens: Opens<'_>,
    ) -> Result<PtyOpenResult> {
        // No answer is asked for: the first one is that about the terminal.
        if want_agent && let Err(err) = channel.agent_forward(false).await {
            tracing::warn!(%err, "auth-agent-req@openssh.com failed");
        }

        channel
            .request_pty(
                true,
                "xterm-256color",
                size.cols,
                size.rows,
                size.pixel_width,
                size.pixel_height,
                &pty_modes(),
            )
            .await?;

        let mut secret = None;
        match opens {
            Opens::Session(name, former, control) => {
                let cmd = attach_command(name, former, control);
                channel.exec(true, cmd.as_str()).await?;
            }
            Opens::Shell {
                mux_session,
                prompt_row,
                start_dir,
                former,
                control,
            } if integrate => {
                let wrapper = match mux_session {
                    Some(name) => {
                        let mut script = crate::terminal::ssh_persistent_wrapper_script(name);
                        if control {
                            script = crate::terminal::tmux_control::with_control_client(&script);
                        }
                        in_tmux(name, former, &with_start_dir(&script, start_dir))
                    }
                    None => {
                        let script = crate::terminal::ssh_default_wrapper_script();
                        crate::terminal::stage0_encode(&with_start_dir(&script, start_dir))
                    }
                };
                let wrapper = crate::terminal::with_prompt_row(&wrapper, prompt_row);
                secret = SessionSecret::for_command(&wrapper);
                let command = fill_mark_key(&wrapper, secret.as_ref());
                channel.exec(true, command.as_str()).await?;
            }
            Opens::Shell {
                mux_session: Some(name),
                start_dir,
                former,
                control,
                ..
            } => {
                let mut script = crate::terminal::ssh_persistent_plain_script(name);
                if control {
                    script = crate::terminal::tmux_control::with_control_client(&script);
                }
                let cmd = in_tmux(name, former, &with_start_dir(&script, start_dir));
                channel.exec(true, cmd.as_str()).await?;
            }
            Opens::Shell {
                start_dir: Some(dir),
                ..
            } => {
                let script = with_start_dir(&crate::terminal::ssh_plain_script(), Some(dir));
                let cmd = crate::terminal::stage0_encode(&script);
                channel.exec(true, cmd.as_str()).await?;
            }
            Opens::Shell { .. } => channel.request_shell(true).await?,
        }
        // The command is on its way already, so that nobody waits for this
        // answer any longer than for what the command prints.
        if !gives_a_terminal(&mut channel).await {
            tracing::info!(%host_id, "the host gives no terminal");
            let _ = channel.close().await;
            if self.links.keep(host_id, &link) {
                let (rest, _) = channel.split();
                let is_over = is_really_over(ChannelEnd::default(), rest, Arc::clone(&link));
                self.links.check(host_id, &link, is_over);
            }
            return Err(Error::NoTerminal);
        }
        let mux_session = opens.mux_session();

        let (cmd_tx, cmd_rx) = mpsc::channel::<PtyCommand>(32);
        let (stop_tx, mut stop_rx) = mpsc::channel::<Stop>(1);
        let (out_tx, out_rx) = mpsc::channel::<Bytes>(256);
        let (end_tx, end_rx) = oneshot::channel();
        let behind = Arc::new(AtomicBool::new(false));
        let client = Arc::new(OnceLock::new());
        let side = PtyExec {
            host_id,
            gate: Arc::clone(&self.gate),
            vault: self.links.vault.clone(),
            link: Arc::downgrade(&link),
            pty: cmd_tx.downgrade(),
            client: Arc::clone(&client),
        };

        let gate = Arc::clone(&self.gate);
        let links = Arc::clone(&self.links);
        let app_is_behind = Arc::clone(&behind);
        let mux_name = mux_session.map(str::to_owned);
        let told = mux_name.is_some().then(|| Arc::clone(&client));
        let reader = tokio::spawn(async move {
            let (seen, rest) =
                run_pty_loop(channel, cmd_rx, &mut stop_rx, out_tx, &app_is_behind, told).await;
            let end = tokio::select! {
                biased;
                // The app closes the terminal while the host is being asked:
                // nobody waits for the answer.
                stop = stop_rx.recv(), if !seen.stopped => match stop {
                    Some(Stop::GiveUp) => classify_pty_end(&seen, false, None),
                    Some(Stop::Close) | None => PtyEnd::Closed,
                },
                end = how_it_ended(&seen, host_id, gate.as_ref(), &links.vault, &link, mux_name.as_deref()) => end,
            };
            tracing::info!(%host_id, up = link.is_up(), dead = seen.dead, ?end, "PTY channel ended");
            let _ = end_tx.send(end);
            if seen.dead {
                link.cut();
            } else if links.keep(host_id, &link) {
                let terminal_is_over = is_really_over(seen, rest, Arc::clone(&link));
                links.check(host_id, &link, terminal_is_over);
            }
        });

        Ok(PtyOpenResult {
            handle: PtyHandle {
                cmds: cmd_tx,
                stop: stop_tx,
                reader,
                side,
                behind,
                mux_session: mux_session.map(str::to_owned),
            },
            output: out_rx,
            agent_forward: agent_status,
            secret,
            end: end_rx,
        })
    }

    /// End the connections that are kept for later, to one host or to all of
    /// them: the vault was locked, or the host was deleted. One that has a
    /// terminal on it ends with the terminal.
    pub async fn drain_pool(&self, host_id: Option<Uuid>) {
        let mut ending = JoinSet::new();
        for link in self.links.drain(host_id) {
            ending.spawn(async move { link.end().await });
        }
        while ending.join_next().await.is_some() {}
    }

    /// Structured path. No PTY, parseable stdout/stderr/exit.
    ///
    /// Gives up after two minutes; see [`SessionManager::exec_within`].
    pub async fn exec(&self, host_id: Uuid, cmd: &str) -> Result<ExecResult> {
        self.exec_within(host_id, cmd, EXEC_LIMIT).await
    }

    /// [`exec`](Self::exec) for a command that reads `input`. Everybody on the
    /// host can see what a command is called with; nobody sees its input.
    pub async fn exec_with_input(
        &self,
        host_id: Uuid,
        cmd: &str,
        input: &[u8],
    ) -> Result<ExecResult> {
        self.run(host_id, cmd, input, EXEC_LIMIT).await
    }

    /// Run a command on a host and collect what it prints. Gives up after
    /// `limit`, and before that on a command that has printed more than 16 MB.
    ///
    /// It runs on a connection that is open already: one that nobody uses, or
    /// else that of a terminal. If there is none, or none that answers, the
    /// host is connected to, and that connection is kept for the next time.
    /// Commands that start together make one connection between them. `limit`
    /// includes all that, unless the host is a new one: then a person is asked
    /// whether it is the right one, and has two minutes to say so.
    ///
    /// A command is tried again elsewhere only if it cannot have started. If
    /// its connection ends while it runs, nobody knows how far it got.
    pub async fn exec_within(
        &self,
        host_id: Uuid,
        cmd: &str,
        limit: Duration,
    ) -> Result<ExecResult> {
        self.run(host_id, cmd, &[], limit).await
    }

    async fn run(
        &self,
        host_id: Uuid,
        cmd: &str,
        input: &[u8],
        limit: Duration,
    ) -> Result<ExecResult> {
        let run = async {
            self.gate
                .approve(&Action::Exec {
                    host_id,
                    command: cmd.to_string(),
                })
                .await?;
            let asked = Instant::now();
            let mut clock = Clock::start(limit);
            let trying = self.links.trying(host_id);
            let mut turn = None;
            let before = self.links.so_far(host_id);
            let mut host = self.hosts.get(host_id).await?;
            // Boxed: russh 0.66 makes this future's debug poll frame large
            // enough that, with the frames above it, a 2MB test thread overflows.
            let open = Box::pin(self.exec_on_open(&host, cmd, input, clock.left(), &mut turn));
            if let Some(outcome) = open.await {
                return outcome;
            }
            // Somebody else may be connecting to the host right now, and that
            // connection will do. If nothing comes of it, this is next.
            let free = trying.try_lock().ok();
            // Or they are done already: it took this one seconds to find out
            // that a connection is dead.
            let look_again = free.is_none() || self.links.so_far(host_id) != before;
            let tried = match free {
                Some(tried) => tried,
                None => clock.while_connecting(&host, trying.lock()).await?,
            };
            if tried.refused.is_some_and(|refused| refused > asked) {
                return Err(Error::HostKeyRejected);
            }
            turn = Some(tried);
            if look_again {
                host = self.hosts.get(host_id).await?;
                let open = Box::pin(self.exec_on_open(&host, cmd, input, clock.left(), &mut turn));
                if let Some(outcome) = open.await {
                    return outcome;
                }
            }

            let link = Box::pin(self.connect(&host, None));
            let link = clock.while_connecting(&host, link).await?;
            if let (Err(Error::HostKeyRejected), Some(turn)) = (&link, &mut turn) {
                turn.refused = Some(Instant::now());
            }
            let link = link?;
            let place = link.next_place().await?;
            self.links.add(host_id, &link, before);
            self.links.keep(host_id, &link);
            drop(turn);
            let left = clock.left();
            Box::pin(exec_on(link, place, cmd, input, left, left))
                .await
                .map_err(Error::from)?
        };
        self.links.vault.unless_set(run).await
    }

    /// Run a command on a connection that is open already. `None`: there is
    /// none that takes it, and it has not started.
    ///
    /// Gives up `turn` when it finds one, before the command runs: whoever is
    /// next may find a place there too.
    async fn exec_on_open(
        &self,
        host: &Host,
        cmd: &str,
        input: &[u8],
        limit: Duration,
        turn: &mut Option<tokio::sync::MutexGuard<'_, Tried>>,
    ) -> Option<Result<ExecResult>> {
        let started = Instant::now();
        for (link, beside_terminal) in self.links.for_commands(host.id, &Door::of(host)) {
            let Some(link) = link.upgrade() else { continue };
            let Some(place) = link.place() else { continue };
            turn.take();
            let left = limit.saturating_sub(started.elapsed());
            let open_limit = ANSWER_LIMIT.min(left);
            match exec_on(Arc::clone(&link), place, cmd, input, open_limit, left).await {
                Ok(outcome) => return Some(outcome),
                Err(NotStarted::Refused(_)) if beside_terminal => {
                    self.links.allows_one_channel(host.id);
                }
                Err(NotStarted::Refused(_)) => {}
                Err(NotStarted::Unreachable(_)) => {
                    // Less time than a host may take proves nothing.
                    if open_limit == ANSWER_LIMIT {
                        self.links.retire(host.id, &link);
                    }
                    // Another may be as dead, and as slow to tell.
                    break;
                }
            }
        }
        None
    }

    /// Find out whether a terminal's connection still works, and end the
    /// terminal if it does not.
    ///
    /// A connection can be dead for a minute before anything shows it, for
    /// example after the computer has slept. This asks the host for a sign of
    /// life. If there is none, it may also be that there is no network right
    /// now, and then ending the terminal would help nobody. So the host is
    /// connected to anew first: the terminal is only ended if that works, and
    /// whoever opens it again finds that connection waiting.
    pub async fn probe(&self, probe: &PtyProbe) -> Result<ProbeAnswer> {
        let ask = async {
            let is_open = || probe.stop.upgrade().is_some_and(|stop| !stop.is_closed());
            let Some(link) = probe.link.upgrade().filter(|_| is_open()) else {
                return Ok(ProbeAnswer::Ended);
            };
            let or_ended = |answer| {
                Ok(if is_open() {
                    answer
                } else {
                    ProbeAnswer::Ended
                })
            };
            // Nothing is read from a connection while the app is behind with
            // the output that came over it, so nothing can be said about it.
            let is_behind = || probe.behind.load(Ordering::SeqCst);
            if link.answers(ANSWER_LIMIT).await {
                return or_ended(ProbeAnswer::Alive);
            }
            if !link.is_up() {
                // The terminal finds that out by itself.
                return Ok(ProbeAnswer::Ended);
            }
            if is_behind() {
                return or_ended(ProbeAnswer::Unknown);
            }
            let before = link.heard();
            let Ok(fresh) = self.reach(probe.host_id, link.agent).await else {
                return or_ended(ProbeAnswer::Unknown);
            };
            if !self.can_return(probe, &fresh).await {
                link.answers(LAST_LIMIT).await;
            }
            if link.heard() != before {
                return or_ended(ProbeAnswer::Alive);
            }
            if is_behind() {
                return or_ended(ProbeAnswer::Unknown);
            }
            tracing::info!(host_id = %probe.host_id, "a terminal's connection is dead");
            if let Some(stop) = probe.stop.upgrade() {
                let _ = stop.try_send(Stop::GiveUp);
            }
            Ok(ProbeAnswer::Ended)
        };
        self.links.vault.unless_set(ask).await
    }

    /// Whether what a terminal shows is still there when it is opened again: a
    /// tmux session on the host. It may have none under that name, because a
    /// host without tmux runs a plain shell. Asked on `link`, which works.
    async fn can_return(&self, probe: &PtyProbe, link: &Arc<Link>) -> bool {
        let Some(name) = &probe.mux_session else {
            return false;
        };
        let (gate, vault) = (self.gate.as_ref(), &self.links.vault);
        let asked = mux_has_session(probe.host_id, gate, vault, link, name);
        let answer = tokio::time::timeout(MUX_ANSWER_LIMIT, asked).await;
        matches!(answer, Ok(Ok(Some(true))))
    }

    /// Make sure that a host can be reached now, by a connection that the next
    /// terminal can use. Whoever asks while somebody else is trying gets the
    /// same answer.
    async fn reach(&self, host_id: Uuid, agent: bool) -> Result<Arc<Link>> {
        let asked = Instant::now();
        let trying = self.links.trying(host_id);
        // As long as this takes itself. A command that is connecting may take
        // longer.
        let wait = ANSWER_LIMIT + REACH_LIMIT;
        let tried = tokio::time::timeout(wait, trying.lock()).await;
        let mut tried = tried.map_err(|_elapsed| timed_out())?;
        if tried.failed.is_some_and(|failed| failed > asked) {
            return Err(Error::SessionClosed);
        }
        let reached = self.reach_anew(host_id, agent).await;
        tried.failed = reached.is_err().then(Instant::now);
        reached
    }

    async fn reach_anew(&self, host_id: Uuid, agent: bool) -> Result<Arc<Link>> {
        let before = self.links.so_far(host_id);
        let host = self.hosts.get(host_id).await?;
        if let Some(link) = self.links.idle(host_id, &Door::of(&host)) {
            if link.answers(ANSWER_LIMIT).await {
                return Ok(link);
            }
            self.links.retire(host_id, &link);
        }
        if host.known_host_key.is_none() {
            // A person would be asked whether this is the right host, and
            // nobody has asked for this connection.
            return Err(Error::HostKeyRejected);
        }
        let agent = agent.then(LocalAgentEndpoint::detect).flatten();
        let link = tokio::time::timeout(REACH_LIMIT, self.connect(&host, agent)).await;
        let link = link.map_err(|_elapsed| timed_out())??;
        self.links.add(host_id, &link, before);
        self.links.keep(host_id, &link);
        Ok(link)
    }

    pub async fn sftp(&self, host_id: Uuid) -> Result<SftpSession> {
        let open = async {
            self.gate.approve(&Action::Sftp { host_id }).await?;
            let host = self.hosts.get(host_id).await?;
            let link = self.connect(&host, None).await?;
            let channel = link.session.channel_open_session().await?;
            channel.request_subsystem(true, "sftp").await?;
            SftpSession::new(link, channel).await
        };
        self.links.vault.unless_set(open).await
    }

    /// Connect to a host and log in. A host that takes too long over either is
    /// given up.
    pub(super) async fn connect(
        &self,
        host: &Host,
        agent: Option<LocalAgentEndpoint>,
    ) -> Result<Arc<Link>> {
        let auth = self.auth.credentials_for(host).await?;

        let mut door = Door::of(host);
        let has_agent = agent.is_some();
        let accepted = Arc::new(Mutex::new(None));
        let asking = Asking::default();
        let handler = ClientHandler {
            host_id: host.id,
            known: host.known_host_key.clone(),
            policy: Arc::clone(&self.policy),
            asking: asking.clone(),
            accepted: Arc::clone(&accepted),
            agent,
        };

        let (mut session, wire_end) = call(host, &asking, handler).await?;

        if let Some(key) = accepted.lock().await.take() {
            self.hosts.set_known_host_key(host.id, key.clone()).await?;
            door.known_host_key = Some(key);
        }

        let login = async {
            Ok(match &auth {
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
            })
        };
        let_in(login).await?;

        Ok(Arc::new(Link::new(session, wire_end, door, has_agent)))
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

/// The most a command may print. It answers a question of the app's, a few
/// thousand rows of history at the longest, and the answer is held in memory,
/// so a host that never stops printing is cut off.
const ANSWER_MAX: usize = 16 << 20;

/// Read what a remote command prints until its channel ends, or until it has
/// printed more than [`ANSWER_MAX`] bytes, which is an error.
async fn collect_exec(channel: &mut ChannelReadHalf) -> Result<ExecResult> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;

    loop {
        if stdout.len() + stderr.len() > ANSWER_MAX {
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
            Some(ChannelMsg::Failure) => {
                return Err(Error::Ssh("the host did not run the command".into()));
            }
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

/// Why a command was not started. The host has not seen it, so another
/// connection can be tried with no risk of running it twice.
#[derive(Debug)]
enum NotStarted {
    /// The server takes no further channel on this connection.
    Refused(Error),
    /// The connection has ended, or gave no answer in time.
    Unreachable(Error),
}

impl From<NotStarted> for Error {
    fn from(value: NotStarted) -> Self {
        match value {
            NotStarted::Refused(err) | NotStarted::Unreachable(err) => err,
        }
    }
}

fn timed_out() -> Error {
    Error::Ssh("remote command timed out".into())
}

/// Run `command` on a channel of its own on `link`, for at most `limit`, of
/// which opening the channel may take `open_limit`. It is sent `input`, unless
/// that is empty. A command that prints more than [`ANSWER_MAX`] fails before
/// its time is up.
///
/// A server allows only so many channels on a connection, so each one opened
/// here has to be closed, also one the server grants only after the caller has
/// given up. That can take as long as the server and the connection please.
/// The channel therefore belongs to a task of its own, with its `place` on the
/// connection, and the caller waits for the task's answer and for nothing else.
async fn exec_on(
    link: Arc<Link>,
    place: OwnedSemaphorePermit,
    command: &str,
    input: &[u8],
    open_limit: Duration,
    limit: Duration,
) -> std::result::Result<Result<ExecResult>, NotStarted> {
    let started = Instant::now();
    let (command, input) = (command.to_owned(), Bytes::copy_from_slice(input));
    let (opened, open) = oneshot::channel();
    // The command starts on the caller's word, and the caller gives it only
    // for a channel that opened in time. One that gave up may already be
    // trying elsewhere.
    let (go, told_to_go) = oneshot::channel::<()>();
    let (mut caller, answer) = oneshot::channel();
    tokio::spawn(async move {
        let (mut output, channel) = match link.session.channel_open_session().await {
            Ok(channel) => channel.split(),
            Err(err) => {
                let _ = opened.send(Err(err));
                return;
            }
        };
        let _ = opened.send(Ok(()));
        let mut outcome = None;
        if told_to_go.await.is_ok() {
            outcome = tokio::select! {
                biased;
                () = caller.closed() => None,
                outcome = async {
                    channel.exec(true, command).await?;
                    // A host may take no more input until its output has been
                    // taken in, so neither waits for the other.
                    tokio::select! {
                        outcome = collect_exec(&mut output) => outcome,
                        never = send_all(&channel, input) => match never {},
                    }
                } => Some(outcome),
            };
        }
        // Nobody reads the output any more. Should the server go on sending,
        // the connection must not wait for a reader. Closing a channel the
        // server has closed already does nothing.
        drop(output);
        // The close gets in line before the answer is out: whoever has that
        // may ask the next thing at once, of a server that has no room for it
        // until then. The answer does not wait for the line to move.
        let mut close = pin!(channel.close());
        let closed = poll_fn(|cx| Poll::Ready(close.as_mut().poll(cx).is_ready())).await;
        let place = (!closed).then_some(place);
        if let Some(outcome) = outcome {
            let _ = caller.send(outcome);
        }
        if !closed {
            let _ = close.await;
        }
        drop(place);
    });

    match tokio::time::timeout(open_limit, open).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(err @ russh::Error::ChannelOpenFailure(_)))) => {
            return Err(NotStarted::Refused(err.into()));
        }
        Ok(Ok(Err(err))) => return Err(NotStarted::Unreachable(err.into())),
        Ok(Err(_gone)) => return Err(NotStarted::Unreachable(Error::SessionClosed)),
        Err(_elapsed) => return Err(NotStarted::Unreachable(timed_out())),
    }
    let _ = go.send(());
    let left = limit.saturating_sub(started.elapsed());
    Ok(match tokio::time::timeout(left, answer).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_gone)) => Err(Error::SessionClosed),
        Err(_elapsed) => Err(timed_out()),
    })
}

/// Send a command its input, and that there is no more. The command may end
/// before it has read all that, and what it prints says how it went. So this
/// never ends.
async fn send_all(channel: &ChannelWriteHalf<russh::client::Msg>, input: Bytes) -> Infallible {
    if !input.is_empty() && channel.data_bytes(input).await.is_ok() {
        let _ = channel.eof().await;
    }
    std::future::pending().await
}

/// How long what was typed before a terminal is closed may take to leave.
const LAST_INPUT_LIMIT: Duration = Duration::from_millis(250);

/// How long closing a channel may take on a connection that moves nothing.
const CLOSE_LIMIT: Duration = Duration::from_secs(1);

/// How long a server may take, after the last output, to say how the command
/// ended.
const REPORT_LIMIT: Duration = Duration::from_secs(2);

/// How long a host may take to say whether a tmux session is still there.
const MUX_ANSWER_LIMIT: Duration = Duration::from_secs(3);

/// How much of that it may take to open the channel it is asked on. A host that
/// has gone does not do even that, and this has to show before the time is up.
const MUX_CHANNEL_LIMIT: Duration = Duration::from_millis(2500);

/// What was seen of the end of a terminal.
#[derive(Debug, Default)]
struct ChannelEnd {
    /// The app ended it.
    stopped: bool,
    status: Option<u32>,
    signal: Option<String>,
    /// The server closed the channel, as it does once the command is over.
    closed: bool,
    /// The connection ended before the server had closed the channel.
    cut: bool,
    /// The connection is of no use to anybody: it takes nothing, not even word
    /// that the terminal is done with, or it was found to be dead.
    dead: bool,
}

impl ChannelEnd {
    /// Take in a message that says something about the end.
    fn note(&mut self, message: &ChannelMsg) {
        match message {
            ChannelMsg::ExitStatus { exit_status } => self.status = Some(*exit_status),
            ChannelMsg::ExitSignal { signal_name, .. } => {
                self.signal = Some(match signal_name {
                    Sig::Custom(name) => name.clone(),
                    known => format!("{known:?}"),
                });
            }
            ChannelMsg::Close => self.closed = true,
            _ => {}
        }
    }

    /// The server has said, in one way or another, that the command is over.
    fn is_over(&self) -> bool {
        self.closed || self.status.is_some() || self.signal.is_some()
    }
}

/// Whether the host gives the terminal that it was asked for before anything
/// else. Without one it runs the command all the same: a shell prints its prompt
/// then, and takes no keys. A host that does not answer has not refused.
async fn gives_a_terminal(channel: &mut Channel<russh::client::Msg>) -> bool {
    let answer = async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) | None => return true,
                Some(ChannelMsg::Failure | ChannelMsg::Close) => return false,
                Some(_) => {}
            }
        }
    };
    tokio::time::timeout(ANSWER_LIMIT, answer)
        .await
        .unwrap_or(true)
}

/// Carry input and output between the app and a terminal's channel until
/// either side ends it, and report what was seen of the end. The channel comes
/// back with that: the host may have more to say on it.
///
/// The two directions do not wait for each other. A host may take no input
/// until its output has been taken in, which is how any echo of a long paste
/// goes; and the app may be behind with the output of the very program that
/// the next key is meant to stop.
async fn run_pty_loop(
    channel: Channel<russh::client::Msg>,
    cmds: mpsc::Receiver<PtyCommand>,
    stop: &mut mpsc::Receiver<Stop>,
    output: mpsc::Sender<Bytes>,
    behind: &AtomicBool,
    client: Option<Arc<OnceLock<MuxClient>>>,
) -> (ChannelEnd, ChannelReadHalf) {
    let (mut incoming, outgoing) = channel.split();
    let mut reads = ClientInOutput::new(client.is_some());
    let mut end = ChannelEnd::default();
    {
        let mut input = pin!(send_input(&outgoing, cmds));
        let mut all_sent = false;
        // Output the app has no room for yet. No more is read until it has:
        // that is what slows the host down.
        let mut waiting: Option<Bytes> = None;
        loop {
            behind.store(waiting.is_some(), Ordering::SeqCst);
            tokio::select! {
                biased;
                stop = stop.recv() => {
                    match stop {
                        Some(Stop::GiveUp) => end.dead = true,
                        Some(Stop::Close) | None => end.stopped = true,
                    }
                    break;
                }
                // The handle is going: `stop` is next.
                () = &mut input, if !all_sent => all_sent = true,
                room = output.reserve(), if waiting.is_some() => {
                    let (Ok(room), Some(data)) = (room, waiting.take()) else {
                        // Nobody takes the output any more.
                        end.stopped = true;
                        break;
                    };
                    room.send(data);
                }
                message = incoming.wait(), if waiting.is_none() => match message {
                    Some(
                        ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. },
                    ) => {
                        let (data, told) = reads.take(data);
                        if let (Some(client), Some(told)) = (&client, told) {
                            let _ = client.set(told);
                        }
                        if data.is_empty() {
                            continue;
                        }
                        match output.try_send(data) {
                            Ok(()) => {}
                            Err(TrySendError::Full(data)) => waiting = Some(data),
                            Err(TrySendError::Closed(_)) => {
                                end.stopped = true;
                                break;
                            }
                        }
                    }
                    Some(ChannelMsg::Eof) => break,
                    Some(message) => {
                        end.note(&message);
                        if end.closed {
                            break;
                        }
                    }
                    None => {
                        end.cut = true;
                        break;
                    }
                }
            }
        }
        if end.stopped {
            let input = (!all_sent).then_some(input);
            end.dead = !close_channel(&outgoing, input, &mut incoming).await;
        }
    }
    let held = reads.rest();
    if !held.is_empty() {
        let _ = output.try_send(held);
    }
    // The command queue went with the input: a write to the handle fails from
    // here on. The app sees the end of the output now, and the reason later.
    drop(output);

    if !(end.stopped || end.closed || end.cut || end.dead) {
        // The last output has come. How the command ended is told after it.
        let report = async {
            while !(end.closed || end.cut) {
                match incoming.wait().await {
                    Some(message) => end.note(&message),
                    None => end.cut = true,
                }
            }
        };
        let stop = tokio::select! {
            biased;
            stop = stop.recv() => Some(stop.unwrap_or(Stop::Close)),
            () = report => None,
            () = tokio::time::sleep(REPORT_LIMIT) => None,
        };
        end.stopped = stop == Some(Stop::Close);
        end.dead = stop == Some(Stop::GiveUp);
        if !(end.closed || end.cut || end.dead) {
            // The server may never close it. It is done with either way.
            let told = tokio::time::timeout(CLOSE_LIMIT, outgoing.close()).await;
            end.dead = told.is_err();
        }
    }
    (end, incoming)
}

/// Whether a terminal that has ended on this side has done so on the host, and
/// its connection still works. Never returns while that is open.
///
/// The host closes its end of the channel once it has hung up on the program.
/// OpenSSH does that only after the program has read everything that was typed,
/// so one that does not read runs on, and only the end of the connection ends
/// it.
async fn is_really_over(seen: ChannelEnd, mut rest: ChannelReadHalf, link: Arc<Link>) -> bool {
    if seen.closed {
        // The host is done with it. This side may not be: with input that is
        // still waiting to leave, nothing else leaves on the connection.
        return link.answers(ANSWER_LIMIT).await;
    }
    loop {
        match rest.wait().await {
            Some(ChannelMsg::Close) => return true,
            Some(_unwanted) => {}
            None => return false,
        }
    }
}

/// Send the app's commands to the host, in order. Ends when there can be no
/// more of them.
async fn send_input(
    outgoing: &ChannelWriteHalf<russh::client::Msg>,
    mut cmds: mpsc::Receiver<PtyCommand>,
) {
    while let Some(command) = cmds.recv().await {
        let sent = match command {
            PtyCommand::Data(data) => outgoing.data_bytes(data).await,
            PtyCommand::Resize(size) => {
                outgoing
                    .window_change(size.cols, size.rows, size.pixel_width, size.pixel_height)
                    .await
            }
        };
        if sent.is_err() {
            // The connection has ended. Whoever reads from it sees that too,
            // and knows how.
            std::future::pending::<()>().await;
        }
    }
}

/// End a terminal's channel from this side. `input`: what is still on its way
/// to the host. `false`: the connection did not take the word that it is over.
async fn close_channel(
    outgoing: &ChannelWriteHalf<russh::client::Msg>,
    input: Option<Pin<&mut impl Future<Output = ()>>>,
    incoming: &mut ChannelReadHalf,
) -> bool {
    let goodbye = async {
        // An `exit`, most likely.
        if let Some(input) = input {
            let _ = tokio::time::timeout(LAST_INPUT_LIMIT, input).await;
        }
        let _ = outgoing.eof().await;
        let _ = outgoing.close().await;
    };
    // Nobody wants the output any more. It is taken in all the same, because
    // nothing leaves on a connection that is waiting for a reader.
    let discard = async { while incoming.wait().await.is_some() {} };
    tokio::select! {
        biased;
        () = goodbye => true,
        // The server has closed it, or the connection has gone.
        () = discard => true,
        () = tokio::time::sleep(CLOSE_LIMIT) => false,
    }
}

/// Put what was seen of the end of a terminal into one word, asking the host
/// about the tmux session if the terminal showed one.
async fn how_it_ended(
    seen: &ChannelEnd,
    host_id: Uuid,
    gate: &dyn ApprovalGate,
    vault: &VaultLock,
    link: &Arc<Link>,
    mux_session: Option<&str>,
) -> PtyEnd {
    let mut connected = !(seen.cut || seen.dead) && link.is_up();
    let mut mux_alive = None;
    if !seen.stopped
        && connected
        && let Some(name) = mux_session
    {
        let asked = mux_has_session(host_id, gate, vault, link, name);
        match tokio::time::timeout(MUX_ANSWER_LIMIT, asked).await {
            Ok(Ok(answer)) => mux_alive = answer,
            Ok(Err(_unreachable)) => connected = false,
            Err(_elapsed) => {}
        }
    }
    classify_pty_end(seen, connected, mux_alive)
}

/// `connected`: the connection outlived the terminal. `mux_alive`: what the
/// host said about the tmux session, if it was asked.
fn classify_pty_end(seen: &ChannelEnd, connected: bool, mux_alive: Option<bool>) -> PtyEnd {
    if seen.stopped {
        PtyEnd::Closed
    } else if seen.is_over() || connected {
        PtyEnd::Exited {
            status: seen.status,
            signal: seen.signal.clone(),
            mux_alive,
        }
    } else {
        PtyEnd::Lost
    }
}

/// Stands before the answer to [`session_question`].
const SESSION_ANSWER: &str = "tethra-session|";

/// The command that has a host say whether it has the tmux session `name`.
fn session_question(name: &str) -> String {
    // `=`: the whole name. Without it tmux takes the start of one for the rest.
    crate::terminal::stage0_encode(&format!(
        "{PATH_PRELUDE}_a=bare\n\
         if command -v tmux >/dev/null 2>&1; then\n\
           if tmux -L tethra has-session -t '={name}' 2>/dev/null; then _a=there; else _a=none; fi\n\
         fi\n\
         echo \"{SESSION_ANSWER}$_a\"\n"
    ))
}

/// What a host said to [`session_question`]: `Some(None)` is a host without
/// tmux, and `None` is no answer. The start-up files of the login shell may have
/// printed something before it.
fn session_answer(stdout: &[u8]) -> Option<Option<bool>> {
    let said = String::from_utf8_lossy(stdout);
    let (_greeting, answer) = said.rsplit_once(SESSION_ANSWER)?;
    match answer.trim_end() {
        "there" => Some(Some(true)),
        "none" => Some(Some(false)),
        "bare" => Some(None),
        _ => None,
    }
}

/// Ask a host whether it still has a tmux session. `None`: it has no tmux, it
/// takes no channel to ask on, it gives no answer, or it may not be asked.
async fn mux_has_session(
    host_id: Uuid,
    gate: &dyn ApprovalGate,
    vault: &VaultLock,
    link: &Arc<Link>,
    name: &str,
) -> Result<Option<bool>> {
    let command = session_question(name);
    let action = Action::Exec {
        host_id,
        command: command.clone(),
    };
    let ask = async {
        if gate.approve(&action).await.is_err() {
            return Ok(None);
        }
        loop {
            let place = link.next_place().await?;
            let (open_limit, limit) = (MUX_CHANNEL_LIMIT, MUX_ANSWER_LIMIT);
            match exec_on(Arc::clone(link), place, &command, &[], open_limit, limit).await {
                Ok(Ok(result)) => return Ok(session_answer(&result.stdout).flatten()),
                Ok(Err(_)) => return Ok(None),
                Err(NotStarted::Unreachable(err)) => return Err(err),
                // A server that allows one channel needs a moment to notice
                // that the terminal's has gone.
                Err(NotStarted::Refused(_)) => tokio::time::sleep(REFUSED_PAUSE).await,
            }
        }
    };
    match vault.unless_set(ask).await {
        Err(Error::VaultLocked) => Ok(None),
        answer => answer,
    }
}

/// How long to wait before asking again a server that had no room for a
/// channel.
const REFUSED_PAUSE: Duration = Duration::from_millis(100);

/// The first lines of every script that runs on a host without a login shell.
/// sshd starts such a script with a bare `PATH` that leaves out where package
/// managers put tmux.
///
/// The directories are those of the command a terminal starts with, in the same
/// order: where there are two versions of tmux, both have to find the same one.
pub const PATH_PRELUDE: &str = r#"for _p in /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin /usr/local/sbin "$HOME/.local/bin"; do
  [ -d "$_p" ] || continue
  case ":$PATH:" in *":$_p:"*) ;; *) PATH="$_p:$PATH" ;; esac
done
export PATH
"#;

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

// A login shell and `/bin/sh`. Windows runs the same checks in CI on Linux.
#[cfg(all(test, unix))]
mod tests {
    use super::super::AlwaysApprove;
    use super::super::test_server::TestServer;
    use super::*;

    /// How long a test waits for what must happen. Long, because the machine
    /// may be busy with something else.
    const LIMIT: Duration = Duration::from_secs(60);

    /// tmux may refuse to talk to a server of another version, so a script has
    /// to find the one that the terminal's session was started with.
    #[test]
    fn scripts_look_for_tmux_where_terminals_do() {
        let directories = |script: &str| {
            let list = script.lines().find(|line| line.starts_with("for _"));
            let (_, list) = list.expect("a list").split_once(" in ").expect("a list");
            list.to_owned()
        };
        let terminal = crate::terminal::ssh_persistent_wrapper_script("tethra-ab12cd34");
        assert_eq!(directories(PATH_PRELUDE), directories(&terminal));
    }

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
            .exec("sleep 120", Duration::from_millis(300))
            .await;

        let Err(Error::Ssh(message)) = outcome else {
            panic!("a command that never ends must fail, got {outcome:?}");
        };
        assert_eq!(message, "remote command timed out");
        assert!(started.elapsed() < Duration::from_secs(20));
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
            tokio::spawn(async move { side.exec("sleep 120", Duration::from_secs(1)).await });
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

    /// A command may take longer over connecting to a host than a probe can
    /// wait for it.
    #[tokio::test]
    async fn whether_a_host_can_be_reached_is_known_within_seconds() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let trying = manager.links.trying(host_id);
        let _connecting = trying.lock().await;

        tokio::time::pause();
        let reached = tokio::time::timeout(LIMIT, manager.reach(host_id, false)).await;
        assert!(reached.expect("an answer").is_err());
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

    #[test]
    fn the_end_of_a_terminal_in_one_word() {
        let exited = |status, signal: Option<&str>, mux_alive| PtyEnd::Exited {
            status,
            signal: signal.map(str::to_owned),
            mux_alive,
        };
        let nothing = ChannelEnd::default;
        let status = |code| ChannelEnd {
            status: Some(code),
            ..nothing()
        };
        let closed = || ChannelEnd {
            closed: true,
            ..nothing()
        };
        let killed = ChannelEnd {
            signal: Some("KILL".into()),
            ..nothing()
        };
        let stopped = |seen| ChannelEnd {
            stopped: true,
            ..seen
        };
        // What was seen, whether the connection is still there, what the host
        // said about the tmux session; and what that makes.
        let table = [
            (status(0), true, None, exited(Some(0), None, None)),
            (
                status(1),
                true,
                Some(false),
                exited(Some(1), None, Some(false)),
            ),
            (
                status(0),
                true,
                Some(true),
                exited(Some(0), None, Some(true)),
            ),
            (killed, true, None, exited(None, Some("KILL"), None)),
            // Nothing was said, and the connection is fine: it did end.
            (nothing(), true, None, exited(None, None, None)),
            (closed(), true, None, exited(None, None, None)),
            // What was said before the connection went stays said.
            (status(3), false, None, exited(Some(3), None, None)),
            (closed(), false, None, exited(None, None, None)),
            // Nothing was said and there is nobody left to say it.
            (nothing(), false, None, PtyEnd::Lost),
            // The app ended it, whatever the host had to add.
            (stopped(nothing()), true, None, PtyEnd::Closed),
            (stopped(nothing()), false, None, PtyEnd::Closed),
            (stopped(status(0)), true, Some(true), PtyEnd::Closed),
        ];
        for (seen, connected, mux_alive, end) in table {
            let got = classify_pty_end(&seen, connected, mux_alive);
            assert_eq!(got, end, "{seen:?} {connected} {mux_alive:?}");
        }
    }

    /// The parts of a handle do not go at the same instant, and the terminal's
    /// task may run on another thread in between.
    #[tokio::test]
    async fn a_handle_that_goes_piece_by_piece_ends_the_terminal_once() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        let pty = open(&manager, host_id, None).await;

        let PtyHandle { cmds, stop, .. } = pty.handle;
        drop(cmds);
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(stop);

        let end = tokio::time::timeout(LIMIT, pty.end).await;
        assert_eq!(end.expect("the terminal ends"), Ok(PtyEnd::Closed));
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
