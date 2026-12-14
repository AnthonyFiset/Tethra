//! Safe Tauri glue for the native macOS Metal GPU terminal engine.
//!
//! All AppKit / Metal / CoreText `unsafe` lives inside `crates/terminal-metal`;
//! this module stays 100% `#![forbid(unsafe_code)]`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ssh_client_core::model::PtySize;
use ssh_client_core::ssh::SessionManager;
use ssh_client_core::vault::Vault;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use terminal_metal::paste::{PASTE_MAX_BYTES, PASTE_PIECE_BYTES, paste_pieces};
use terminal_metal::{
    Clipboard, ClipboardNotice, NativeTerminalAction, NativeTerminalConfig, NativeTerminalEvent,
    NativeTerminalManager, PaneActivity, PaneFacts, PasteOutcome, PasteReason, SystemClipboard,
    TerminalRect,
};
use tokio::sync::{mpsc, oneshot};
use ts_rs::TS;
use uuid::Uuid;

use crate::mux::{PaneState, PaneStateDto};
use crate::session_cmds::{may_be_written, mux_pane_state, refuse_locked};
use crate::{AppState, LocalSessions, Sessions, parse_uuid, redacted_error};

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct NativeSearchResultDto {
    pub active_index: usize,
    pub total: usize,
}

/// Why a paste is held until the user has agreed to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativePasteReasonDto {
    /// The receiver would run each line as it arrives.
    Multiline,
    /// Control codes were taken out of text bound for such a receiver.
    ControlsRemoved,
    /// Such a receiver would take a TAB in the text as the Tab key.
    Tab,
    /// The text is larger than a paste goes through unasked.
    Large,
}

impl From<PasteReason> for NativePasteReasonDto {
    fn from(reason: PasteReason) -> Self {
        match reason {
            PasteReason::Multiline => Self::Multiline,
            PasteReason::ControlsRemoved => Self::ControlsRemoved,
            PasteReason::Tab => Self::Tab,
            PasteReason::Large => Self::Large,
        }
    }
}

impl From<NativePasteReasonDto> for PasteReason {
    fn from(reason: NativePasteReasonDto) -> Self {
        match reason {
            NativePasteReasonDto::Multiline => Self::Multiline,
            NativePasteReasonDto::ControlsRemoved => Self::ControlsRemoved,
            NativePasteReasonDto::Tab => Self::Tab,
            NativePasteReasonDto::Large => Self::Large,
        }
    }
}

/// What became of a paste into a native terminal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativePasteOutcomeDto {
    /// On its way to the PTY, behind everything that was sent before it.
    Sent { bytes: usize },
    /// Nothing was written: the user has to agree first. `text` is what
    /// would be written, with LF line ends: what they are shown and what is
    /// pasted when they agree. `lines` and `bytes` are its own.
    NeedsConfirm {
        text: String,
        lines: usize,
        bytes: usize,
        removed: usize,
        reasons: Vec<NativePasteReasonDto>,
    },
    /// Nothing was left to paste.
    Empty,
    /// Refused: larger than a paste may be.
    TooLarge { bytes: usize },
    /// The native engine has no such session.
    NoSession,
}

impl From<PasteOutcome> for NativePasteOutcomeDto {
    fn from(outcome: PasteOutcome) -> Self {
        match outcome {
            PasteOutcome::Sent { bytes } => Self::Sent { bytes },
            PasteOutcome::NeedsConfirm {
                text,
                lines,
                removed,
                reasons,
            } => Self::NeedsConfirm {
                bytes: text.len(),
                text,
                lines,
                removed,
                reasons: reasons.into_iter().map(Into::into).collect(),
            },
            PasteOutcome::Empty => Self::Empty,
            PasteOutcome::TooLarge { bytes } => Self::TooLarge { bytes },
            PasteOutcome::NoSession => Self::NoSession,
        }
    }
}

/// What a program in a native terminal did with the clipboard through OSC 52,
/// or tried to. It carries sizes and never the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum NativeClipboardNoticeDto {
    /// Text was put on the clipboard. `chars` counts characters, as the
    /// notice of the xterm.js terminal does: an emoji is one, not the two
    /// units of a string's `length`.
    Written { chars: usize, bytes: usize },
    /// A write was refused: the setting lets programs do nothing with the
    /// clipboard.
    WriteRefused { bytes: usize },
    /// A write was refused: it was larger than 1 MiB.
    WriteTooLarge { bytes: usize },
    /// A write was allowed, but the system did not carry it out.
    WriteFailed { bytes: usize },
    /// The clipboard was read, which the setting allows.
    Read { bytes: usize },
    /// A read was answered with nothing: the clipboard held more than 1 MiB.
    ReadTooLarge { bytes: usize },
    /// A read was refused. The program got no answer.
    ReadRefused,
}

impl From<ClipboardNotice> for NativeClipboardNoticeDto {
    fn from(notice: ClipboardNotice) -> Self {
        match notice {
            ClipboardNotice::Written { chars, bytes } => Self::Written { chars, bytes },
            ClipboardNotice::WriteRefused { bytes } => Self::WriteRefused { bytes },
            ClipboardNotice::WriteTooLarge { bytes } => Self::WriteTooLarge { bytes },
            ClipboardNotice::WriteFailed { bytes } => Self::WriteFailed { bytes },
            ClipboardNotice::Read { bytes } => Self::Read { bytes },
            ClipboardNotice::ReadTooLarge { bytes } => Self::ReadTooLarge { bytes },
            ClipboardNotice::ReadRefused => Self::ReadRefused,
        }
    }
}

/// What the UI is told about a native terminal. Fields are camelCase on the
/// wire, like every other payload the UI reads: it finds the pane an event is
/// for by `sessionId`.
#[derive(Clone, Debug, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
enum NativeUiEvent {
    Focused {
        session_id: String,
    },
    Blurred {
        session_id: String,
    },
    Resized {
        session_id: String,
        cols: u32,
        rows: u32,
    },
    Cwd {
        session_id: String,
        cwd: String,
    },
    GitBranch {
        session_id: String,
        branch: String,
    },
    Action {
        session_id: String,
        action: NativeTerminalAction,
    },
    /// The session's view stopped drawing; its terminal state is intact.
    RenderFault {
        session_id: String,
    },
    /// Something typed, pasted or answered did not reach the PTY. What comes
    /// after it may not either: this is not repeated until input gets through
    /// again.
    InputError {
        session_id: String,
        message: String,
    },
    /// A program used the clipboard, or was refused.
    Clipboard {
        session_id: String,
        notice: NativeClipboardNoticeDto,
    },
}

/// Takes what the UI is told.
type UiEvents = Arc<dyn Fn(NativeUiEvent) + Send + Sync>;

pub fn build_manager(
    app: AppHandle,
    sessions: Sessions,
    local_sessions: LocalSessions,
) -> Arc<NativeTerminalManager> {
    let events = app.clone();
    let ui: UiEvents = Arc::new(move |event| {
        let _ = events.emit("native-terminal-event", event);
    });
    let ptys = SessionPtys {
        remote: sessions,
        local: local_sessions,
    };
    let input = InputRouter::new(Arc::clone(&ui), ptys);
    // Commands that write to a native terminal take it from here.
    app.manage(input.clone());
    // The app's state is put together after this, and around the manager.
    let behind = app.clone();
    let locks: Locks = Arc::new(move || {
        let state = behind.try_state::<AppState>()?;
        Some(Arc::clone(&state.manager))
    });
    let asked = app.clone();
    let panes = move |session_id, connection| {
        find_out_about_pane(asked.clone(), session_id, connection);
    };
    let vault = move || {
        let state = app.try_state::<AppState>()?;
        Some(Arc::clone(state.repo.vault()))
    };
    let clipboard = ShutByLock {
        clipboard: SystemClipboard,
        locks: Arc::clone(&locks),
    };
    NativeTerminalManager::with_clipboard(
        event_sink(ui, input, vault, locks, panes),
        Arc::new(clipboard),
    )
}

/// Asks the host what the pane of a session is doing that has its connection
/// back, and tells the engine. It travels beside the PTY, as every question
/// about a pane does: nothing is typed. `connection`: the one that the engine
/// asks about. The session may have another one when the answer comes.
fn find_out_about_pane(app: AppHandle, session_id: Uuid, connection: u64) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let said = mux_pane_state(app.state(), session_id.to_string()).await;
        state
            .native_terminal
            .pane_is(session_id, connection, pane_facts(said.ok()));
    });
}

