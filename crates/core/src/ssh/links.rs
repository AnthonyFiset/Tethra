//! The connections to hosts that are open now, and who may use them.
//!
//! Logging in takes a moment and leaves a line in the host's log, so a
//! connection serves more than once. A terminal has one to itself and leaves
//! it behind for the next. Short commands run on channels of their own, on
//! whatever connection there is, also beside a terminal.
//!
//! While the vault is locked none of this is for anybody: see [`VaultLock`].

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use russh::Disconnect;
use russh::client::{Config, Handle, Handler};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpStream, lookup_host};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{Sleep, timeout};
use uuid::Uuid;

use super::handler::ClientHandler;
use crate::model::{Host, KnownHostKey};
use crate::{Error, Result};

/// How long a host may take to answer on a connection that is open already.
/// One that says nothing for longer is taken for dead.
pub(super) const ANSWER_LIMIT: Duration = Duration::from_secs(4);

/// How long a connection that nobody holds any more may take to end by itself.
const GOODBYE_LIMIT: Duration = Duration::from_secs(1);

/// Connections that are kept for one host while nobody uses them.
const IDLE_MAX: usize = 2;

/// Commands that may run on one connection at the same time. Servers allow ten
/// channels unless they are told otherwise, and some of those belong to the
/// terminal and to whatever it may come to need.
const COMMANDS_MAX: usize = 4;

/// How long a host may take from the moment it is called until it has shown its
/// key.
const GREETING_LIMIT: Duration = Duration::from_secs(30);

/// How long it may take to let us in after that. Some ask elsewhere first, and
/// some send a person a question on their phone.
const LOGIN_LIMIT: Duration = Duration::from_secs(60);

/// How long an address of a host is called alone. Then the next one is called
/// beside it.
const NEXT_ADDRESS: Duration = Duration::from_secs(1);

/// How every connection is watched over. A host that has sent nothing for 30
/// seconds is asked for a sign of life, and again after 30 more. When it has
/// answered neither 30 seconds later, the connection has ended. A network may
/// be away for a minute: without tmux the shell ends with its connection.
///
/// The library looks at this clock before the login too, and then does nothing
/// but look at it again, without a pause, until the host says something. So
/// the first 30 seconds are no shorter than [`GREETING_LIMIT`].
///
/// Silence as such has no limit. While the app is behind with the output of a
/// terminal, nothing is read from the connection, and that can take any time.
fn client_config() -> Arc<Config> {
    Arc::new(Config {
        inactivity_timeout: None,
        keepalive_interval: Some(GREETING_LIMIT),
        keepalive_max: 2,
        ..Default::default()
    })
}

/// Says whether the vault is locked. Nothing is asked of a host while it is:
/// a connection that is open already would let anybody in without the vault.
#[derive(Clone, Default)]
pub(super) struct VaultLock(watch::Sender<LockState>);

#[derive(Clone, Copy, Default)]
struct LockState {
    locked: bool,
    /// How often the vault has been locked. A lock that was short is still
    /// one: what was let in before it is not let in after it.
    times: u64,
}

/// A time in which the vault is unlocked, from one lock to the next. Whoever
/// waits for a host takes it along, and asks at the end whether it is still
/// the same one: see [`SessionManager::is_still`](super::SessionManager::is_still).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnlockedTime(u64);

impl VaultLock {
    pub(super) fn set(&self, locked: bool) {
        self.0.send_modify(|state| {
            state.times += u64::from(locked && !state.locked);
            state.locked = locked;
        });
    }

    pub(super) fn is_set(&self) -> bool {
        self.0.borrow().locked
    }

    /// `None` while the vault is locked.
    pub(super) fn unlocked(&self) -> Option<UnlockedTime> {
        let state = *self.0.borrow();
        (!state.locked).then_some(UnlockedTime(state.times))
    }

    /// Do `work` while the vault is unlocked: none of it if the vault is
    /// locked now, and no more of it once it is.
    pub(super) async fn unless_set<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        let mut state = self.0.subscribe();
        let since = self.unlocked().ok_or(Error::VaultLocked)?.0;
        tokio::select! {
            biased;
            // It cannot fail: this holds a sender.
            _ = state.wait_for(|state| state.times != since) => Err(Error::VaultLocked),
            done = work => done,
        }
    }
}

