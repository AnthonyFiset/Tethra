//! Sessions whose tmux client is `tmux -CC`.
//!
//! The output pump asks [`ControlFeed::read`] for the bytes to draw. Keys and
//! resizes are translated here and written to the pty as tmux commands, on a
//! queue of their own so they are not wrapped a second time.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use ssh_client_core::terminal::tmux_control::{Outcome, Session};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::pty_input;
use crate::{LocalSessions, Sessions};

/// One control-mode session the pump and the input path share.
#[derive(Clone)]
pub struct ControlFeed {
    session: Arc<Mutex<Session>>,
    commands: mpsc::UnboundedSender<Vec<u8>>,
}

impl ControlFeed {
    /// Pane bytes to draw. Commands for tmux are queued, not returned.
    pub fn read(&self, data: &[u8]) -> Vec<u8> {
        let Outcome { view, commands } = self.lock().push_output(data);
        if !commands.is_empty() {
            let _ = self.commands.send(commands);
        }
        view
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Session> {
        self.session.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Hub {
    feeds: Mutex<HashMap<Uuid, ControlFeed>>,
}

impl Hub {
    fn register(
        &self,
        id: Uuid,
        cols: u32,
        rows: u32,
        remote: Sessions,
        local: LocalSessions,
    ) -> ControlFeed {
        let (commands, mut incoming) = mpsc::unbounded_channel();
        let feed = ControlFeed {
            session: Arc::new(Mutex::new(Session::new(clamp_u16(cols), clamp_u16(rows)))),
            commands,
        };
        self.feeds
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id, feed.clone());
        tokio::spawn(async move {
            while let Some(data) = incoming.recv().await {
                if data.is_empty() {
                    continue;
                }
                // Already a tmux command. Callers translate keys before `write`;
                // this queue must not do it again.
                let _ = pty_input::write(&remote, &local, id, data).await;
            }
        });
        feed
    }

    fn encode_input(&self, id: Uuid, data: Vec<u8>) -> Vec<u8> {
        let feeds = self.feeds.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(feed) = feeds.get(&id) else {
            return data;
        };
        match feed.lock().push_input(&data) {
            // Not latched: the shell is still the client.
            None => data,
            Some(wire) => wire,
        }
    }

    fn resize_command(&self, id: Uuid, cols: u32, rows: u32) -> Option<Vec<u8>> {
        let feeds = self.feeds.lock().unwrap_or_else(PoisonError::into_inner);
        let feed = feeds.get(&id)?;
        let line = feed.lock().resize(clamp_u16(cols), clamp_u16(rows));
        if line.is_empty() { None } else { Some(line) }
    }

    fn remove(&self, id: Uuid) {
        self.feeds
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&id);
    }
}

fn clamp_u16(value: u32) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX).max(1)
}

fn hub() -> &'static Hub {
    static HUB: OnceLock<Hub> = OnceLock::new();
    HUB.get_or_init(|| Hub {
        feeds: Mutex::new(HashMap::new()),
    })
}

/// Start translating `id`. The feed is what the output pump reads with.
pub fn register(
    id: Uuid,
    cols: u32,
    rows: u32,
    remote: Sessions,
    local: LocalSessions,
) -> ControlFeed {
    hub().register(id, cols, rows, remote, local)
}

/// Keys for the pty. Unchanged when `id` is not a control-mode session.
pub fn encode_input(id: Uuid, data: Vec<u8>) -> Vec<u8> {
    hub().encode_input(id, data)
}

/// `refresh-client -C`, once tmux is the client. `None` until then, or when
/// `id` is not in control mode: the size is remembered for the moment it is.
pub fn resize_command(id: Uuid, cols: u32, rows: u32) -> Option<Vec<u8>> {
    hub().resize_command(id, cols, rows)
}

pub fn remove(id: Uuid) {
    hub().remove(id);
}
