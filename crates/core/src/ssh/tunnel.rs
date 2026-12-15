//! Local (`-L`) and remote (`-R`) TCP port forwarding.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{ChannelOpenHandle, Handle, Msg, Session};
use russh::keys::PrivateKeyWithHashAlg;
use russh::{Channel, Disconnect};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use uuid::Uuid;

use super::approval::{Action, ApprovalGate};
use super::fingerprint::presented_from_public_key;
use super::links::{Asking, WireEnd, call, let_in};
use super::session::{AuthProvider, HostKeyDecision, HostKeyPolicy, HostStore, load_private_key};
use crate::model::{AuthMaterial, KnownHostKey, TunnelDefinition, TunnelDirection};
use crate::{Error, Result};

/// Live tunnel state for UI / IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelState {
    Starting,
    Active,
    Error,
    Stopped,
}

/// Handle that keeps a tunnel alive until [`TunnelHandle::stop`], or until its
/// connection ends.
pub struct TunnelHandle {
    stop: Option<oneshot::Sender<()>>,
    join: Option<tokio::task::JoinHandle<()>>,
    /// Closed once it is over.
    runs: watch::Receiver<()>,
    /// Bound port actually listening (local) or granted by remote (remote).
    pub bound_port: u16,
}

impl TunnelHandle {
    /// Whether nothing goes through it any more.
    pub fn is_over(&self) -> bool {
        self.runs.has_changed().is_err()
    }

    /// Returns once it is over, whoever has ended it. Its port is free then.
    pub fn over(&self) -> impl Future<Output = ()> + Send + use<> {
        let mut runs = self.runs.clone();
        async move { while runs.changed().await.is_ok() {} }
    }

    pub async fn stop(mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(join) = self.join.take() {
            let _ = join.await;
        }
    }
}

impl Drop for TunnelHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(join) = self.join.take() {
            join.abort();
        }
    }
}

/// How long a host may take to let a tunnel go. Whoever stops one waits for it,
/// and a host that cannot be reached any more never answers.
const GOODBYE_LIMIT: Duration = Duration::from_secs(1);

/// How long to wait when a call could not be taken. It stays in line.
const ACCEPT_PAUSE: Duration = Duration::from_millis(100);

async fn say_goodbye(goodbye: impl Future<Output = std::result::Result<(), russh::Error>>) {
    let _ = tokio::time::timeout(GOODBYE_LIMIT, goodbye).await;
}

/// Opens a dedicated SSH connection and starts one tunnel.
pub struct TunnelOpener {
    hosts: Arc<dyn HostStore>,
    auth: Arc<dyn AuthProvider>,
    policy: Arc<dyn HostKeyPolicy>,
    gate: Arc<dyn ApprovalGate>,
}