/// What a host's record says about reaching it. A connection that was opened
/// by another record proves nothing about this one, so it is not used for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Door {
    hostname: String,
    port: u16,
    username: String,
    identity_id: Option<Uuid>,
    use_default_keys: bool,
    jump_host_id: Option<Uuid>,
    /// Known since this connection was opened, if it was the first.
    pub(super) known_host_key: Option<KnownHostKey>,
}

impl Door {
    pub(super) fn of(host: &Host) -> Self {
        Self {
            hostname: host.hostname.clone(),
            port: host.port,
            username: host.username.clone(),
            identity_id: host.identity_id,
            use_default_keys: host.use_default_keys,
            jump_host_id: host.jump_host_id,
            known_host_key: host.known_host_key.clone(),
        }
    }
}

/// One connection to a host that has let us in. It ends when the last one who
/// holds it lets go.
pub(super) struct Link {
    pub(super) session: Handle<ClientHandler>,
    door: Door,
    /// Whether the host may reach the local SSH agent over it.
    pub(super) agent: bool,
    /// There is a terminal on it.
    has_terminal: AtomicBool,
    /// Nothing new is to use it.
    is_retired: AtomicBool,
    commands: Arc<Semaphore>,
    wire: WireEnd,
}

impl Link {
    pub(super) fn new(
        session: Handle<ClientHandler>,
        wire: WireEnd,
        door: Door,
        agent: bool,
    ) -> Self {
        Self {
            session,
            door,
            agent,
            has_terminal: AtomicBool::new(false),
            is_retired: AtomicBool::new(false),
            commands: Arc::new(Semaphore::new(COMMANDS_MAX)),
            wire,
        }
    }

    pub(super) fn is_up(&self) -> bool {
        !self.session.is_closed()
    }

    /// Whether it can be used for something new.
    fn is_fit(&self, door: &Door) -> bool {
        self.is_up() && !self.is_retired.load(Ordering::SeqCst) && self.door == *door
    }

    /// A place for one more command, if there is one now.
    pub(super) fn place(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.commands).try_acquire_owned().ok()
    }

    /// Wait for a place for one more command.
    pub(super) async fn next_place(&self) -> Result<OwnedSemaphorePermit> {
        let place = Arc::clone(&self.commands).acquire_owned().await;
        place.map_err(|_closed| Error::SessionClosed)
    }

    /// Changes with everything the host sends.
    pub(super) fn heard(&self) -> usize {
        self.wire.heard.load(Ordering::Relaxed)
    }

    /// Ask the host for a sign of life and wait for it for at most `limit`.
    ///
    /// The answer waits in line behind whatever output the host has sent
    /// before, and that can take a while on a slow line. So in the second half
    /// of the time anything that comes will do. In the first half it may have
    /// been on its way when the connection died.
    pub(super) async fn answers(&self, limit: Duration) -> bool {
        let mut answer = pin!(self.session.send_ping());
        // It also returns when the connection has ended instead.
        if timeout(limit / 2, answer.as_mut()).await.is_ok() {
            return self.is_up();
        }
        let before = self.heard();
        let _ = timeout(limit / 2, answer).await;
        self.is_up() && self.heard() != before
    }

    /// End it now, whatever is on its way.
    pub(super) fn cut(&self) {
        self.wire.cut();
    }

    /// End it for everybody who uses it, with a word of goodbye if it takes
    /// one.
    pub(super) async fn end(&self) {
        let goodbye = async {
            let reason = Disconnect::ByApplication;
            let _ = self.session.disconnect(reason, "", "en").await;
            while self.is_up() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        if timeout(GOODBYE_LIMIT, goodbye).await.is_err() {
            self.cut();
        }
    }
}

/// The socket of a connection, as the SSH library sees it.
///
/// The library ends a connection that nobody holds any more as soon as it gets
/// round to it. While input waits for a host that takes none in, it never
/// does, and the host goes on serving the connection. So the socket itself
/// closes when the [`Link`] says so, and a moment after the link has gone.
pub(super) struct Wire {
    socket: TcpStream,
    heard: Arc<AtomicUsize>,
    hold: Hold,
}

/// The end of a [`Wire`] that stays outside the library.
pub(super) struct WireEnd {
    heard: Arc<AtomicUsize>,
    hold: Mutex<Option<oneshot::Sender<()>>>,
}