/// What the engine makes use of in the answer about a pane. None: there is no
/// such session any more, or the vault is locked, which has closed it.
fn pane_facts(said: Option<PaneStateDto>) -> PaneFacts {
    let Some(pane) = said else {
        return PaneFacts {
            lost: true,
            ..PaneFacts::default()
        };
    };
    PaneFacts {
        lost: false,
        no_tmux: pane.state == PaneState::NoTmux,
        activity: match pane.state {
            PaneState::Prompt => PaneActivity::Prompt,
            PaneState::Running => PaneActivity::Running,
            PaneState::Tui => PaneActivity::Tui,
            PaneState::Unknown | PaneState::Gone | PaneState::NoTmux => PaneActivity::Unknown,
        },
        session_age: pane.session_age.map(Duration::from_secs),
    }
}

/// Gives what knows whether the vault is locked, once there is something.
type Locks = Arc<dyn Fn() -> Option<Arc<SessionManager>> + Send + Sync>;

fn is_locked(locks: &Locks) -> bool {
    locks().is_some_and(|manager| manager.is_locked())
}

/// The clipboard as the native terminals have it. The shells of this computer
/// live on behind the lock screen, and what runs in them could read it there
/// and change it.
struct ShutByLock<C> {
    clipboard: C,
    locks: Locks,
}

impl<C: Clipboard> Clipboard for ShutByLock<C> {
    fn read(&self) -> Option<String> {
        if is_locked(&self.locks) {
            return None;
        }
        self.clipboard.read()
    }

    fn write(&self, text: &str) -> bool {
        !is_locked(&self.locks) && self.clipboard.write(text)
    }
}

/// What becomes of each event of a native terminal. Behind the lock screen
/// nothing that was typed reaches a shell, only a terminal's own answers do.
fn event_sink(
    ui: UiEvents,
    input: InputRouter,
    vault: impl Fn() -> Option<Arc<Vault>> + Send + Sync + 'static,
    locks: Locks,
    panes: impl Fn(Uuid, u64) + Send + Sync + 'static,
) -> impl Fn(NativeTerminalEvent) + Send + Sync + 'static {
    move |event| match event {
        NativeTerminalEvent::Input { session_id, data } => {
            if locks().is_none_or(|manager| may_be_written(&manager, &data).is_ok()) {
                input.send(session_id, PtyMsg::Data(data));
            }
        }
        NativeTerminalEvent::Resize {
            session_id,
            cols,
            rows,
        } => {
            input.send(session_id, PtyMsg::Resize { cols, rows });
        }
        NativeTerminalEvent::UserActivity => {
            // Keys typed in a native view never pass the web view, which
            // reports for everything else.
            if let Some(vault) = vault() {
                tauri::async_runtime::spawn(async move {
                    crate::session_cmds::note_user_activity(&vault).await;
                });
            }
        }
        NativeTerminalEvent::Disposed { session_id } => input.close(session_id),
        NativeTerminalEvent::Focused { session_id } => {
            ui(NativeUiEvent::Focused {
                session_id: session_id.to_string(),
            });
        }
        NativeTerminalEvent::Blurred { session_id } => {
            ui(NativeUiEvent::Blurred {
                session_id: session_id.to_string(),
            });
        }
        NativeTerminalEvent::Cwd { session_id, cwd } => {
            ui(NativeUiEvent::Cwd {
                session_id: session_id.to_string(),
                cwd,
            });
        }
        NativeTerminalEvent::GitBranch { session_id, branch } => {
            ui(NativeUiEvent::GitBranch {
                session_id: session_id.to_string(),
                branch,
            });
        }
        NativeTerminalEvent::Clipboard { session_id, notice } => {
            // The clipboard itself is the engine's business. The UI is told,
            // so that the user can be: not behind the lock screen, where it
            // was shut and nobody is to hear what runs there.
            if !is_locked(&locks) {
                ui(NativeUiEvent::Clipboard {
                    session_id: session_id.to_string(),
                    notice: notice.into(),
                });
            }
        }
        NativeTerminalEvent::Action { session_id, action } => {
            ui(NativeUiEvent::Action {
                session_id: session_id.to_string(),
                action,
            });
        }
        NativeTerminalEvent::AsksAboutPane {
            session_id,
            connection,
        } => panes(session_id, connection),
        NativeTerminalEvent::RenderFault { session_id } => {
            tracing::error!(
                %session_id,
                "the native terminal view stopped drawing after repeated render failures"
            );
            ui(NativeUiEvent::RenderFault {
                session_id: session_id.to_string(),
            });
        }
    }
}

// ── Input ────────────────────────────────────────────────────────────────────

/// The most input that waits for one PTY. Two of the largest pastes fit, so
/// what a person sends stays below it. It is there for a program that asks
/// the terminal questions without end and reads none of the answers: they
/// would fill the memory, and every other session would go down with it.
const MAX_WAITING_BYTES: usize = 2 * PASTE_MAX_BYTES;

/// How long input waits for a session that is not in the tables yet.
const OPENING: Duration = Duration::from_secs(2);

/// The first and the longest pause before a PTY is tried again.
const FIRST_PAUSE: Duration = Duration::from_millis(1);
const LONGEST_PAUSE: Duration = Duration::from_millis(20);

/// Why input did not reach a PTY, for the UI to show. The first is what
/// `terminal_input` answers in the same case.
const NO_SESSION: &str = "terminal session not found";
const NOT_READ: &str = "the program in the terminal is not reading its input";

/// Something for a session's PTY.
pub enum PtyMsg {
    Data(Vec<u8>),
    Resize {
        cols: u32,
        rows: u32,
    },
    /// Answered when everything before it has been dealt with. The error says
    /// why the last input before it did not reach the PTY.
    Written(oneshot::Sender<Result<(), String>>),
}

/// Carries what the native terminals have for their PTYs: keys, pastes, mouse
/// and focus reports, the terminal's replies to programs, and new sizes.
///
/// Each session has one queue and one task that empties it. A message is in
/// the queue when [`send`](Self::send) returns, so the order of the calls is
/// the order of the writes. Nothing on the way to the queue may go through a
/// task: the runtime runs tasks in whatever order suits it, and characters
/// typed quickly have changed places that way.
///
/// Input that does not reach the PTY is not lost in silence: the UI hears of
/// it through [`NativeUiEvent::InputError`], once until input gets through
/// again. What was sent behind it without knowing of the loss is lost with
/// it: an Enter is not written when the paste before it was cut short.
///
/// There is no reply gate here. A reply is written when its turn comes, like
/// a key, also when the program that asked for it has ended by then. Nothing
/// in this queue holds such a reply back or drops it, so it can still end up
/// typed at the prompt that follows.
///
/// A write says nothing about whether anybody is at the keyboard, because
/// replies are written here as well. This is no place to count somebody as
/// present: a program that asks for a reply now and then would keep the vault
/// unlocked.
#[derive(Clone)]
pub struct InputRouter {
    queues: Arc<Mutex<HashMap<Uuid, Queue>>>,
    ptys: SessionPtys,
    ui: UiEvents,
    /// The most bytes that wait for one PTY: [`MAX_WAITING_BYTES`].
    most: usize,
}

/// The sending end of one session's queue.
struct Queue {
    messages: mpsc::UnboundedSender<PtyMsg>,
    /// How many bytes of input are in the queue or being written.
    waiting: Arc<AtomicUsize>,
    /// Input was turned away since the queue was last empty.
    overflowed: bool,
}

impl InputRouter {
    fn new(ui: UiEvents, ptys: SessionPtys) -> Self {
        Self {
            queues: Arc::default(),
            ptys,
            ui,
            most: MAX_WAITING_BYTES,
        }
    }

    /// Puts `msg` behind everything that was sent for the session before. It
    /// waits for nothing, so the main thread can call it.
    pub fn send(&self, session_id: Uuid, msg: PtyMsg) {
        if let Some(reason) = self.queue(session_id, msg) {
            report_lost_input(&self.ui, session_id, reason);
        }
    }