impl TunnelOpener {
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
        }
    }

    pub async fn start(&self, host_id: Uuid, def: &TunnelDefinition) -> Result<TunnelHandle> {
        self.gate.approve(&Action::Tunnel { host_id }).await?;

        match def.direction {
            TunnelDirection::Local => self.start_local(host_id, def).await,
            TunnelDirection::Remote => self.start_remote(host_id, def).await,
        }
    }

    async fn start_local(&self, host_id: Uuid, def: &TunnelDefinition) -> Result<TunnelHandle> {
        let bind = format!("{}:{}", def.bind_addr(), def.bind_port);
        let listener = TcpListener::bind(&bind).await.map_err(|err| {
            if err.kind() == std::io::ErrorKind::AddrInUse {
                Error::Tunnel(format!("local port {} is already in use", def.bind_port))
            } else {
                Error::Tunnel(format!("could not listen on {bind}: {err}"))
            }
        })?;
        let bound_port = listener.local_addr()?.port();

        let (forward_tx, mut forward_rx) = mpsc::unbounded_channel::<Channel<Msg>>();
        let (session, wire_end) = self.connect(host_id, forward_tx).await?;
        let session = Arc::new(session);

        let target_host = def.target_host.clone();
        let target_port = u32::from(def.target_port);
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let (running, runs) = watch::channel(());

        let join = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    // The host forwards nothing through this one. The queue
                    // closes with the connection.
                    unasked = forward_rx.recv() => if unasked.is_none() { break },
                    accepted = listener.accept() => {
                        let Ok((socket, peer)) = accepted else {
                            // No more files may be opened, most likely.
                            tokio::time::sleep(ACCEPT_PAUSE).await;
                            continue;
                        };
                        let session = Arc::clone(&session);
                        let target_host = target_host.clone();
                        tokio::spawn(async move {
                            if let Err(err) = pipe_local_connection(
                                session,
                                socket,
                                peer,
                                &target_host,
                                target_port,
                            )
                            .await
                            {
                                tracing::debug!(error = %err, "local tunnel connection ended");
                            }
                        });
                    }
                }
            }
            drop(listener);
            say_goodbye(session.disconnect(Disconnect::ByApplication, "tunnel stopped", "en"))
                .await;
            drop((wire_end, running));
        });

        Ok(TunnelHandle {
            stop: Some(stop_tx),
            join: Some(join),
            runs,
            bound_port,
        })
    }

    async fn start_remote(&self, host_id: Uuid, def: &TunnelDefinition) -> Result<TunnelHandle> {
        let (forward_tx, mut forward_rx) = mpsc::unbounded_channel::<Channel<Msg>>();
        let (session, wire_end) = self.connect(host_id, forward_tx).await?;
        let session = Arc::new(session);

        let bind_addr = def.bind_addr().to_string();
        let requested_port = u32::from(def.bind_port);
        let bound_port = session
            .tcpip_forward(bind_addr.clone(), requested_port)
            .await
            .map_err(|err| {
                Error::Tunnel(format!(
                    "remote refused the forward on {bind_addr}:{requested_port} — \
                     the server may have AllowTcpForwarding disabled ({err})"
                ))
            })?;
        let bound_port = if bound_port == 0 {
            def.bind_port
        } else {
            bound_port as u16
        };

        let target_host = def.target_host.clone();
        let target_port = def.target_port;
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let (running, runs) = watch::channel(());
        let cancel_addr = bind_addr.clone();
        let cancel_port = u32::from(bound_port);

        let join = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = forward_rx.recv() => {
                        let Some(channel) = msg else { break };
                        let target_host = target_host.clone();
                        tokio::spawn(async move {
                            if let Err(err) =
                                pipe_remote_connection(channel, &target_host, target_port).await
                            {
                                tracing::debug!(error = %err, "remote tunnel connection ended");
                            }
                        });
                    }
                }
            }
            say_goodbye(async {
                let _ = session.cancel_tcpip_forward(cancel_addr, cancel_port).await;
                session
                    .disconnect(Disconnect::ByApplication, "tunnel stopped", "en")
                    .await
            })
            .await;
            drop((wire_end, running));
        });

        Ok(TunnelHandle {
            stop: Some(stop_tx),
            join: Some(join),
            runs,
            bound_port,
        })
    }

    /// Connect to a host and log in. The connection ends soon after the
    /// [`WireEnd`] has gone.
    async fn connect(
        &self,
        host_id: Uuid,
        forward_tx: mpsc::UnboundedSender<Channel<Msg>>,
    ) -> Result<(Handle<TunnelHandler>, WireEnd)> {
        let host = self.hosts.get(host_id).await?;
        let auth = self.auth.credentials_for(&host).await?;

        let accepted = Arc::new(Mutex::new(None));
        let asking = Asking::default();
        let handler = TunnelHandler {
            host_id,
            known: host.known_host_key.clone(),
            policy: Arc::clone(&self.policy),
            asking: asking.clone(),
            accepted: Arc::clone(&accepted),
            forward_tx,
        };

        let (mut session, wire_end) = call(&host, &asking, handler).await?;

        if let Some(key) = accepted.lock().await.take() {
            self.hosts.set_known_host_key(host_id, key).await?;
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
                    let username = &host.username;
                    super::session::authenticate_with_default_keys(&mut session, username).await?
                }
            })
        };
        let_in(login).await?;

        Ok((session, wire_end))
    }
}