impl WireEnd {
    pub(super) fn cut(&self) {
        let hold = self.hold.lock();
        if let Some(hold) = hold.unwrap_or_else(PoisonError::into_inner).take() {
            let _ = hold.send(());
        }
    }
}

enum Hold {
    Held(oneshot::Receiver<()>),
    LetGo(Pin<Box<Sleep>>),
    Cut,
}

/// Says whether a person is looking at the key of a host right now.
#[derive(Clone, Default)]
pub(super) struct Asking(watch::Sender<bool>);

impl Asking {
    /// Wait for the answer of whoever is asked.
    pub(super) async fn during<T>(&self, answer: impl Future<Output = T>) -> T {
        self.0.send_replace(true);
        let answer = answer.await;
        self.0.send_replace(false);
        answer
    }

    /// Returns after `limit`, which starts over when somebody has been asked.
    async fn nobody_for(&self, limit: Duration) {
        let mut asking = self.0.subscribe();
        // It cannot fail: this holds a sender.
        while timeout(limit, asking.wait_for(|asking| *asking))
            .await
            .is_ok()
        {
            let _ = asking.wait_for(|asking| !asking).await;
        }
    }
}

/// Call a host and hear who it is. `asking` is in the hands of the `handler`,
/// which looks at the key. The connection ends soon after the [`WireEnd`] has
/// gone, also when this is given up.
pub(super) async fn call<H>(
    host: &Host,
    asking: &Asking,
    handler: H,
) -> Result<(Handle<H>, WireEnd)>
where
    H: Handler<Error = Error> + Send + 'static,
{
    let call = async {
        let (wire, wire_end) = dial(host).await.map_err(russh::Error::IO)?;
        let session = russh::client::connect_stream(client_config(), wire, handler).await?;
        Ok((session, wire_end))
    };
    tokio::select! {
        biased;
        called = call => called,
        () = asking.nobody_for(GREETING_LIMIT) => Err(Error::Ssh("the call timed out".into())),
    }
}

/// Wait until a host has let us in or not.
pub(super) async fn let_in(login: impl Future<Output = Result<bool>>) -> Result<()> {
    let answer = timeout(LOGIN_LIMIT, login).await;
    if answer.map_err(|_elapsed| Error::Ssh("the login timed out".into()))?? {
        Ok(())
    } else {
        Err(Error::AuthenticationFailed)
    }
}

/// Call the addresses of a host and talk to the first that answers. Where nobody
/// does, the system gives up after a minute or more: the next address does not
/// wait for that. So a host is found whose name leads to a dead machine first,
/// or to an IPv6 address that the network here has no way to.
pub(super) async fn reach(addresses: Vec<SocketAddr>) -> io::Result<TcpStream> {
    let mut addresses = addresses.into_iter().peekable();
    let mut calls = JoinSet::new();
    let mut why = io::Error::new(io::ErrorKind::NotFound, "the host has no address");
    loop {
        if let Some(address) = addresses.next() {
            calls.spawn(TcpStream::connect(address));
        }
        let called = tokio::select! {
            called = calls.join_next() => called,
            () = tokio::time::sleep(NEXT_ADDRESS), if addresses.peek().is_some() => continue,
        };
        match called {
            Some(Ok(Ok(socket))) => return Ok(socket),
            Some(Ok(Err(error))) => why = error,
            Some(Err(gone)) => why = io::Error::other(gone),
            None => return Err(why),
        }
    }
}

/// Open a socket to a host.
pub(super) async fn dial(host: &Host) -> io::Result<(Wire, WireEnd)> {
    let addresses = lookup_host((host.hostname.as_str(), host.port)).await?;
    let socket = reach(addresses.collect()).await?;
    let heard = Arc::new(AtomicUsize::new(0));
    let (hold, held) = oneshot::channel();
    let wire = Wire {
        socket,
        heard: Arc::clone(&heard),
        hold: Hold::Held(held),
    };
    let end = WireEnd {
        heard,
        hold: Mutex::new(Some(hold)),
    };
    Ok((wire, end))
}