    /// Queues `msg` and gives back what the UI has to hear about it: nothing,
    /// unless it was turned away and that has not been said yet.
    fn queue(&self, session_id: Uuid, msg: PtyMsg) -> Option<&'static str> {
        let size = match &msg {
            PtyMsg::Data(data) => data.len(),
            PtyMsg::Resize { .. } | PtyMsg::Written(_) => 0,
        };
        let mut queues = self.queues();
        let queue = queues
            .entry(session_id)
            .or_insert_with(|| self.open(session_id));
        let waiting = queue.waiting.load(Ordering::Relaxed);
        if waiting == 0 {
            queue.overflowed = false;
        }
        let no_room = waiting.saturating_add(size) > self.most;
        if size > 0 && (no_room || queue.overflowed) {
            // Turned away whole: half a paste would do more harm than none.
            // An Enter without the paste before it would as well, and there
            // may be room for that one. So nothing gets in until the queue is
            // empty.
            let said = std::mem::replace(&mut queue.overflowed, true);
            return (!said).then_some(NOT_READ);
        }
        queue.waiting.fetch_add(size, Ordering::Relaxed);
        if queue.messages.send(msg).is_err() {
            // The task is gone although the session is not. The next message
            // starts another one.
            queues.remove(&session_id);
            return Some(NO_SESSION);
        }
        None
    }

    /// Waits until the PTY has taken everything that was sent for the session
    /// before this call. The error says why the last of it was not taken. What
    /// was lost before other input got through again is not in the answer, so
    /// this is called right behind the input it is about.
    ///
    /// A session without a queue is an error too, be it closed or one that
    /// nothing was ever sent for: there is no telling the two apart here.
    pub async fn written(&self, session_id: Uuid) -> Result<(), String> {
        let answer = {
            let queues = self.queues();
            let queue = queues.get(&session_id).ok_or(NO_SESSION)?;
            if queue.overflowed {
                return Err(NOT_READ.into());
            }
            let (asked, answer) = oneshot::channel();
            let _ = queue.messages.send(PtyMsg::Written(asked));
            answer
        };
        answer.await.unwrap_or_else(|_| Err(NO_SESSION.into()))
    }

    /// Ends the session's queue. What is left in it is still written as long
    /// as the PTY is there and has room; nothing is waited for any more.
    fn close(&self, session_id: Uuid) {
        self.queues().remove(&session_id);
    }

    fn open(&self, session_id: Uuid) -> Queue {
        let (messages, queue) = mpsc::unbounded_channel();
        let waiting = Arc::<AtomicUsize>::default();
        let writer = QueueWriter {
            session_id,
            queue,
            ahead: None,
            waiting: Arc::clone(&waiting),
            ptys: self.ptys.clone(),
            ui: Arc::clone(&self.ui),
            opening: Some(Instant::now() + OPENING),
            failure: None,
        };
        tauri::async_runtime::spawn(writer.run());
        Queue {
            messages,
            waiting,
            overflowed: false,
        }
    }

    fn queues(&self) -> MutexGuard<'_, HashMap<Uuid, Queue>> {
        self.queues.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn report_lost_input(ui: &UiEvents, session_id: Uuid, reason: &str) {
    tracing::warn!(%session_id, reason, "terminal input did not reach the PTY");
    ui(NativeUiEvent::InputError {
        session_id: session_id.to_string(),
        message: reason.into(),
    });
}

/// Empties one session's queue into its PTY.
struct QueueWriter {
    session_id: Uuid,
    queue: mpsc::UnboundedReceiver<PtyMsg>,
    /// A message that was taken out of the queue and is not dealt with yet.
    ahead: Option<PtyMsg>,
    waiting: Arc<AtomicUsize>,
    ptys: SessionPtys,
    ui: UiEvents,
    /// Until when the session may still turn up in the tables. None once it
    /// was there.
    opening: Option<Instant>,
    /// Why the last input did not reach the PTY, if it did not.
    failure: Option<String>,
}

impl QueueWriter {
    async fn run(mut self) {
        while let Some(msg) = self.next().await {
            match msg {
                PtyMsg::Data(data) => {
                    // Control mode turns keys into send-keys. A session that
                    // is not one gets the bytes back unchanged. The queue
                    // counted the keys, not the command they became.
                    let waiting_for = data.len();
                    let data = crate::tmux_cc::encode_input(self.session_id, data);
                    let written = self.write(&data).await;
                    self.waiting.fetch_sub(waiting_for, Ordering::Relaxed);
                    let lost = written.is_err();
                    self.keep(written);
                    if lost {
                        self.lose_what_follows().await;
                    }
                }
                PtyMsg::Resize { cols, rows } => {
                    let told = self.hand_over(&PtyWork::Resize { cols, rows }).await;
                    if let Some(line) = crate::tmux_cc::resize_command(self.session_id, cols, rows)
                    {
                        // The line is already a tmux command. `write` would
                        // encode it again.
                        let _ = self.hand_over(&PtyWork::Write(line)).await;
                    }
                    if self.queue.is_closed() {
                        continue;
                    }
                    if let Err(reason) = told {
                        let session_id = self.session_id;
                        tracing::warn!(%session_id, reason, "a PTY did not take its new size");
                    }
                    // The terminal itself has the new size in either case.
                    (self.ui)(NativeUiEvent::Resized {
                        session_id: self.session_id.to_string(),
                        cols,
                        rows,
                    });
                }
                PtyMsg::Written(asked) => self.answer(asked),
            }
        }
    }

    /// Takes what is in the queue out of it, because input before it is lost.
    /// Whoever sent it did not know that yet: an Enter would run what has
    /// arrived of a paste. Only a size is as true as before, and stays.
    async fn lose_what_follows(&mut self) {
        for _ in 0..self.queue.len() {
            match self.queue.recv().await {
                Some(PtyMsg::Data(data)) => {
                    self.waiting.fetch_sub(data.len(), Ordering::Relaxed);
                }
                Some(size @ PtyMsg::Resize { .. }) => self.ahead = Some(size),
                Some(PtyMsg::Written(asked)) => self.answer(asked),
                None => return,
            }
        }
    }

    /// Tells whoever waited for the input before this what came of it.
    fn answer(&self, asked: oneshot::Sender<Result<(), String>>) {
        let _ = asked.send(self.failure.clone().map_or(Ok(()), Err));
    }

    /// The next message. Of sizes that follow each other only the last is
    /// still true, so it stands for all of them.
    async fn next(&mut self) -> Option<PtyMsg> {
        let mut msg = match self.ahead.take() {
            Some(msg) => msg,
            None => self.queue.recv().await?,
        };
        while let PtyMsg::Resize { .. } = msg {
            match self.queue.try_recv() {
                Ok(later @ PtyMsg::Resize { .. }) => msg = later,
                other => {
                    self.ahead = other.ok();
                    break;
                }
            }
        }
        Some(msg)
    }

    /// Writes `data` in pieces, so that the other sessions get their turn in
    /// between.
    async fn write(&mut self, data: &[u8]) -> Result<(), String> {
        for piece in paste_pieces(data, PASTE_PIECE_BYTES) {
            self.hand_over(&PtyWork::Write(piece.to_vec())).await?;
        }
        Ok(())
    }

    /// Hands `work` to the PTY and waits until there is room for it, or until
    /// the session is there. Once the queue is closed it waits for neither.
    async fn hand_over(&mut self, work: &PtyWork) -> Result<(), String> {
        let mut pause = FIRST_PAUSE;
        loop {
            match self.ptys.hand_over(self.session_id, work).await {
                Handed::Over => {
                    self.opening = None;
                    return Ok(());
                }
                Handed::Failed(reason) => return Err(reason),
                Handed::NoRoom => {}
                Handed::NoSession => {
                    if self.opening.is_none_or(|until| until <= Instant::now()) {
                        return Err(NO_SESSION.into());
                    }
                }
            }
            if self.queue.is_closed() {
                return Err(NO_SESSION.into());
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(LONGEST_PAUSE);
        }
    }

    /// Keeps what came of a write. The UI hears of the first one that fails
    /// and not of each key after it. After a close nobody is told: whoever
    /// closes a terminal knows that it takes no more input.
    fn keep(&mut self, written: Result<(), String>) {
        let told = self.failure.is_some();
        self.failure = written.err();
        if let Some(reason) = &self.failure
            && !told
            && !self.queue.is_closed()
        {
            report_lost_input(&self.ui, self.session_id, reason);
        }
    }
}

/// One thing to do with a PTY.
#[derive(Clone)]
enum PtyWork {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
}

/// What came of handing work to a PTY.
enum Handed {
    Over,
    /// There was no room, and nothing of it was taken.
    NoRoom,
    NoSession,
    Failed(String),
}

/// The PTYs of the open sessions, remote and local.
#[derive(Clone)]
struct SessionPtys {
    remote: Sessions,
    local: LocalSessions,
}

impl SessionPtys {
    /// Hands `work` to the session's PTY.
    ///
    /// Every session is in these tables, and opening and closing one needs
    /// them as well. So the table is not kept locked until a remote PTY has
    /// room: the caller comes back. A local PTY does not say whether it has
    /// room, but it takes input beside its session, with the table free.
    async fn hand_over(&self, session_id: Uuid, work: &PtyWork) -> Handed {
        if let Some(pty) = self.remote.lock().await.get_mut(&session_id) {
            // Each of these puts one command into the PTY's own queue and
            // waits for nothing else, so a call that is dropped because it
            // has to wait has sent nothing.
            let handed = match work {
                PtyWork::Write(data) => if_ready(pty.write(data)).await,
                PtyWork::Resize { cols, rows } => {
                    if_ready(pty.resize(PtySize::new(*cols, *rows))).await
                }
            };
            return match handed {
                Some(Ok(())) => Handed::Over,
                Some(Err(error)) => Handed::Failed(redacted_error(error)),
                None => Handed::NoRoom,
            };
        }

        let input = match self.local.lock().await.get(&session_id) {
            Some(pty) => pty.input(),
            None => return Handed::NoSession,
        };
        let Some(input) = input else {
            return Handed::Failed("this terminal takes no input".into());
        };
        // This blocks for as long as the program does not read, so it does
        // not run on a thread that other sessions need.
        let work = work.clone();
        let handed = tauri::async_runtime::spawn_blocking(move || match work {
            PtyWork::Write(data) => input.write(data),
            PtyWork::Resize { cols, rows } => input.resize(platform::PtySize::new(cols, rows)),
        });
        match handed.await {
            Ok(Ok(())) => Handed::Over,
            Ok(Err(error)) => Handed::Failed(error.to_string()),
            Err(error) => Handed::Failed(error.to_string()),
        }
    }
}

/// What `future` gives if it is ready at once. Otherwise it is dropped.
async fn if_ready<F: Future>(future: F) -> Option<F::Output> {
    tokio::select! {
        biased;
        output = future => Some(output),
        () = std::future::ready(()) => None,
    }
}

// ── Commands ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn native_terminal_available() -> bool {
    terminal_metal::is_available()
}