struct TunnelHandler {
    host_id: Uuid,
    known: Option<KnownHostKey>,
    policy: Arc<dyn HostKeyPolicy>,
    /// Held while the policy makes up its mind.
    asking: Asking,
    accepted: Arc<Mutex<Option<KnownHostKey>>>,
    forward_tx: mpsc::UnboundedSender<Channel<Msg>>,
}

impl russh::client::Handler for TunnelHandler {
    type Error = Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        // A certificate is judged by the key it certifies, which is what a
        // known host recorded when the server sent that key on its own.
        let server_public_key = server_public_key.public_key();
        let presented = presented_from_public_key(&server_public_key);

        if let Some(known) = &self.known {
            if known.algorithm == presented.algorithm
                && known.fingerprint_sha256 == presented.fingerprint_sha256
            {
                return Ok(true);
            }
            return Err(Error::HostKeyMismatch {
                expected_fingerprint: known.fingerprint_sha256.clone(),
                presented_fingerprint: presented.fingerprint_sha256.clone(),
            });
        }

        let decision = self
            .policy
            .decide(self.host_id, &presented, self.known.as_ref());
        match self.asking.during(decision).await? {
            HostKeyDecision::AcceptAndRemember => {
                let known = presented.to_known();
                *self.accepted.lock().await = Some(known);
                Ok(true)
            }
            HostKeyDecision::AcceptOnce => Ok(true),
            HostKeyDecision::Reject => Err(Error::HostKeyRejected),
        }
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        _connected_address: &str,
        _connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> std::result::Result<(), Self::Error> {
        reply.accept().await;
        let _ = self.forward_tx.send(channel);
        Ok(())
    }
}

async fn pipe_local_connection(
    session: Arc<Handle<TunnelHandler>>,
    mut socket: TcpStream,
    peer: SocketAddr,
    target_host: &str,
    target_port: u32,
) -> Result<()> {
    let channel = session
        .channel_open_direct_tcpip(
            target_host,
            target_port,
            peer.ip().to_string(),
            u32::from(peer.port()),
        )
        .await
        .map_err(|err| {
            Error::Tunnel(format!(
                "could not open tunnel to {target_host}:{target_port}: {err}"
            ))
        })?;

    let mut stream = channel.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
    Ok(())
}

async fn pipe_remote_connection(
    channel: Channel<Msg>,
    target_host: &str,
    target_port: u16,
) -> Result<()> {
    let addr = format!("{target_host}:{target_port}");
    let mut local = TcpStream::connect(&addr).await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::ConnectionRefused {
            Error::Tunnel(format!("target connection refused at {addr}"))
        } else {
            Error::Tunnel(format!("could not connect to local target {addr}: {err}"))
        }
    })?;

    let mut stream = channel.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut local, &mut stream).await;
    Ok(())
}

// Tunnels here are opened through a Unix login shell.
#[cfg(all(test, unix))]
mod tests {
    use std::time::Instant;

    use super::super::links_tests::{says_only, time_passes};
    use super::super::session_end_tests::SOON;
    use super::super::test_server::{Line, TestServer, listen};
    use super::super::{AlwaysApprove, InMemoryHostStore, StaticAuthProvider, TofuHostKeyPolicy};
    use super::*;
    use crate::model::Host;