impl Wire {
    /// Whether it ends here. If not, the task is woken when it does.
    fn is_cut(&mut self, cx: &mut Context<'_>) -> bool {
        loop {
            self.hold = match &mut self.hold {
                Hold::Held(held) => match Pin::new(held).poll(cx) {
                    Poll::Pending => return false,
                    Poll::Ready(Ok(())) => Hold::Cut,
                    Poll::Ready(Err(_let_go)) => {
                        Hold::LetGo(Box::pin(tokio::time::sleep(GOODBYE_LIMIT)))
                    }
                },
                Hold::LetGo(moment) => match moment.as_mut().poll(cx) {
                    Poll::Pending => return false,
                    Poll::Ready(()) => Hold::Cut,
                },
                Hold::Cut => return true,
            };
        }
    }
}

impl AsyncRead for Wire {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.is_cut(cx) {
            return Poll::Ready(Ok(()));
        }
        let before = buffer.filled().len();
        let read = Pin::new(&mut self.socket).poll_read(cx, buffer);
        if buffer.filled().len() > before {
            self.heard.fetch_add(1, Ordering::Relaxed);
        }
        read
    }
}

impl AsyncWrite for Wire {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.is_cut(cx) {
            return Poll::Ready(Err(io::ErrorKind::ConnectionAborted.into()));
        }
        Pin::new(&mut self.socket).poll_write(cx, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}

/// The open connections, by host.
#[derive(Default)]
pub(super) struct Links {
    hosts: Mutex<HashMap<Uuid, HostLinks>>,
    pub(super) vault: VaultLock,
}

#[derive(Default)]
struct HostLinks {
    /// Every connection there is, whoever uses it.
    open: Vec<Weak<Link>>,
    so_far: SoFar,
    /// Those that nobody uses. The last one was used last.
    idle: Vec<Arc<Link>>,
    /// The server allows nothing beside a terminal.
    one_channel: bool,
    trying: Trying,
}

/// What has happened to the connections to a host so far, for whoever has to
/// know later whether anything has happened since.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct SoFar {
    /// How many there have been.
    opened: usize,
    /// How often all that there were have been given up.
    drained: usize,
}

/// Held by whoever is connecting to a host for a command, or to find out
/// whether it can be reached at all.
type Trying = Arc<tokio::sync::Mutex<Tried>>;

/// How attempts have ended, for those who waited meanwhile.
#[derive(Default)]
pub(super) struct Tried {
    /// When it last turned out that the host cannot be reached.
    pub(super) failed: Option<Instant>,
    /// When a person last said that it is not the right host.
    pub(super) refused: Option<Instant>,
}

impl Links {
    fn hosts(&self) -> MutexGuard<'_, HashMap<Uuid, HostLinks>> {
        self.hosts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Take note of a new connection. `before`: what [`Links::so_far`] said
    /// just before the record of the host was read. If the connections to the
    /// host have been given up since then, this one is for nothing new either.
    pub(super) fn add(&self, host_id: Uuid, link: &Arc<Link>, before: SoFar) {
        let mut hosts = self.hosts();
        let host = hosts.entry(host_id).or_default();
        if host.so_far.drained != before.drained {
            link.is_retired.store(true, Ordering::SeqCst);
        }
        host.so_far.opened += 1;
        host.open.retain(|other| other.strong_count() > 0);
        host.open.push(Arc::downgrade(link));
    }

    /// Asked for before looking for a connection, it tells whoever finds none
    /// that works whether there is a new one by then.
    pub(super) fn so_far(&self, host_id: Uuid) -> SoFar {
        let hosts = self.hosts();
        hosts
            .get(&host_id)
            .map_or_else(SoFar::default, |host| host.so_far)
    }

    /// An idle connection, which stays where it is.
    pub(super) fn idle(&self, host_id: Uuid, door: &Door) -> Option<Arc<Link>> {
        let hosts = self.hosts();
        let mut idle = hosts.get(&host_id)?.idle.iter().rev();
        idle.find(|link| link.is_fit(door)).cloned()
    }

    /// Take an idle connection, for a terminal. `agent`: the terminal wants
    /// the local SSH agent to be reachable from the host, or it must not be.
    pub(super) fn take(&self, host_id: Uuid, door: &Door, agent: bool) -> Option<Arc<Link>> {
        let mut hosts = self.hosts();
        let idle = &mut hosts.get_mut(&host_id)?.idle;
        idle.retain(|link| link.is_fit(door));
        let which = idle.iter().rposition(|link| link.agent == agent)?;
        Some(idle.remove(which))
    }