#[tauri::command]
pub fn native_terminal_attach(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    rect: TerminalRect,
    visible: bool,
) -> Result<(u32, u32), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    #[cfg(target_os = "macos")]
    let ns_window_ptr = window
        .ns_window()
        .map_err(|e| format!("failed to get NSWindow handle: {e}"))?
        as usize;
    #[cfg(not(target_os = "macos"))]
    let ns_window_ptr = {
        let _ = window;
        0usize
    };
    state
        .native_terminal
        .attach_to_window(session_id, ns_window_ptr, rect, visible)
}

#[tauri::command]
pub fn native_terminal_set_frame(
    state: State<'_, AppState>,
    session_id: String,
    rect: TerminalRect,
    visible: bool,
) -> Result<(u32, u32), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.set_frame(session_id, rect, visible)
}

/// Shows or hides one session's native view without giving it a frame. A
/// pane that is leaving the page has no frame to report, so it is hidden
/// this way and its grid and scrollback are left alone.
#[tauri::command]
pub fn native_terminal_set_visible(
    state: State<'_, AppState>,
    session_id: String,
    visible: bool,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.set_visible(session_id, visible);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_set_all_hidden(
    state: State<'_, AppState>,
    hidden: bool,
) -> Result<(), String> {
    if !hidden {
        refuse_locked(&state.manager)?;
    }
    state.native_terminal.set_all_hidden(hidden);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_focus(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.focus(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_update_config(
    state: State<'_, AppState>,
    config: NativeTerminalConfig,
) -> Result<(), String> {
    state.native_terminal.update_config(config)
}

/// Pastes `text`, or the clipboard when there is none, into a native
/// terminal. A paste the user has to agree to is not written: the answer
/// carries the cleaned text and the reasons, and the caller asks and then
/// calls again with that text and the reasons agreed to in `confirmed`.
///
/// It answers as soon as the paste has its place in the session's queue and
/// does not wait for the PTY: it runs on the main thread, where pastes get
/// their places in the order they were asked for. To wait is what
/// [`native_terminal_input_written`] is there for.
#[tauri::command]
pub fn native_terminal_paste(
    state: State<'_, AppState>,
    session_id: String,
    text: Option<String>,
    confirmed: Option<Vec<NativePasteReasonDto>>,
) -> Result<NativePasteOutcomeDto, String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    let confirmed: Vec<PasteReason> = confirmed
        .unwrap_or_default()
        .into_iter()
        .map(Into::into)
        .collect();
    Ok(state
        .native_terminal
        .paste_text(session_id, text.as_deref().unwrap_or(""), &confirmed)
        .into())
}

/// Waits until the PTY has taken everything that was sent to it from a native
/// terminal so far, a paste included. Whoever types after a paste by another
/// way waits for this, or the two can change places. The error says why the
/// PTY did not take the last of it.
#[tauri::command]
pub async fn native_terminal_input_written(
    input: State<'_, InputRouter>,
    session_id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    input.written(session_id).await
}

#[tauri::command]
pub fn native_terminal_get_selection(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.get_selection(session_id))
}

#[tauri::command]
pub fn native_terminal_copy_selection(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.copy_selection(session_id))
}

#[tauri::command]
pub fn native_terminal_clear(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.clear(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_reset(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.reset(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_search(
    state: State<'_, AppState>,
    session_id: String,
    query: String,
    case_sensitive: bool,
    forward: bool,
) -> Result<NativeSearchResultDto, String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    let (active_index, total) =
        state
            .native_terminal
            .search(session_id, &query, case_sensitive, forward);
    Ok(NativeSearchResultDto {
        active_index,
        total,
    })
}

#[tauri::command]
pub fn native_terminal_clear_search(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.clear_search(session_id);
    Ok(())
}

#[tauri::command]
pub fn native_terminal_recent_text(
    state: State<'_, AppState>,
    session_id: String,
    max_lines: usize,
) -> Result<String, String> {
    refuse_locked(&state.manager)?;
    let session_id = parse_uuid(&session_id, "session")?;
    Ok(state.native_terminal.recent_text(session_id, max_lines))
}

#[tauri::command]
pub fn native_terminal_dispose(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let session_id = parse_uuid(&session_id, "session")?;
    state.native_terminal.dispose_session(session_id);
    Ok(())
}

#[cfg(test)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    NativeSearchResultDto::export_all(cfg).unwrap();
    NativePasteOutcomeDto::export_all(cfg).unwrap();
    NativeClipboardNoticeDto::export_all(cfg).unwrap();
}

#[cfg(test)]
mod tests {
    use std::sync::Condvar;
    use std::sync::atomic::AtomicBool;

    use super::*;

    /// How long a test waits for something that is to happen.
    const PATIENCE: Duration = Duration::from_secs(20);

    #[test]
    fn a_held_paste_tells_the_ui_what_to_ask() {
        let held = NativePasteOutcomeDto::from(PasteOutcome::NeedsConfirm {
            text: "id\t\nwhoami".into(),
            lines: 2,
            removed: 1,
            reasons: vec![
                PasteReason::Multiline,
                PasteReason::ControlsRemoved,
                PasteReason::Tab,
            ],
        });
        assert_eq!(
            serde_json::to_value(&held).unwrap(),
            serde_json::json!({
                "kind": "needsConfirm",
                "text": "id\t\nwhoami",
                "lines": 2,
                "bytes": 10,
                "removed": 1,
                "reasons": ["multiline", "controlsRemoved", "tab"],
            })
        );
        assert_eq!(
            serde_json::to_value(NativePasteOutcomeDto::from(PasteOutcome::Sent { bytes: 7 }))
                .unwrap(),
            serde_json::json!({ "kind": "sent", "bytes": 7 })
        );
        assert_eq!(
            serde_json::to_value(NativePasteOutcomeDto::from(PasteOutcome::NoSession)).unwrap(),
            serde_json::json!({ "kind": "noSession" })
        );

        // The reasons come back in the same words when the user has agreed.
        let agreed: Vec<NativePasteReasonDto> =
            serde_json::from_str(r#"["multiline","controlsRemoved","tab","large"]"#).unwrap();
        let agreed: Vec<PasteReason> = agreed.into_iter().map(Into::into).collect();
        assert_eq!(
            agreed,
            [
                PasteReason::Multiline,
                PasteReason::ControlsRemoved,
                PasteReason::Tab,
                PasteReason::Large
            ]
        );
    }

    #[test]
    fn an_event_names_its_session_the_way_the_ui_reads_it() {
        // The UI reads `sessionId` off every event to find the pane it is for.
        let events = [
            (
                NativeUiEvent::Focused {
                    session_id: "s-1".into(),
                },
                serde_json::json!({ "kind": "focused", "sessionId": "s-1" }),
            ),
            (
                NativeUiEvent::Resized {
                    session_id: "s-1".into(),
                    cols: 80,
                    rows: 24,
                },
                serde_json::json!({ "kind": "resized", "sessionId": "s-1", "cols": 80, "rows": 24 }),
            ),
            (
                NativeUiEvent::GitBranch {
                    session_id: "s-1".into(),
                    branch: "main".into(),
                },
                serde_json::json!({ "kind": "gitBranch", "sessionId": "s-1", "branch": "main" }),
            ),
            (
                NativeUiEvent::InputError {
                    session_id: "s-1".into(),
                    message: NO_SESSION.into(),
                },
                serde_json::json!({
                    "kind": "inputError",
                    "sessionId": "s-1",
                    "message": "terminal session not found",
                }),
            ),
            (
                NativeUiEvent::Action {
                    session_id: "s-1".into(),
                    action: NativeTerminalAction::Paste,
                },
                serde_json::json!({
                    "kind": "action",
                    "sessionId": "s-1",
                    "action": { "kind": "paste" },
                }),
            ),
        ];
        for (event, expected) in events {
            assert_eq!(serde_json::to_value(&event).unwrap(), expected);
        }
    }

    #[test]
    fn a_clipboard_notice_tells_the_ui_sizes_and_no_text() {
        let notices = [
            (
                ClipboardNotice::Written { chars: 3, bytes: 6 },
                serde_json::json!({ "kind": "written", "chars": 3, "bytes": 6 }),
            ),
            (
                ClipboardNotice::WriteRefused { bytes: 5 },
                serde_json::json!({ "kind": "writeRefused", "bytes": 5 }),
            ),
            (
                ClipboardNotice::WriteTooLarge { bytes: 10_000_000 },
                serde_json::json!({ "kind": "writeTooLarge", "bytes": 10_000_000 }),
            ),
            (
                ClipboardNotice::WriteFailed { bytes: 4 },
                serde_json::json!({ "kind": "writeFailed", "bytes": 4 }),
            ),
            (
                ClipboardNotice::Read { bytes: 7 },
                serde_json::json!({ "kind": "read", "bytes": 7 }),
            ),
            (
                ClipboardNotice::ReadTooLarge { bytes: 2_000_000 },
                serde_json::json!({ "kind": "readTooLarge", "bytes": 2_000_000 }),
            ),
            (
                ClipboardNotice::ReadRefused,
                serde_json::json!({ "kind": "readRefused" }),
            ),
        ];
        for (notice, expected) in notices {
            let event = NativeUiEvent::Clipboard {
                session_id: "s-1".into(),
                notice: notice.into(),
            };
            assert_eq!(
                serde_json::to_value(&event).unwrap(),
                serde_json::json!({ "kind": "clipboard", "sessionId": "s-1", "notice": expected })
            );
        }
    }

    #[test]
    fn the_engine_is_told_what_the_host_says_about_a_pane() {
        let facts = |state, session_age| {
            let mut said = crate::mux::PaneReport::bare(state).dto();
            said.session_age = session_age;
            pane_facts(Some(said))
        };
        let known = |activity| PaneFacts {
            activity,
            session_age: Some(Duration::from_secs(90)),
            ..PaneFacts::default()
        };
        assert_eq!(
            facts(PaneState::Prompt, Some(90)),
            known(PaneActivity::Prompt)
        );
        assert_eq!(
            facts(PaneState::Running, Some(90)),
            known(PaneActivity::Running)
        );
        assert_eq!(facts(PaneState::Tui, Some(90)), known(PaneActivity::Tui));
        assert_eq!(
            facts(PaneState::Unknown, Some(90)),
            known(PaneActivity::Unknown)
        );
        assert_eq!(facts(PaneState::Gone, None), PaneFacts::default());
        let without = facts(PaneState::NoTmux, None);
        assert!(without.no_tmux && !without.lost);
        // The session was not found: its connection is gone again.
        assert!(pane_facts(None).lost);
    }

    #[test]
    fn a_config_from_an_older_ui_still_asks_about_several_lines() {
        let config: NativeTerminalConfig = serde_json::from_value(serde_json::json!({
            "fontFamily": "JetBrains Mono",
            "fontSize": 13.0,
            "lineHeight": 1.0,
            "cursorStyle": "bar",
            "cursorBlink": true,
            "scrollback": 10000,
            "copyOnSelect": false,
        }))
        .unwrap();
        assert!(config.confirm_multiline_paste);
        // And lets programs write the clipboard, not read it.
        assert_eq!(config.osc52, "write");
        let off: NativeTerminalConfig = serde_json::from_value(serde_json::json!({
            "fontFamily": "JetBrains Mono",
            "fontSize": 13.0,
            "lineHeight": 1.0,
            "cursorStyle": "bar",
            "cursorBlink": true,
            "scrollback": 10000,
            "copyOnSelect": false,
            "confirmMultilinePaste": false,
        }))
        .unwrap();
        assert!(!off.confirm_multiline_paste);
    }

    /// What a PTY was told, in the order it was told.
    #[derive(Clone, Debug, PartialEq, Eq)]
    enum Told {
        Data(Vec<u8>),
        Size(u16, u16),
    }

    fn data(bytes: &[u8]) -> Told {
        Told::Data(bytes.to_vec())
    }

    /// The bytes among what a PTY was told.
    fn bytes(told: &[Told]) -> Vec<u8> {
        told.iter()
            .flat_map(|told| match told {
                Told::Data(data) => data.as_slice(),
                Told::Size(..) => &[],
            })
            .copied()
            .collect()
    }

    /// A list that another thread adds to.
    struct Log<T>(Arc<(Mutex<Vec<T>>, Condvar)>);

    impl<T> Clone for Log<T> {
        fn clone(&self) -> Self {
            Self(Arc::clone(&self.0))
        }
    }

    impl<T> Default for Log<T> {
        fn default() -> Self {
            Self(Arc::new((Mutex::new(Vec::new()), Condvar::new())))
        }
    }

    impl<T: std::fmt::Debug> Log<T> {
        fn add(&self, entry: T) {
            self.0.0.lock().unwrap().push(entry);
            self.0.1.notify_all();
        }

        /// What was added since the last call, once `enough` says so.
        fn wait(&self, enough: impl Fn(&[T]) -> bool) -> Vec<T> {
            let entries = self.0.0.lock().unwrap();
            let (mut entries, waited) = self
                .0
                .1
                .wait_timeout_while(entries, PATIENCE, |entries| !enough(entries))
                .unwrap();
            assert!(!waited.timed_out(), "there is only {entries:?}");
            std::mem::take(&mut entries)
        }

        fn take(&self) -> Vec<T> {
            std::mem::take(&mut self.0.0.lock().unwrap())
        }
    }

    /// A local PTY that keeps what it is told.
    #[derive(Clone, Default)]
    struct FakePty {
        told: Log<Told>,
        /// While locked, the program reads nothing: a call does not return.
        reading: Arc<Mutex<()>>,
        /// While set, every call fails.
        broken: Arc<AtomicBool>,
        /// After how many more calls a single one fails.
        fails_after: Arc<Mutex<Option<usize>>>,
    }

    impl FakePty {
        fn tell(&self, what: Told) -> platform::Result<()> {
            let _reading = self.reading.lock();
            let mut fails_after = self.fails_after.lock().unwrap();
            let fails = *fails_after == Some(0);
            *fails_after = fails_after.and_then(|calls| calls.checked_sub(1));
            if fails || self.broken.load(Ordering::SeqCst) {
                return Err(platform::PlatformError::LocalPty("gone".into()));
            }
            self.told.add(what);
            Ok(())
        }
    }

    impl platform::LocalPtySession for FakePty {
        fn write(&mut self, data: &[u8]) -> platform::Result<()> {
            self.tell(Told::Data(data.to_vec()))
        }

        fn resize(&mut self, size: platform::PtySize) -> platform::Result<()> {
            self.tell(Told::Size(size.cols, size.rows))
        }

        fn input(&self) -> Option<Box<dyn platform::LocalPtyInput>> {
            Some(Box::new(self.clone()))
        }

        fn close(self: Box<Self>) -> platform::Result<()> {
            Ok(())
        }
    }

    impl platform::LocalPtyInput for FakePty {
        fn write(&self, data: Vec<u8>) -> platform::Result<()> {
            self.tell(Told::Data(data))
        }

        fn resize(&self, size: platform::PtySize) -> platform::Result<()> {
            self.tell(Told::Size(size.cols, size.rows))
        }
    }

    /// The handling of the native terminal's events, over a session table
    /// that a test fills.
    struct Bench {
        handle: Arc<dyn Fn(NativeTerminalEvent) + Send + Sync>,
        input: InputRouter,
        local: LocalSessions,
        /// What the UI was told, as it reads it.
        ui: Log<serde_json::Value>,
        /// The app's vault, if it has one yet.
        vault: Arc<Mutex<Option<Arc<Vault>>>>,
        /// How often the vault was looked for.
        vault_looked_for: Arc<AtomicUsize>,
        /// What is asked whether the vault is locked.
        manager: Arc<ssh_client_core::ssh::SessionManager>,
    }

    impl Bench {
        fn new() -> Self {
            Self::with_room_for(MAX_WAITING_BYTES)
        }

        fn with_room_for(most: usize) -> Self {
            let local = LocalSessions::default();
            let told = Log::default();
            let log = told.clone();
            let ui: UiEvents = Arc::new(move |event| log.add(serde_json::to_value(event).unwrap()));
            let ptys = SessionPtys {
                remote: Sessions::default(),
                local: Arc::clone(&local),
            };
            let input = InputRouter {
                most,
                ..InputRouter::new(Arc::clone(&ui), ptys)
            };
            let vault = Arc::new(Mutex::new(None));
            let vault_looked_for = Arc::new(AtomicUsize::new(0));
            let (has, looked_for) = (Arc::clone(&vault), Arc::clone(&vault_looked_for));
            let look = move || {
                looked_for.fetch_add(1, Ordering::SeqCst);
                has.lock().unwrap().clone()
            };
            let manager = Arc::new(ssh_client_core::ssh::SessionManager::with_defaults(
                Arc::new(ssh_client_core::ssh::InMemoryHostStore::new()),
                Arc::new(ssh_client_core::ssh::StaticAuthProvider::password("none")),
            ));
            let asked = Arc::clone(&manager);
            let locks: Locks = Arc::new(move || Some(Arc::clone(&asked)));
            Self {
                handle: Arc::new(event_sink(ui, input.clone(), look, locks, |_, _| {})),
                manager,
                input,
                local,
                ui: told,
                vault,
                vault_looked_for,
            }
        }

        /// Puts a session into the table, as opening a terminal does.
        fn add(&self, id: Uuid, session: impl platform::LocalPtySession + 'static) {
            tauri::async_runtime::block_on(self.local.lock()).insert(id, Box::new(session));
        }

        fn open(&self) -> (Uuid, FakePty) {
            let (id, pty) = (Uuid::now_v7(), FakePty::default());
            self.add(id, pty.clone());
            (id, pty)
        }

        fn type_in(&self, session_id: Uuid, data: &[u8]) {
            let data = data.to_vec();
            (self.handle)(NativeTerminalEvent::Input { session_id, data });
        }

        fn resize(&self, session_id: Uuid, cols: u32, rows: u32) {
            (self.handle)(NativeTerminalEvent::Resize {
                session_id,
                cols,
                rows,
            });
        }

        fn dispose(&self, session_id: Uuid) {
            (self.handle)(NativeTerminalEvent::Disposed { session_id });
        }

        fn written(&self, session_id: Uuid) -> Result<(), String> {
            tauri::async_runtime::block_on(async {
                tokio::time::timeout(PATIENCE, self.input.written(session_id))
                    .await
                    .expect("an answer")
            })
        }

        /// What the UI is told when input for `session_id` is lost.
        fn lost(session_id: Uuid, reason: &str) -> serde_json::Value {
            serde_json::json!({
                "kind": "inputError",
                "sessionId": session_id.to_string(),
                "message": reason,
            })
        }

        /// Waits until no queue is left and every task that emptied one has
        /// ended: each of them holds the session table.
        fn wait_until_idle(&self) {
            let since = Instant::now();
            while Arc::strong_count(&self.local) > 3 || !self.input.queues().is_empty() {
                assert!(since.elapsed() < PATIENCE, "a queue was left behind");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }

    #[test]
    fn only_what_a_person_did_is_for_the_vault() {
        let bench = Bench::new();
        let (session_id, pty) = bench.open();
        // Keys, replies to programs, and reports of focus and the mouse all
        // look like this.
        bench.type_in(session_id, b"\x1b[12;40R");
        bench.resize(session_id, 100, 30);
        pty.told.wait(|told| told.len() == 2);
        for event in [
            NativeTerminalEvent::Focused { session_id },
            NativeTerminalEvent::Blurred { session_id },
            NativeTerminalEvent::Cwd {
                session_id,
                cwd: "/srv/app".into(),
            },
            NativeTerminalEvent::GitBranch {
                session_id,
                branch: "main".into(),
            },
            NativeTerminalEvent::Clipboard {
                session_id,
                notice: ClipboardNotice::Written { bytes: 5, chars: 5 },
            },
            NativeTerminalEvent::Action {
                session_id,
                action: NativeTerminalAction::Find,
            },
            NativeTerminalEvent::RenderFault { session_id },
            NativeTerminalEvent::Disposed { session_id },
        ] {
            (bench.handle)(event);
        }
        assert_eq!(bench.vault_looked_for.load(Ordering::SeqCst), 0);
        // An app that has no vault yet is no reason to fail.
        (bench.handle)(NativeTerminalEvent::UserActivity);
        assert_eq!(bench.vault_looked_for.load(Ordering::SeqCst), 1);
    }

    /// The views are hidden while the vault is locked, and a key that was on
    /// its way there does not reach the shell of this computer. An answer of
    /// the terminal does, or the program that has asked would hang.
    #[test]
    fn a_key_that_comes_after_the_lock_reaches_no_shell() {
        let bench = Bench::new();
        let (session_id, pty) = bench.open();
        bench.manager.set_locked(true);
        bench.type_in(session_id, b"rm -rf x\r");
        bench.type_in(session_id, b"\x1b[12;40R");
        let told = pty.told.wait(|told| !told.is_empty());
        assert!(matches!(&told[..], [Told::Data(a)] if a == b"\x1b[12;40R"));
        bench.manager.set_locked(false);
        bench.type_in(session_id, b"ls\r");
        let told = pty.told.wait(|told| !told.is_empty());
        assert!(matches!(&told[..], [Told::Data(a)] if a == b"ls\r"));
    }

    /// A program in a shell of this computer reads nothing and changes nothing
    /// there, and nothing is said about it.
    #[test]
    fn the_clipboard_is_shut_behind_the_lock_screen() {
        struct Held(Mutex<String>);
        impl Clipboard for Held {
            fn read(&self) -> Option<String> {
                Some(self.0.lock().unwrap().clone())
            }
            fn write(&self, text: &str) -> bool {
                text.clone_into(&mut self.0.lock().unwrap());
                true
            }
        }
        let bench = Bench::new();
        let (session_id, _pty) = bench.open();
        let asked = Arc::clone(&bench.manager);
        let clipboard = ShutByLock {
            clipboard: Held(Mutex::new("mine".into())),
            locks: Arc::new(move || Some(Arc::clone(&asked))),
        };
        let says = |notice| {
            (bench.handle)(NativeTerminalEvent::Clipboard { session_id, notice });
            bench.ui.take().len()
        };

        bench.manager.set_locked(true);
        assert_eq!(clipboard.read(), None);
        assert!(!clipboard.write("theirs"));
        assert_eq!(says(ClipboardNotice::WriteFailed { bytes: 6 }), 0);

        bench.manager.set_locked(false);
        assert_eq!(clipboard.read().as_deref(), Some("mine"));
        assert!(clipboard.write("theirs"));
        assert_eq!(clipboard.read().as_deref(), Some("theirs"));
        assert_eq!(says(ClipboardNotice::Written { chars: 6, bytes: 6 }), 1);
    }

    /// From the view's event to the idle timer of a real vault, in real time.
    #[test]
    fn a_person_in_a_native_terminal_keeps_the_vault_open() {
        const IDLE: Duration = Duration::from_millis(1_500);
        /// A directory that is gone after the test.
        struct Scratch(std::path::PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let scratch =
            Scratch(std::env::temp_dir().join(format!("tethra-activity-{}", Uuid::now_v7())));
        let paths = platform_desktop::FixedAppPaths {
            data: scratch.0.join("data"),
            cache: scratch.0.join("cache"),
        };
        std::fs::create_dir_all(&scratch.0).unwrap();
        let secrets = platform_desktop::MemorySecretStore::default();
        let vault = Vault::open_with_idle(Arc::new(paths), Arc::new(secrets), IDLE).unwrap();
        let vault = Arc::new(vault);
        let password = ssh_client_core::model::SecretString::new("activity");
        tauri::async_runtime::block_on(vault.create(&password, false)).unwrap();

        let bench = Bench::new();
        let (session_id, _pty) = bench.open();
        *bench.vault.lock().unwrap() = Some(Arc::clone(&vault));
        let is_open = || tauri::async_runtime::block_on(vault.is_unlocked()).unwrap();
        // Replies to a program, again and again, until `until`.
        let reply_until = |until: Instant| {
            while Instant::now() < until {
                bench.type_in(session_id, b"\x1b[12;40R");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        for _ in 0..4 {
            let start = Instant::now();
            reply_until(start + IDLE / 2);
            (bench.handle)(NativeTerminalEvent::UserActivity);
            let used = Instant::now();
            reply_until(start + IDLE + IDLE / 4);
            let (open, looked) = (is_open(), Instant::now());
            // A machine that stalls for long enough proves nothing.
            if used - start < IDLE * 3 / 4 && looked - used < IDLE * 7 / 8 {
                assert!(open, "somebody used the terminal, and the vault locked");
                reply_until(used + IDLE + IDLE / 4);
                assert!(!is_open(), "only replies were sent, and it is still open");
                return;
            }
            // So soon after the last report the next one is not passed on.
            std::thread::sleep(Duration::from_secs(5));
            tauri::async_runtime::block_on(vault.unlock(&password)).unwrap();
        }
        panic!("this machine never kept the pace the test needs");
    }

    #[test]
    fn a_burst_reaches_the_pty_in_the_order_it_was_sent() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let burst: Vec<u8> = (b'a'..b'a' + 25).collect();
        let mut wrong = 0;
        for _ in 0..2_000 {
            for key in &burst {
                bench.type_in(id, &[*key]);
            }
            let told = pty.told.wait(|told| bytes(told).len() >= burst.len());
            wrong += usize::from(bytes(&told) != burst);
        }
        assert_eq!(wrong, 0, "of 2000 bursts arrived in another order");
    }

    #[test]
    fn replies_sent_by_a_runtime_task_keep_their_order() {
        // The output pump is such a task, and it can hand over a reply for
        // each piece of output it feeds to the terminal.
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let mut wrong = 0;
        for _ in 0..2_000 {
            let handle = Arc::clone(&bench.handle);
            tauri::async_runtime::spawn(async move {
                for reply in [b"\x1b[?62c".to_vec(), b"\x1b[0n".to_vec()] {
                    handle(NativeTerminalEvent::Input {
                        session_id: id,
                        data: reply,
                    });
                }
            });
            let told = pty.told.wait(|told| bytes(told).len() >= 10);
            wrong += usize::from(bytes(&told) != b"\x1b[?62c\x1b[0n");
        }
        assert_eq!(wrong, 0, "of 2000 pairs of replies were swapped");
    }

    #[test]
    fn a_new_size_keeps_its_place_among_the_keys() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let mut wrong = 0;
        for _ in 0..2_000 {
            bench.type_in(id, b"a");
            bench.resize(id, 100, 30);
            bench.type_in(id, b"b");
            let told = pty.told.wait(|told| told.len() >= 3);
            wrong += usize::from(told != [data(b"a"), Told::Size(100, 30), data(b"b")]);
        }
        assert_eq!(
            wrong, 0,
            "of 2000 sizes were told before or after their turn"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_real_pty_gets_what_was_typed_and_pasted() {
        use platform::LocalPty;
        // `cat` gives back what it reads, and a raw terminal changes nothing
        // on the way.
        let spec = platform::ShellSpec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "stty raw -echo; printf ready; exec cat".into()],
            cwd: None,
            env: Vec::new(),
        };
        let (session, mut output) = platform_desktop::DesktopLocalPty
            .spawn(spec, platform::PtySize::new(80, 24))
            .unwrap();
        let mut read = move |count: usize| {
            let mut got = Vec::new();
            while got.len() < count {
                let next = tauri::async_runtime::block_on(async {
                    tokio::time::timeout(PATIENCE, output.recv()).await
                });
                match next {
                    Ok(Some(piece)) => got.extend_from_slice(&piece),
                    end => panic!("{end:?} after {} of {count} bytes", got.len()),
                }
            }
            got
        };
        assert_eq!(read(5), b"ready");

        let bench = Bench::new();
        let id = Uuid::now_v7();
        tauri::async_runtime::block_on(bench.local.lock()).insert(id, session);
        let keys: Vec<u8> = (0..2_000).map(|n| b'!' + (n % 94) as u8).collect();
        let paste: Vec<u8> = (0..20_000)
            .flat_map(|n| format!("{n:09}\r").into_bytes())
            .collect();
        for key in &keys {
            bench.type_in(id, &[*key]);
        }
        bench.type_in(id, &paste);
        bench.type_in(id, b"\x04end");
        let sent = [keys.as_slice(), &paste, b"\x04end"].concat();
        let got = read(sent.len());
        let first_wrong = got.iter().zip(&sent).position(|(got, sent)| got != sent);
        assert_eq!(first_wrong, None, "the first byte out of its place");
        assert_eq!(got.len(), sent.len());
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(bench.ui.take(), Vec::<serde_json::Value>::new());
    }

    #[test]
    fn a_large_message_is_cut_into_pieces_that_stay_together() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let paste = "0123456789\u{20ac}".repeat(10_000).into_bytes();
        bench.type_in(id, &paste);
        bench.type_in(id, b"\r");
        assert_eq!(bench.written(id), Ok(()));
        let told = pty.told.take();
        assert_eq!(bytes(&told), [paste.as_slice(), b"\r"].concat());
        assert_eq!(told.last(), Some(&data(b"\r")));
        assert!(
            told.iter()
                .all(|told| matches!(told, Told::Data(piece) if piece.len() <= PASTE_PIECE_BYTES)),
            "a piece is too large for a PTY"
        );
        // Nothing is held for what has been written.
        let queues = bench.input.queues();
        assert_eq!(queues[&id].waiting.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn of_sizes_in_a_row_the_last_one_is_told() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        {
            let _not_reading = pty.reading.lock();
            bench.type_in(id, b"a");
            bench.resize(id, 81, 24);
            bench.resize(id, 82, 24);
            bench.resize(id, 83, 25);
            bench.type_in(id, b"b");
            bench.resize(id, 84, 25);
        }
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(
            pty.told.take(),
            [
                data(b"a"),
                Told::Size(83, 25),
                data(b"b"),
                Told::Size(84, 25)
            ]
        );
        let resized = |cols: u32, rows: u32| {
            serde_json::json!({
                "kind": "resized",
                "sessionId": id.to_string(),
                "cols": cols,
                "rows": rows,
            })
        };
        assert_eq!(bench.ui.take(), [resized(83, 25), resized(84, 25)]);
    }

    #[test]
    fn input_waits_for_a_session_that_is_about_to_open() {
        let bench = Bench::new();
        let (id, pty) = (Uuid::now_v7(), FakePty::default());
        bench.resize(id, 90, 30);
        bench.type_in(id, b"ls\r");
        std::thread::sleep(Duration::from_millis(100));
        bench.add(id, pty.clone());
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(pty.told.take(), [Told::Size(90, 30), data(b"ls\r")]);
        let told = bench.ui.take();
        assert!(
            told.iter().all(|event| event["kind"] == "resized"),
            "input that arrived was reported as lost: {told:?}"
        );
    }

    #[test]
    fn input_that_finds_no_session_is_reported_once() {
        let bench = Bench::new();
        let id = Uuid::now_v7();
        let since = Instant::now();
        for key in [b"a", b"b", b"c"] {
            bench.type_in(id, key);
        }
        assert_eq!(bench.written(id), Err(NO_SESSION.into()));
        assert!(
            since.elapsed() >= OPENING,
            "the session was given {:?} to open",
            since.elapsed()
        );
        bench.type_in(id, b"d");
        assert_eq!(bench.written(id), Err(NO_SESSION.into()));
        assert!(
            since.elapsed() < OPENING * 2,
            "later keys waited for it as well"
        );
        assert_eq!(bench.ui.take(), [Bench::lost(id, NO_SESSION)]);

        // Should it turn up after all, input goes through again.
        let pty = FakePty::default();
        bench.add(id, pty.clone());
        bench.type_in(id, b"e");
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(pty.told.take(), [data(b"e")]);
    }

    #[test]
    fn a_session_that_went_away_is_not_waited_for() {
        let bench = Bench::new();
        let (id, _) = bench.open();
        bench.type_in(id, b"a");
        assert_eq!(bench.written(id), Ok(()));
        tauri::async_runtime::block_on(bench.local.lock()).remove(&id);
        let since = Instant::now();
        bench.type_in(id, b"b");
        assert_eq!(bench.written(id), Err(NO_SESSION.into()));
        assert!(since.elapsed() < OPENING / 2, "it does not come back");
        assert_eq!(bench.ui.take(), [Bench::lost(id, NO_SESSION)]);
    }

    #[test]
    fn a_pty_that_fails_is_reported_once_until_it_works_again() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let gone = "local PTY error: gone";
        pty.broken.store(true, Ordering::SeqCst);
        // The rest of a paste does not follow a piece that was lost.
        bench.type_in(id, &[b'x'; 3 * PASTE_PIECE_BYTES]);
        bench.type_in(id, b"a");
        assert_eq!(bench.written(id), Err(gone.into()));
        assert_eq!(bench.ui.take(), [Bench::lost(id, gone)]);

        pty.broken.store(false, Ordering::SeqCst);
        bench.type_in(id, b"b");
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(pty.told.take(), [data(b"b")]);
        assert!(bench.ui.take().is_empty());

        pty.broken.store(true, Ordering::SeqCst);
        bench.type_in(id, b"c");
        assert_eq!(bench.written(id), Err(gone.into()));
        assert_eq!(bench.ui.take(), [Bench::lost(id, gone)]);
        // Nothing of it counts as waiting.
        let queues = bench.input.queues();
        assert_eq!(queues[&id].waiting.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn what_was_sent_behind_lost_input_is_lost_with_it() {
        for closed in [false, true] {
            let bench = Bench::new();
            let (id, pty) = bench.open();
            let (asked, answer) = oneshot::channel();
            {
                let _not_reading = pty.reading.lock();
                // Of the three pieces of this paste the second does not
                // arrive. The Enter behind it would run the first.
                *pty.fails_after.lock().unwrap() = Some(1);
                bench.type_in(id, &[b'x'; 3 * PASTE_PIECE_BYTES]);
                bench.type_in(id, b"\r");
                bench.resize(id, 90, 30);
                bench.type_in(id, b"\r");
                let _ = bench.input.queues()[&id]
                    .messages
                    .send(PtyMsg::Written(asked));
                if closed {
                    bench.dispose(id);
                }
            }
            let gone = "local PTY error: gone";
            let answer = tauri::async_runtime::block_on(answer).unwrap();
            assert_eq!(answer, Err(gone.into()), "closed: {closed}");
            // A size is as true as before.
            let told = pty.told.wait(|told| told.len() >= 2);
            assert_eq!(
                told,
                [data(&[b'x'; PASTE_PIECE_BYTES]), Told::Size(90, 30)],
                "closed: {closed}"
            );
            if closed {
                bench.wait_until_idle();
                assert_eq!(pty.told.take(), []);
                assert_eq!(bench.ui.take(), Vec::<serde_json::Value>::new());
                continue;
            }
            // What is sent from now on goes through.
            bench.type_in(id, b"ls\r");
            assert_eq!(bench.written(id), Ok(()));
            assert_eq!(pty.told.take(), [data(b"ls\r")]);
            let mut told = bench.ui.take();
            told.retain(|event| event["kind"] == "inputError");
            assert_eq!(told, [Bench::lost(id, gone)]);
            let queues = bench.input.queues();
            assert_eq!(queues[&id].waiting.load(Ordering::SeqCst), 0);
        }
    }

    #[test]
    fn waiting_for_the_input_ends_when_the_pty_has_taken_it() {
        let bench = Bench::new();
        let (id, pty) = bench.open();
        let not_reading = pty.reading.lock();
        bench.type_in(id, b"echo hi");
        let input = bench.input.clone();
        let answer = tauri::async_runtime::spawn(async move { input.written(id).await });
        std::thread::sleep(Duration::from_millis(50));
        assert!(!answer.inner().is_finished(), "nothing was written yet");
        drop(not_reading);
        assert_eq!(tauri::async_runtime::block_on(answer).unwrap(), Ok(()));
        assert_eq!(pty.told.take(), [data(b"echo hi")]);
        // A session that nothing was sent for, or that is closed, has none.
        assert_eq!(bench.written(Uuid::now_v7()), Err(NO_SESSION.into()));
    }

    #[test]
    fn a_call_into_a_remote_pty_waits_before_it_sends_and_not_after() {
        // `SessionPtys::hand_over` drops a call that has to wait and makes it
        // again later. Were there anything to wait for once the bytes are on
        // their way, they would be sent a second time.
        let source =
            include_str!("../../../../crates/core/src/ssh/session.rs").replace("\r\n", "\n");
        for call in ["pub async fn write(", "pub async fn resize("] {
            let (_, body) = source.split_once(call).expect(call);
            let (body, _) = body.split_once("\n    }\n").expect(call);
            assert!(
                body.contains(".send(") && body.matches(".await").count() == 1,
                "`{call}` is no longer a single send: {body}"
            );
        }
    }

    #[test]
    fn a_program_that_does_not_read_holds_up_no_other_session() {
        let bench = Bench::new();
        let (busy, stuck) = bench.open();
        let (other, pty) = bench.open();
        let not_reading = stuck.reading.lock();
        bench.type_in(busy, b"a paste");
        std::thread::sleep(Duration::from_millis(100));
        bench.type_in(other, b"x");
        assert_eq!(pty.told.wait(|told| !told.is_empty()), [data(b"x")]);
        // Sessions can be opened and closed meanwhile.
        assert!(bench.local.try_lock().is_ok(), "the table is locked");

        drop(not_reading);
        let told = stuck.told.wait(|told| !told.is_empty());
        assert_eq!(told, [data(b"a paste")]);
    }

    #[test]
    fn closing_a_session_ends_its_queue() {
        let bench = Bench::new();
        // Queues come and go with their sessions.
        let sessions: Vec<_> = (0..50).map(|_| bench.open()).collect();
        for (id, _) in &sessions {
            bench.type_in(*id, b"exit\r");
            bench.dispose(*id);
        }
        bench.wait_until_idle();
        for (_, pty) in &sessions {
            assert_eq!(
                pty.told.take(),
                [data(b"exit\r")],
                "typed before the session was closed"
            );
        }

        // One that never opened is not waited for, and nobody is told that
        // its input is lost: the user closed it.
        let id = Uuid::now_v7();
        bench.resize(id, 90, 30);
        bench.type_in(id, b"x");
        let since = Instant::now();
        bench.dispose(id);
        bench.wait_until_idle();
        assert!(since.elapsed() < OPENING, "it was waited for");
        assert_eq!(bench.ui.take(), Vec::<serde_json::Value>::new());
        assert_eq!(bench.written(id), Err(NO_SESSION.into()));
    }

    #[test]
    fn input_that_nobody_reads_does_not_pile_up_without_end() {
        let bench = Bench::with_room_for(100);
        let (id, pty) = bench.open();
        let not_reading = pty.reading.lock();
        bench.type_in(id, &[b'r'; 60]);
        bench.type_in(id, &[b'r'; 40]);
        // Full: what comes now is turned away whole, and the UI hears of it.
        bench.type_in(id, &[b'p'; 50]);
        bench.type_in(id, b"k");
        assert_eq!(bench.ui.take(), [Bench::lost(id, NOT_READ)]);
        assert_eq!(bench.written(id), Err(NOT_READ.into()));

        // Another session has room of its own.
        let other = Uuid::now_v7();
        assert_eq!(bench.input.queue(other, PtyMsg::Data(vec![0; 100])), None);
        bench.dispose(other);

        drop(not_reading);
        let told = pty.told.wait(|told| bytes(told).len() >= 100);
        assert_eq!(bytes(&told), [b'r'; 100]);
        // With the queue empty again, input goes through, and the next time
        // it is full the UI is told again.
        let since = Instant::now();
        while bench.input.queues()[&id].waiting.load(Ordering::SeqCst) > 0 {
            assert!(since.elapsed() < PATIENCE, "the queue is empty by now");
        }
        bench.type_in(id, b"k");
        assert_eq!(bench.written(id), Ok(()));
        assert_eq!(pty.told.take(), [data(b"k")]);
        bench.type_in(id, &[b'p'; 101]);
        assert_eq!(bench.ui.take(), [Bench::lost(id, NOT_READ)]);
    }

    #[test]
    fn what_follows_input_that_was_turned_away_is_turned_away_too() {
        let bench = Bench::with_room_for(100);
        let (id, pty) = bench.open();
        {
            let _not_reading = pty.reading.lock();
            bench.type_in(id, &[b'r'; 60]);
            // There is room for the Enter, but not for the paste before it.
            bench.type_in(id, &[b'p'; 50]);
            bench.type_in(id, b"\r");
            bench.resize(id, 90, 30);
            assert_eq!(bench.ui.take(), [Bench::lost(id, NOT_READ)]);
            assert_eq!(bench.written(id), Err(NOT_READ.into()));
        }
        let told = pty.told.wait(|told| told.len() >= 2);
        assert_eq!(told, [data(&[b'r'; 60]), Told::Size(90, 30)]);
    }
}