    /// Whoever opens the next terminal on the host waits for this.
    #[tokio::test]
    async fn a_tunnel_stops_soon_when_its_host_has_gone_silent() {
        let server = TestServer::start().await;
        let (opener, host_id) = server.tunnels().await;
        let free = listen().await.local_addr().expect("its address").port();
        let tunnels = [
            TunnelDefinition::new_local(free, 80),
            TunnelDefinition {
                direction: TunnelDirection::Remote,
                ..TunnelDefinition::new_local(8080, 80)
            },
        ];
        for (which, def) in tunnels.iter().enumerate() {
            let tunnel = opener.start(host_id, def).await.expect("it starts");
            server.set_line(which, Line::Silent).await;

            let begun = Instant::now();
            let stopped = tokio::time::timeout(Duration::from_secs(10), tunnel.stop()).await;
            assert!(stopped.is_ok(), "{:?} held up its end", def.direction);
            assert!(
                begun.elapsed() < Duration::from_secs(3),
                "{:?}",
                begun.elapsed()
            );
        }
        // Another test may take it for a moment.
        let free_again = async {
            while TcpListener::bind(("127.0.0.1", free)).await.is_err() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let free_again = tokio::time::timeout(Duration::from_secs(30), free_again).await;
        assert!(free_again.is_ok(), "somebody still listens there");
    }

    /// The terminals of the host have connections of their own, and go on.
    #[tokio::test]
    async fn a_tunnel_is_over_when_its_connection_is() {
        let server = TestServer::start().await;
        let (opener, host_id) = server.tunnels().await;
        let free = listen().await.local_addr().expect("its address").port();
        let tunnels = [
            TunnelDefinition::new_local(free, 80),
            TunnelDefinition {
                direction: TunnelDirection::Remote,
                ..TunnelDefinition::new_local(8080, 80)
            },
        ];
        for (which, def) in tunnels.iter().enumerate() {
            let tunnel = opener.start(host_id, def).await.expect("it starts");
            assert!(!tunnel.is_over());

            server.hang_up(which).await;

            let over = tokio::time::timeout(SOON, tunnel.over()).await;
            assert!(over.is_ok(), "{:?} goes on", def.direction);
            assert!(tunnel.is_over());
        }
        // Its port is free, and this time somebody here ends it.
        let tunnel = opener.start(host_id, &tunnels[0]).await.expect("it starts");
        let over = tunnel.over();
        tunnel.stop().await;
        assert!(tokio::time::timeout(SOON, over).await.is_ok());
    }

    /// Nobody else would end the connection that it was making.
    #[tokio::test]
    async fn a_tunnel_gives_up_on_a_host_that_does_not_say_who_it_is() {
        let (port, mut hears) = says_only(b"SSH-2.0-OpenSSH_9.6\r\n").await;
        let hosts = Arc::new(InMemoryHostStore::new());
        let host = Host::new("a host", "127.0.0.1", "tester").with_port(port);
        let host_id = hosts.insert(host).await;
        let opener = TunnelOpener::new(
            hosts,
            Arc::new(StaticAuthProvider::password("any")),
            Arc::new(TofuHostKeyPolicy),
            Arc::new(AlwaysApprove),
        );
        let starting = tokio::spawn(async move {
            let def = TunnelDefinition {
                direction: TunnelDirection::Remote,
                ..TunnelDefinition::new_local(8080, 80)
            };
            opener.start(host_id, &def).await.map(|_| ())
        });
        assert_eq!(hears.recv().await, Some("called"));

        time_passes(Duration::from_secs(31)).await;
        let started = tokio::time::timeout(SOON, starting).await;
        let started = started.expect("it ends").expect("no panic");
        let Err(Error::Ssh(message)) = started else {
            panic!("{started:?}");
        };
        assert!(message.contains("timed out"), "{message}");
        let gone = tokio::time::timeout(SOON, hears.recv()).await;
        assert_eq!(gone, Ok(Some("gone")));
    }

    #[test]
    fn bind_addr_respects_allow_lan() {
        let mut def = TunnelDefinition::new_local(8080, 8080);
        assert_eq!(def.bind_addr(), "127.0.0.1");
        def.allow_lan = true;
        assert_eq!(def.bind_addr(), "0.0.0.0");
    }
}