    /// A terminal is on this connection now.
    pub(super) fn lend(&self, link: &Link) {
        link.has_terminal.store(true, Ordering::SeqCst);
    }

    /// Keep a connection that nobody uses any more for whoever comes next.
    /// `false`: it is not kept, and ends when the last one who holds it lets
    /// go of it.
    pub(super) fn keep(&self, host_id: Uuid, link: &Arc<Link>) -> bool {
        let mut hosts = self.hosts();
        link.has_terminal.store(false, Ordering::SeqCst);
        // Asked with the list in hand: whoever locks the vault empties the
        // list after that, and finds this one in it or this finds the lock.
        if self.vault.is_set() || !link.is_fit(&link.door) {
            return false;
        }
        let idle = &mut hosts.entry(host_id).or_default().idle;
        idle.retain(|other| other.is_up());
        if idle.len() >= IDLE_MAX {
            idle.remove(0);
        }
        idle.push(Arc::clone(link));
        true
    }

    /// Use a connection for nothing new. It ends with what is on it now.
    pub(super) fn retire(&self, host_id: Uuid, link: &Arc<Link>) {
        link.is_retired.store(true, Ordering::SeqCst);
        if let Some(host) = self.hosts().get_mut(&host_id) {
            host.idle.retain(|other| !Arc::ptr_eq(other, link));
        }
    }

    /// Find out, with nobody waiting for it, whether a connection that was
    /// left behind is fit for use, and retire it if that does not turn out in
    /// time.
    pub(super) fn check(
        self: &Arc<Self>,
        host_id: Uuid,
        link: &Arc<Link>,
        is_fit: impl Future<Output = bool> + Send + 'static,
    ) {
        let (links, link) = (Arc::clone(self), Arc::clone(link));
        tokio::spawn(async move {
            if !timeout(ANSWER_LIMIT, is_fit).await.unwrap_or(false) {
                links.retire(host_id, &link);
            }
        });
    }

    /// The connections a command can run on, the best first. The second value
    /// says that there is a terminal on it.
    pub(super) fn for_commands(&self, host_id: Uuid, door: &Door) -> Vec<(Weak<Link>, bool)> {
        let hosts = self.hosts();
        let Some(host) = hosts.get(&host_id) else {
            return Vec::new();
        };
        let idle = host.idle.iter().rev().cloned();
        let idle = idle.map(|link| (link, false));
        let open = host.open.iter().rev().filter_map(Weak::upgrade);
        let busy = open
            .filter(|link| !host.one_channel && link.has_terminal.load(Ordering::SeqCst))
            .map(|link| (link, true));
        idle.chain(busy)
            .filter(|(link, _)| link.is_fit(door))
            .map(|(link, has_terminal)| (Arc::downgrade(&link), has_terminal))
            .collect()
    }

    /// The server has turned down a channel beside a terminal.
    pub(super) fn allows_one_channel(&self, host_id: Uuid) {
        self.hosts().entry(host_id).or_default().one_channel = true;
    }

    pub(super) fn trying(&self, host_id: Uuid) -> Trying {
        Arc::clone(&self.hosts().entry(host_id).or_default().trying)
    }

    /// Use the connections to one host, or to all of them, for nothing new.
    /// Those that have no terminal on them are given out for the caller to
    /// end. The others end with their terminals, and one that is being made
    /// right now ends with what it is made for.
    pub(super) fn drain(&self, host_id: Option<Uuid>) -> Vec<Arc<Link>> {
        let mut hosts = self.hosts();
        if let Some(host_id) = host_id {
            // The one that is being made may be the first.
            hosts.entry(host_id).or_default();
        }
        let mut drained = Vec::new();
        for (id, host) in hosts.iter_mut() {
            if host_id.is_none_or(|wanted| wanted == *id) {
                host.so_far.drained += 1;
                for link in host.open.iter().filter_map(Weak::upgrade) {
                    link.is_retired.store(true, Ordering::SeqCst);
                    if !link.has_terminal.load(Ordering::SeqCst) {
                        drained.push(link);
                    }
                }
                host.idle.clear();
            }
        }
        drained
    }
}
