//! Commands for the session as a whole rather than one terminal's bytes:
//! telling the vault that a person is using the app, asking a host what the
//! pane behind a terminal is doing, and finding out whether a terminal's
//! connection still works. The rest of the app's own commands on hosts run
//! through [`run_on_host`].
//!
//! And what a lock means for a terminal: what may still be written to one, and
//! that none is kept that was opened before it.
//!
//! Also here: which key a terminal's shell signs its marks with. That never
//! leaves this process.

pub(crate) mod reply;

use std::collections::{HashMap, HashSet};
use std::pin::pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde::Serialize;
use ssh_client_core::model::PtySize;
use ssh_client_core::ssh::{
    Action, ExecResult, KeptHistory, MuxClient, ProbeAnswer, PtyExec, PtyOpenResult,
    SessionManager, UnlockedTime, kept_rows_script, parse_kept_rows,
};
use ssh_client_core::terminal::{HookShell, SessionSecret, stage0_encode};
use ssh_client_core::vault::Vault;
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;
use ts_rs::TS;
use uuid::Uuid;

use crate::mux::{
    PaneReport, PaneState, PaneStateDto, local_script_output, mux_clear_script, mux_kept_script,
    mux_name, mux_pane_state_script, parse_kept, parse_mux_clear, parse_pane_state,
};
use crate::{AppState, OpenTerminalResultDto, output_pump, parse_uuid, redacted_error, tunnel};

/// How often, at most, user activity is passed on to the vault. The shortest
/// idle lock a user can set is 60 s, so a report this stale never locks the
/// vault under someone who is still there.
const ACTIVITY_FORWARD_INTERVAL: Duration = Duration::from_secs(5);

static ACTIVITY: LazyLock<ActivityClock> =
    LazyLock::new(|| ActivityClock::new(ACTIVITY_FORWARD_INTERVAL));

/// Thins user activity out before it reaches the vault.
///
/// Activity arrives at the rate of input events (a held key, a scroll) and
/// from every window. Each report that reaches the vault takes its state
/// lock, the one every key use waits on, so all but one per interval stop at
/// an atomic compare.
struct ActivityClock {
    started: Instant,
    interval: Duration,
    /// When activity was last passed on: milliseconds since `started`, plus
    /// one. Zero means never.
    passed_on: AtomicU64,
}

impl ActivityClock {
    fn new(interval: Duration) -> Self {
        Self {
            started: Instant::now(),
            interval,
            passed_on: AtomicU64::new(0),
        }
    }

    /// Whether activity seen at `now` (time since this clock started) is
    /// passed on: the first report always, later ones once the interval has
    /// gone by. Of several reports racing each other exactly one is.
    fn due(&self, now: Duration) -> bool {
        let stamp = millis(now).saturating_add(1);
        let interval = millis(self.interval);
        self.passed_on
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |last| {
                (last == 0 || stamp.saturating_sub(last) >= interval).then_some(stamp)
            })
            .is_ok()
    }

    async fn note(&self, vault: &Vault) {
        if self.due(self.started.elapsed()) {
            // A locked vault ignores activity, and whether it was locked is
            // nothing the reporter needs to know.
            let _ = vault.note_activity().await;
        }
    }
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Tell the vault that a person just used the app: a key press, a click, a
/// scroll or a paste. Cheap enough to call for every such event.
///
/// Only code that receives the person's own input events may call this. A
/// path that writes to a PTY must not: the terminal's answers to a program
/// (cursor position, device attributes, focus and mouse reports) are written
/// the same way as keys, and a program that asks every few seconds would hold
/// the vault open with nobody there. Output and background work are not
/// activity either.
pub(crate) async fn note_user_activity(vault: &Vault) {
    ACTIVITY.note(vault).await;
}

/// A window saw a trusted key press, click, scroll or paste. Restarts the
/// vault's idle timer; does nothing while the vault is locked and never
/// unlocks it.
#[tauri::command]
pub async fn vault_note_activity(state: State<'_, AppState>) -> Result<(), String> {
    note_user_activity(state.repo.vault()).await;
    Ok(())
}

/// What a window is told when a command would have to reach a host while the
/// vault is locked. The word in front tells it from every other error.
const LOCKED: &str = "E_LOCKED: vault is locked";

/// The text of an error, as a window gets it.
pub(crate) fn host_error(error: ssh_client_core::Error) -> String {
    match error {
        ssh_client_core::Error::VaultLocked => LOCKED.into(),
        other => redacted_error(other),
    }
}

/// Fails while the vault is locked. Whatever reaches a host asks this before
/// it looks at a connection: one that is open lets anybody in without the
/// vault.
pub(crate) async fn ensure_unlocked(vault: &Vault, manager: &SessionManager) -> Result<(), String> {
    let unlocked = vault.is_unlocked().await.map_err(host_error)?;
    if unlocked && !manager.is_locked() {
        Ok(())
    } else {
        Err(LOCKED.into())
    }
}

/// [`ensure_unlocked`] for what has to answer at once: it goes by what the
/// lock itself has said, and does not ask the vault.
pub(crate) fn refuse_locked(manager: &SessionManager) -> Result<(), String> {
    if manager.is_locked() {
        Err(LOCKED.into())
    } else {
        Ok(())
    }
}

/// Whether `data` may go to a PTY now. Shells on this computer live on behind
/// the lock screen, and nobody types into them there, whatever asks for it in
/// the window. The terminal itself still answers the programs in them.
pub(crate) fn may_be_written(manager: &SessionManager, data: &[u8]) -> Result<(), String> {
    if reply::is_terminal_reply(data) {
        return Ok(());
    }
    refuse_locked(manager)
}

/// Puts what was opened at a host into the table where a lock finds it. Not if
/// the vault has been locked since `then`, when it was asked for: that lock has
/// closed all there was, and this would live on behind it. Then it is given
/// back, to be closed.
pub(crate) async fn keep_unless_locked<T>(
    manager: &SessionManager,
    then: UnlockedTime,
    table: &tokio::sync::Mutex<HashMap<Uuid, T>>,
    id: Uuid,
    opened: T,
) -> Result<(), T> {
    // Asked with the table in hand: a lock says so first and empties the table
    // after that. It finds this in there, or this finds the lock.
    let mut table = table.lock().await;
    if !manager.is_still(then) {
        return Err(opened);
    }
    table.insert(id, opened);
    Ok(())
}

/// A terminal on a host that a window has asked for.
pub(crate) struct NewTerminal {
    pub(crate) id: SessionId,
    /// When it was asked for.
    pub(crate) then: UnlockedTime,
    pub(crate) host_id: Uuid,
    pub(crate) cols: u32,
    pub(crate) rows: u32,
    pub(crate) mux_session: Option<String>,
    /// Set: the native engine draws it.
    pub(crate) native: Option<terminal_metal::NativeTerminalConfig>,
    /// `tmux -CC`: the app draws the pane. Off, tmux draws the screen.
    pub(crate) control: bool,
}

/// Makes what was opened at a host a terminal of the app: it can be found by
/// its id from now on, and its output goes to the windows until it ends.
pub(crate) async fn serve_terminal(
    app: &AppHandle,
    state: &AppState,
    terminal: NewTerminal,
    opened: PtyOpenResult,
) -> Result<OpenTerminalResultDto, String> {
    serve_with_history(app, state, terminal, opened, 0).await
}

/// [`serve_terminal`] for one that has nothing yet and comes to a session that
/// may have been there for long: its output begins with the newest
/// `history_rows` of what that has kept.
async fn serve_with_history(
    app: &AppHandle,
    state: &AppState,
    terminal: NewTerminal,
    opened: PtyOpenResult,
    history_rows: u32,
) -> Result<OpenTerminalResultDto, String> {
    let session_id = terminal.id.get();
    let NewTerminal {
        then,
        host_id,
        cols,
        rows,
        mux_session,
        native,
        control,
        ..
    } = terminal;
    let side = opened.handle.side_exec();
    let kept = keep_unless_locked(
        &state.manager,
        then,
        &state.sessions,
        session_id,
        opened.handle,
    );
    if let Err(handle) = kept.await {
        let _ = handle.close().await;
        return Err(LOCKED.into());
    }
    // Best-effort: stamp recency for Arrange-by Recent (ignore vault write errors).
    let _ = state.repo.touch_host_connected(host_id).await;
    // Counted here and now, so that a terminal that ends at once is counted
    // before it is gone. The tunnels must not block first paint.
    if tunnel::terminal_opened(state, session_id, host_id).await {
        tauri::async_runtime::spawn(tunnel::auto_start_for_host(
            app.clone(),
            session_id,
            host_id,
        ));
    }
    if let Some(config) = native.filter(|_| terminal_metal::is_available()) {
        state
            .native_terminal
            .create_session(session_id, cols as usize, rows as usize, config);
        // The session runs inside tmux, which keeps bracketed paste on for
        // whatever runs in the pane: the mode says nothing about the program.
        state
            .native_terminal
            .set_multiplexed(session_id, mux_session.is_some());
    }
    // Both questions are on their way at the same time.
    // Control mode draws the pane's own bytes. A picture of tmux's screen
    // pasted in front of them would be the faults this client exists to avoid.
    let history_rows = if control { 0 } else { history_rows };
    let history = mux_session
        .as_deref()
        .filter(|_| history_rows > 0)
        .map(|name| KeptHistory::ask(side.clone(), name, history_rows));
    let (secret, mut output) = shell_secret(
        side.clone(),
        mux_session.as_deref(),
        opened.secret,
        opened.output,
    )
    .await;
    if let Some(history) = history {
        output = history.put_into(PtySize::new(cols, rows), output).await;
    }
    let speaking = Speaking::begins(session_id);
    let control_feed = control.then(|| {
        crate::tmux_cc::register(
            session_id,
            cols,
            rows,
            Arc::clone(&state.sessions),
            Arc::clone(&state.local_sessions),
        )
    });
    let pump = output_pump::forward_output(
        session_id,
        output,
        Some(opened.end),
        secret,
        app.clone(),
        Arc::clone(&state.native_terminal),
        control_feed,
    );
    let (app, sessions) = (app.clone(), Arc::clone(&state.sessions));
    tauri::async_runtime::spawn(async move {
        pump.await;
        crate::tmux_cc::remove(session_id);
        if let Some(client) = side.client() {
            left_behind().insert(session_id, client);
        }
        tunnel::stop_session_tunnels(&app.state::<AppState>(), session_id).await;
        // Its tab may stay, but there is no terminal behind it any more. Last:
        // a connection made anew takes the id over once it is free.
        sessions.lock().await.remove(&session_id);
        drop(speaking);
    });
    Ok(OpenTerminalResultDto {
        session_id: session_id.to_string(),
        agent_forward: opened.agent_forward.as_str().into(),
        agent_forward_hint: opened.agent_forward.hint().map(str::to_string),
    })
}

/// The client that a terminal says it had at its session before. A window has it
/// from [`mux_pane_state`], also one of an earlier run.
///
/// Within one run of the app the terminal does not have to say it: its last
/// connection is remembered by the terminal's id, until the next one has ended.
/// The first try to connect again often fails, and the next one needs it too.
fn former_client(told: Option<&str>, session_id: Option<&str>) -> Option<MuxClient> {
    let remembered = || {
        let id = Uuid::parse_str(session_id?).ok()?;
        left_behind().get(&id).copied()
    };
    remembered().or_else(|| told.and_then(MuxClient::parse))
}

/// The client that each terminal had at its host when its connection ended. The
/// host may not have noticed that yet.
static LEFT_BEHIND: LazyLock<Mutex<HashMap<Uuid, MuxClient>>> = LazyLock::new(Mutex::default);

fn left_behind() -> MutexGuard<'static, HashMap<Uuid, MuxClient>> {
    LEFT_BEHIND.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Opens a terminal in a tmux session that may be there already: for a tab that
/// comes back after a relaunch, has lost its connection, or shows a session that
/// the host has kept. Where the session is gone a new one takes its name.
///
/// `history_rows`: how many of the lines above the screen come with it, for a
/// terminal that is empty. `former`: the client that the tab had there before,
/// which is ended first. `session_id`: the id that the terminal had, see
/// [`session_to_open`].
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn open_kept_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    cols: u32,
    rows: u32,
    mux_session: String,
    native_engine: Option<bool>,
    native_config: Option<terminal_metal::NativeTerminalConfig>,
    prompt_row: Option<bool>,
    session_id: Option<String>,
    history_rows: Option<u32>,
    former: Option<String>,
    tmux_control: Option<bool>,
) -> Result<OpenTerminalResultDto, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let then = state.manager.unlocked().map_err(host_error)?;
    let host_id = parse_uuid(&host_id, "host")?;
    let name = mux_name(&mux_session)?.to_owned();
    let id = session_to_open(session_id.as_deref(), |id| {
        let sessions = Arc::clone(&state.sessions);
        async move { sessions.lock().await.contains_key(&id) }
    })
    .await?;
    let size = PtySize::new(cols, rows);
    let former = former_client(former.as_deref(), session_id.as_deref());
    let control = tmux_control.unwrap_or(false);
    let opened = if control {
        state
            .manager
            .open_pty_again_control(host_id, size, &name, prompt_row.unwrap_or(false), former)
            .await
    } else {
        state
            .manager
            .open_pty_again(host_id, size, &name, prompt_row.unwrap_or(false), former)
            .await
    }
    .map_err(host_error)?;
    let terminal = NewTerminal {
        id,
        then,
        host_id,
        cols,
        rows,
        mux_session: Some(name),
        native: native_engine
            .unwrap_or(false)
            .then(|| native_config.unwrap_or_default()),
        control,
    };
    serve_with_history(&app, &state, terminal, opened, history_rows.unwrap_or(0)).await
}

/// The client that a terminal is at its tmux session, for the note of its window:
/// the tab may have to end it in a later run. Asks nobody.
#[tauri::command]
pub async fn terminal_client(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<String>, String> {
    let id = parse_uuid(&session_id, "session")?;
    let sessions = state.sessions.lock().await;
    let client = sessions.get(&id).and_then(|handle| handle.client());
    Ok(client.map(|client| client.to_string()))
}

/// Ends the other clients of the session that a terminal shows: other computers
/// and other tabs, which then say that they are detached. Only for a user who
/// has asked for it.
#[tauri::command]
pub async fn end_other_clients(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    let asked = {
        let sessions = state.sessions.lock().await;
        sessions.get(&id).and_then(|handle| {
            let name = handle.mux_session()?;
            Some((
                handle.side_exec(),
                handle.client()?.end_others_command(name),
            ))
        })
    };
    let Some((side, command)) = asked else {
        return Err("the host does not say which of them is this one".into());
    };
    let said = side.exec(&command, KEY_LIMIT).await.map_err(host_error)?;
    // It is the last word. A start-up file may have left the line open.
    let said = String::from_utf8_lossy(&said.stdout);
    if said.trim_end().ends_with("ended") {
        Ok(())
    } else {
        Err("the host did not say that they are gone".into())
    }
}

/// How long a host gets to say whether it has a session, with the login.
const HAS_SESSION_LIMIT: Duration = Duration::from_secs(30);

/// Gives a terminal the tmux session back that its agent runs in. The line
/// that started the agent has made that session, so it is attached to as it is
/// and nothing is typed. Fails with `E_GONE` when the host does not have it: a
/// new shell would be no substitute, and to start an agent is for the user to
/// decide.
///
/// `session_id`: the id that the terminal had, see [`session_to_open`].
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn attach_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    cols: u32,
    rows: u32,
    mux_session: String,
    native_engine: Option<bool>,
    native_config: Option<terminal_metal::NativeTerminalConfig>,
    session_id: Option<String>,
    history_rows: Option<u32>,
    former: Option<String>,
    tmux_control: Option<bool>,
) -> Result<OpenTerminalResultDto, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let then = state.manager.unlocked().map_err(host_error)?;
    let host_id = parse_uuid(&host_id, "host")?;
    let name = mux_name(&mux_session)?.to_owned();
    let there = state
        .manager
        .has_session(host_id, &name, HAS_SESSION_LIMIT)
        .await
        .map_err(host_error)?;
    match there {
        Some(true) => {}
        Some(false) => return Err("E_GONE: the session on the host has ended".into()),
        None => return Err("E_GONE: the host has no tmux to find the session with".into()),
    }
    let id = session_to_open(session_id.as_deref(), |id| {
        let sessions = Arc::clone(&state.sessions);
        async move { sessions.lock().await.contains_key(&id) }
    })
    .await?;
    let control = tmux_control.unwrap_or(false);
    let former = former_client(former.as_deref(), session_id.as_deref());
    let opened = if control {
        state
            .manager
            .attach_pty_control(host_id, PtySize::new(cols, rows), &name, former)
            .await
    } else {
        state
            .manager
            .attach_pty(host_id, PtySize::new(cols, rows), &name, former)
            .await
    }
    .map_err(host_error)?;
    let terminal = NewTerminal {
        id,
        then,
        host_id,
        cols,
        rows,
        mux_session: Some(name),
        native: native_engine
            .unwrap_or(false)
            .then(|| native_config.unwrap_or_default()),
        control,
    };
    serve_with_history(&app, &state, terminal, opened, history_rows.unwrap_or(0)).await
}

/// The command line that has the account's login shell, whichever that is, run
/// the `sh` script `script`: csh, tcsh and fish understand little of one.
///
/// The script starts with the word splitting of every shell, which the way
/// there has switched off, and on a new line, because a start-up file may have
/// left one open.
pub(crate) fn for_login_shell(script: &str) -> String {
    stage0_encode(&format!("unset IFS\necho\n{script}"))
}

/// Run a script of the app's own on a host and return what it printed. `what`
/// is its short name, for whoever approves it. The host has `limit` to answer,
/// including the login if there is no connection to it.
pub(crate) async fn run_on_host(
    state: &AppState,
    host_id: Uuid,
    what: &str,
    script: &str,
    limit: Duration,
) -> Result<String, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let action = Action::Exec {
        host_id,
        command: what.to_owned(),
    };
    let approved = state.approval_gate.approve(&action).await;
    approved.map_err(host_error)?;
    let command = for_login_shell(script);
    let done = state.manager.exec_within(host_id, &command, limit).await;
    let done = done.map_err(host_error)?;
    Ok(String::from_utf8_lossy(&done.stdout).into_owned())
}

/// How long a host gets to say what a pane is doing. One that is there at all
/// answers in a few hundredths of a second.
const PANE_STATE_LIMIT: Duration = Duration::from_secs(2);

/// What the shell behind an open terminal is doing: waiting at its prompt,
/// running a program, showing a full-screen one. A tab that has just reattached
/// asks once, so that it can set itself up without typing anything into the
/// pane, and a tab that is about to close asks what would end with it.
///
/// The question travels on the terminal's own connection, beside its PTY.
/// Whatever keeps the host from answering (a server that allows one channel, a
/// timeout) comes back as `unknown`, never as a guess. For a terminal on this
/// machine the system is asked.
#[tauri::command]
pub async fn mux_pane_state(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<PaneStateDto, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    // Take what the question needs and let go of the map: every keystroke of
    // every terminal waits for the same lock.
    let asked = {
        let sessions = state.sessions.lock().await;
        sessions.get(&id).map(|handle| {
            (
                handle.side_exec(),
                handle.mux_session().map(str::to_owned),
                handle.client(),
            )
        })
    };
    let Some((side, name, client)) = asked else {
        let place = match state.local_sessions.lock().await.get(&id) {
            Some(handle) => handle.place(),
            None => return Err("session not found".into()),
        };
        return Ok(local_report(place).await.dto());
    };
    let report = pane_report(name.as_deref(), |script, limit| async move {
        side.exec(&script, limit).await
    });
    Ok(report.await.dto_for(client))
}

/// How long a host gets to print what a session has kept. It can be some
/// megabytes, over a connection that is slow.
const KEPT_OUTPUT_LIMIT: Duration = Duration::from_secs(20);

/// The newest lines that the tmux session behind a terminal has kept, oldest
/// first and down to the bottom of its screen, as text without any control
/// character. A window asks when the user wants to see what was printed while
/// there was no connection. It travels beside the PTY, like
/// [`mux_pane_state`].
#[tauri::command]
pub async fn mux_kept_output(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<String>, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    let asked = {
        let sessions = state.sessions.lock().await;
        sessions
            .get(&id)
            .map(|handle| (handle.side_exec(), handle.mux_session().map(str::to_owned)))
    };
    let Some((side, Some(name))) = asked else {
        return Err("the host keeps no output of this terminal".into());
    };
    let script = for_login_shell(&mux_kept_script(&name)?);
    let answer = side.exec(&script, KEPT_OUTPUT_LIMIT).await;
    let answer = answer.map_err(host_error)?;
    parse_kept(&String::from_utf8_lossy(&answer.stdout))
        .ok_or_else(|| "the host has nothing to show".into())
}

/// How long a host gets for the rows that a terminal did not get. The terminal
/// is in use meanwhile.
const KEPT_ROWS_LIMIT: Duration = Duration::from_secs(10);
/// No more rows than this are asked for, whatever the terminal could hold.
const KEPT_ROWS_MAX: u32 = 100_000;

/// The newest rows of a terminal as tmux has kept them. See
/// [`ssh_client_core::ssh::KeptRows`].
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct KeptRowsDto {
    cols: u32,
    rows: u32,
    /// How many rows above the screen there are in the text.
    above: u32,
    /// How many there are.
    history: u32,
    /// There was nothing further up.
    whole: bool,
    full_screen: bool,
    /// Text and colours, nothing else: the backend lets no other control
    /// sequence through.
    text: String,
}

/// The newest `rows` rows above the screen of the tmux session `mux_session`,
/// and its screen, for the terminal that shows it. A window asks after a burst
/// of output, of which tmux draws only a part. The question travels beside the
/// PTY, like [`mux_pane_state`]; for a terminal on this machine it is asked
/// here. `None`: there is no such session, or it does not answer.
#[tauri::command]
pub async fn mux_kept_rows(
    state: State<'_, AppState>,
    session_id: String,
    mux_session: String,
    rows: u32,
) -> Result<Option<KeptRowsDto>, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    let rows = rows.clamp(1, KEPT_ROWS_MAX);
    let script = stage0_encode(&kept_rows_script(mux_name(&mux_session)?, rows));
    let answer = beside_terminal(&state, id, script, KEPT_ROWS_LIMIT).await?;
    Ok(parse_kept_rows(&answer, rows).map(|kept| KeptRowsDto {
        cols: kept.cols,
        rows: kept.rows,
        above: kept.above,
        history: kept.history,
        whole: kept.whole,
        full_screen: kept.full_screen,
        text: kept.text,
    }))
}

/// Run a script beside the PTY of a terminal, on its host or on this machine,
/// and return what it printed.
async fn beside_terminal(
    state: &AppState,
    id: Uuid,
    script: String,
    limit: Duration,
) -> Result<Vec<u8>, String> {
    let side = {
        let sessions = state.sessions.lock().await;
        sessions.get(&id).map(|handle| handle.side_exec())
    };
    if let Some(side) = side {
        let answer = side.exec(&script, limit).await;
        return Ok(answer.map_err(host_error)?.stdout);
    }
    if !state.local_sessions.lock().await.contains_key(&id) {
        return Err("session not found".into());
    }
    local_script_output(script, limit).await
}

/// How long a host gets to empty a session. Somebody has asked for it and waits.
const CLEAR_LIMIT: Duration = Duration::from_secs(3);

/// Empty the tmux session `mux_session` as its user clears the terminal: the row
/// that is `keep` rows above the cursor becomes the first one of the screen, and
/// what was above it is gone, for every window and for what tmux draws later.
/// `true`: tmux draws the screen like that now. `false`: a program has the other
/// screen, and only the rows above it went. An error: nothing has changed.
#[tauri::command]
pub async fn mux_clear(
    state: State<'_, AppState>,
    session_id: String,
    mux_session: String,
    keep: u32,
) -> Result<bool, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    let script = stage0_encode(&mux_clear_script(&mux_session, keep)?);
    let answer = beside_terminal(&state, id, script, CLEAR_LIMIT).await?;
    parse_mux_clear(&String::from_utf8_lossy(&answer))
        .ok_or_else(|| "the host has not cleared the session".into())
}

/// The ids of sessions that are being opened for a terminal which had them
/// before.
static TAKEN_AGAIN: LazyLock<Mutex<HashSet<Uuid>>> = LazyLock::new(Mutex::default);

fn taken_again() -> MutexGuard<'static, HashSet<Uuid>> {
    TAKEN_AGAIN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long the end of a session may take to be dealt with.
const LAST_ONE_GONE: Duration = Duration::from_secs(2);

/// The sessions whose output is still on its way to the windows, also after a
/// lock has taken them out of every table. The last that they say is their end,
/// and the window would take it for that of a session that has the id by then.
static SPEAKING: LazyLock<Mutex<HashSet<Uuid>>> = LazyLock::new(Mutex::default);

struct Speaking(Uuid);

impl Speaking {
    fn begins(id: Uuid) -> Self {
        Self::all().insert(id);
        Self(id)
    }

    fn all() -> MutexGuard<'static, HashSet<Uuid>> {
        SPEAKING.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for Speaking {
    fn drop(&mut self) {
        Self::all().remove(&self.0);
    }
}

/// The id for a session that is about to be opened. Nobody else gets the same
/// one while this is there.
pub(crate) struct SessionId(Uuid);

impl SessionId {
    pub(crate) fn get(&self) -> Uuid {
        self.0
    }
}

impl Drop for SessionId {
    fn drop(&mut self) {
        taken_again().remove(&self.0);
    }
}

/// The id for a session that is about to be opened. A terminal that has lost
/// its session asks for the id of that one (`wanted`), so that everything that
/// goes by it stays as it is in the window. It gets it once nothing is left of
/// the old session (`in_use`), which is the case long before a user or a timer
/// asks for another connection. Failing that it is a new id, and the window
/// makes a new terminal for it.
pub(crate) async fn session_to_open<Used>(
    wanted: Option<&str>,
    in_use: impl Fn(Uuid) -> Used,
) -> Result<SessionId, String>
where
    Used: Future<Output = bool>,
{
    if let Some(wanted) = wanted {
        let id = parse_uuid(wanted, "session")?;
        if taken_again().insert(id) {
            let claimed = SessionId(id);
            let since = tokio::time::Instant::now();
            while Speaking::all().contains(&id) || in_use(id).await {
                if since.elapsed() >= LAST_ONE_GONE {
                    drop(claimed);
                    return Ok(SessionId(Uuid::now_v7()));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            return Ok(claimed);
        }
    }
    Ok(SessionId(Uuid::now_v7()))
}

/// What a terminal on this machine is doing, if the system can tell.
async fn local_report(place: Option<platform::ShellPlace>) -> PaneReport {
    let unknown = PaneReport::bare(PaneState::Unknown);
    #[cfg(unix)]
    if let Some(place) = place {
        let asked = tokio::task::spawn_blocking(move || crate::mux::local_pane_report(&place));
        return asked.await.unwrap_or(unknown);
    }
    #[cfg(not(unix))]
    let _ = place;
    unknown
}

/// What the pane of the tmux session `name` is doing. `run` puts the question
/// to the host: it is given the script and how long the host has to answer.
pub(crate) async fn pane_report<Run, Answer>(name: Option<&str>, run: Run) -> PaneReport
where
    Run: FnOnce(String, Duration) -> Answer,
    Answer: Future<Output = ssh_client_core::Result<ExecResult>>,
{
    let unknown = PaneReport::bare(PaneState::Unknown);
    // A terminal that was not opened in tmux has no pane to ask about.
    let Some(name) = name else {
        return unknown;
    };
    let Ok(script) = mux_pane_state_script(name) else {
        return unknown;
    };
    match run(for_login_shell(&script), PANE_STATE_LIMIT).await {
        Ok(answer) => parse_pane_state(&String::from_utf8_lossy(&answer.stdout)),
        Err(_) => unknown,
    }
}

/// The key that the shell behind an SSH terminal signs its marks with, as far
/// as anybody can tell. Ask before the terminal's first output is read: the
/// key has to be known by then.
///
/// `given` is the secret in the command that opened the terminal, for the
/// shell that this command starts. A tmux session that was there before has
/// another shell, with the secret it got when it was made. So the session is
/// asked, beside the terminal, which takes as long as its shell needs to draw
/// the first prompt or a little longer. Both begin with the start-up files of
/// the account's login shell, so a host that is slow with the answer is as
/// slow with the terminal: the time to answer begins when there is something
/// to show. A session that gave no answer is not believed for as long as the
/// tab is open, and the window gets to see its key.
///
/// `output` is the terminal's, and comes back with everything that the host
/// has sent meanwhile still in it.
pub(crate) async fn shell_secret(
    side: PtyExec,
    mux_session: Option<&str>,
    given: Option<SessionSecret>,
    output: mpsc::Receiver<Bytes>,
) -> (Option<SessionSecret>, mpsc::Receiver<Bytes>) {
    let report = pane_report(mux_session, |script, _limit| async move {
        side.exec(&script, KEY_LIMIT).await
    });
    let (report, output) = beside(report, output, PANE_STATE_LIMIT).await;
    let report = report.unwrap_or_else(|| PaneReport::bare(PaneState::Unknown));
    (secret_in_force(report, given), output)
}

/// How long a tab waits for its key on a host that shows nothing at all.
const KEY_LIMIT: Duration = Duration::from_secs(10);

/// How much of a terminal's output is kept while its host is asked something.
const KEPT_LIMIT: usize = 16 << 20;

/// Wait for `answer`, which comes over the connection that also carries
/// `output`, but not longer than `patience` once there is output or the end
/// of it.
///
/// That connection stands still once the queue of `output` is full and nobody
/// takes anything from it: for the answer, and for every other terminal on it.
/// A program that prints without a pause fills the queue in a moment. So it is
/// emptied before that, and what was taken comes first in the output that is
/// returned. Most terminals have said next to nothing by then, and theirs is
/// returned as it was.
async fn beside<T>(
    answer: impl Future<Output = T>,
    mut output: mpsc::Receiver<Bytes>,
    patience: Duration,
) -> (Option<T>, mpsc::Receiver<Bytes>) {
    let mut answer = pin!(answer);
    let mut look = tokio::time::interval(Duration::from_millis(5));
    let mut since = None;
    let (mut early, mut kept) = (Vec::new(), 0);
    let answer = loop {
        tokio::select! {
            biased;
            answer = &mut answer => break Some(answer),
            _ = look.tick() => {
                if since.is_none() && (!output.is_empty() || output.is_closed()) {
                    since = Some(Instant::now());
                }
                if since.is_some_and(|since| since.elapsed() >= patience) {
                    break None;
                }
                while kept < KEPT_LIMIT
                    && output.len() > output.max_capacity() / 2
                    && let Ok(data) = output.try_recv()
                {
                    kept += data.len();
                    early.push(data);
                }
            }
        }
    };
    if early.is_empty() {
        return (answer, output);
    }
    // It holds one piece, so the host is slowed down when the app is.
    let (sender, receiver) = mpsc::channel(1);
    tokio::spawn(async move {
        for data in early {
            if sender.send(data).await.is_err() {
                return;
            }
        }
        while let Some(data) = output.recv().await {
            if sender.send(data).await.is_err() {
                return;
            }
        }
    });
    (answer, receiver)
}

/// A session that says no secret is one of two. It is being made at this
/// moment: then its shell gets `given`. Or it is older than the secrets: then
/// its shell signs nothing, and the marks count as little with a key that
/// nobody signs with as they do without one.
pub(crate) fn secret_in_force(
    report: PaneReport,
    given: Option<SessionSecret>,
) -> Option<SessionSecret> {
    report.secret.or(given)
}

/// The start-up file of the system's that zsh reads before any of the user's:
/// where most builds have it, where Debian's and Arch's have it, and where
/// that of a managed Mac is.
const SYSTEM_ZSHENV: [&str; 3] = [
    "/etc/zshenv",
    "/etc/zsh/zshenv",
    "/private/var/db/ManagedConfigurationFiles/com.apple.zsh/etc/zshenv",
];

/// The variable that gives a local shell the secret for its marks. `files`
/// are the start-up files (name and content) that the app has written for it.
///
/// `None` where the secret would stay in the shell's environment, for every
/// program of the tab to read: no file of the app's takes it out, or a file of
/// the system's sends zsh past them.
pub(crate) fn secret_variable(
    shell: HookShell,
    files: &[(&str, &str)],
) -> Option<(String, String)> {
    secret_variable_behind(&SYSTEM_ZSHENV, shell, files)
}

/// [`secret_variable`] on a system whose own files for zsh are `system_zshenv`.
fn secret_variable_behind(
    system_zshenv: &[&str],
    shell: HookShell,
    files: &[(&str, &str)],
) -> Option<(String, String)> {
    let sent_elsewhere = shell == HookShell::Zsh
        && system_zshenv
            .iter()
            .filter_map(|path| std::fs::read(path).ok())
            .any(|text| sends_zsh_elsewhere(&String::from_utf8_lossy(&text)));
    if sent_elsewhere {
        return None;
    }
    SessionSecret::variable_for(files)
}

/// Whether a start-up file may keep zsh from the files that come next: it
/// names the variable with their directory, or the option that they are read
/// at all (`NO_RCS`, which zsh also takes without the `_` and in any case).
fn sends_zsh_elsewhere(text: &str) -> bool {
    text.lines()
        .map(str::trim_start)
        .filter(|line| !line.starts_with('#'))
        .any(|line| {
            line.contains("ZDOTDIR") || line.replace('_', "").to_lowercase().contains("rcs")
        })
}

/// What became of a terminal whose connection was asked for a sign of life.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum SessionProbe {
    /// It works.
    Alive,
    /// There was no sign of life, but the host cannot be reached anew either.
    /// The terminal was left as it is: ask again later.
    Unknown,
    /// The terminal has ended, now or before. Its window hears of that the way
    /// it always does.
    Ended,
}

impl From<ProbeAnswer> for SessionProbe {
    fn from(answer: ProbeAnswer) -> Self {
        match answer {
            ProbeAnswer::Alive => Self::Alive,
            ProbeAnswer::Unknown => Self::Unknown,
            ProbeAnswer::Ended => Self::Ended,
        }
    }
}

/// Find out whether a terminal's connection still works, and end the terminal
/// if it does not and the host can be reached.
///
/// Asked after something that takes connections away without a word: the
/// computer has slept, or the network has changed. A local terminal has no
/// connection, and is alive for as long as it is open.
#[tauri::command]
pub async fn probe_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SessionProbe, String> {
    ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    // This can take many seconds, and every key waits for the map.
    let probe = state.sessions.lock().await.get(&id).map(|h| h.probe());
    if let Some(probe) = probe {
        let answer = state.manager.probe(&probe).await;
        return answer.map(SessionProbe::from).map_err(host_error);
    }
    let local = state.local_sessions.lock().await;
    Ok(match local.get(&id) {
        Some(handle) if handle.is_open() => SessionProbe::Alive,
        _ => SessionProbe::Ended,
    })
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::AtomicUsize;

    use platform_desktop::{FixedAppPaths, MemorySecretStore};
    use ssh_client_core::model::SecretString;
    use ssh_client_core::terminal::TMUX_INTEGRATION_VERSION;
    use ssh_client_core::vault::VaultRepository;
    use uuid::Uuid;

    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    #[tokio::test]
    async fn a_terminal_gets_the_id_of_its_last_session_once_that_is_gone() {
        let old = Uuid::now_v7();
        let wanted = old.to_string();
        let free = |_| async { false };

        let first = session_to_open(Some(&wanted), free).await.unwrap();
        assert_eq!(first.get(), old);
        // Another window asks for the same one at the same time.
        let second = session_to_open(Some(&wanted), free).await.unwrap();
        assert_ne!(second.get(), old);
        drop(first);
        let again = session_to_open(Some(&wanted), free).await.unwrap();
        assert_eq!(again.get(), old);
        drop(again);

        // What is left of the old session goes away while this one waits.
        let looks = AtomicUsize::new(0);
        let clearing = |_| async { looks.fetch_add(1, Ordering::Relaxed) < 3 };
        let id = session_to_open(Some(&wanted), clearing).await.unwrap();
        assert_eq!(id.get(), old);
        drop(id);

        assert_ne!(session_to_open(None, free).await.unwrap().get(), old);
        assert!(session_to_open(Some("../x"), free).await.is_err());
    }

    #[tokio::test]
    async fn a_session_that_is_open_keeps_its_id() {
        let open = Uuid::now_v7();
        let wanted = open.to_string();
        // A lock has taken it out of the table, and it has not said its last.
        let old = Uuid::parse_str(&wanted).unwrap();
        let speaking = Speaking::begins(old);
        let waits = session_to_open(Some(&wanted), |_| async { false });
        tokio::pin!(waits);
        let moment = Duration::from_millis(100);
        assert!(tokio::time::timeout(moment, &mut waits).await.is_err());
        drop(speaking);
        assert_eq!(waits.await.unwrap().get(), old);

        let id = session_to_open(Some(&wanted), |_| async { true }).await;
        assert_ne!(id.unwrap().get(), open);
    }

    #[test]
    fn activity_is_passed_on_once_per_interval() {
        let clock = ActivityClock::new(5 * SECOND);

        // A key held from the moment the app starts: one report per 30 ms for
        // a minute.
        let mut passed_on = Vec::new();
        for step in 0..2000u32 {
            let now = step * Duration::from_millis(30);
            if clock.due(now) {
                passed_on.push(now.as_millis());
            }
        }
        assert_eq!(
            passed_on,
            [
                0, 5010, 10020, 15030, 20040, 25050, 30060, 35070, 40080, 45090, 50100, 55110
            ]
        );

        // Then nothing for a while: the next report goes straight through.
        assert!(clock.due(10 * 60 * SECOND));
        assert!(!clock.due(10 * 60 * SECOND + 4999 * Duration::from_millis(1)));
        assert!(clock.due(10 * 60 * SECOND + 5 * SECOND));
    }

    #[test]
    fn a_report_that_lost_a_race_is_not_passed_on_late() {
        let clock = ActivityClock::new(5 * SECOND);
        assert!(clock.due(20 * SECOND));
        // Read its time before the report above, ran after it.
        assert!(!clock.due(19 * SECOND));
        assert!(!clock.due(24 * SECOND));
        assert!(clock.due(25 * SECOND));
    }

    #[test]
    fn reports_from_many_threads_at_once_are_passed_on_once() {
        let clock = ActivityClock::new(5 * SECOND);
        let passed_on = AtomicUsize::new(0);
        for round in 0..200u32 {
            let now = round * 5 * SECOND;
            std::thread::scope(|scope| {
                for _ in 0..8 {
                    scope.spawn(|| {
                        if clock.due(now) {
                            passed_on.fetch_add(1, Ordering::Relaxed);
                        }
                    });
                }
            });
        }
        assert_eq!(passed_on.load(Ordering::Relaxed), 200);
    }

    /// A directory for one test's vault, removed when the test ends.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("tethra-activity-{}", Uuid::now_v7()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A vault that nobody has created yet.
    fn new_vault(scratch: &ScratchDir, idle: Duration) -> Vault {
        Vault::open_with_idle(
            Arc::new(FixedAppPaths {
                data: scratch.0.join("data"),
                cache: scratch.0.join("cache"),
            }),
            Arc::new(MemorySecretStore::default()),
            idle,
        )
        .unwrap()
    }

    /// The whole path a reported key press takes on this side of the IPC
    /// boundary, against a real vault and its real clock: while reports keep
    /// coming the vault outlives its idle timeout several times over, and
    /// once they stop it locks.
    #[tokio::test]
    async fn reported_activity_keeps_a_real_vault_unlocked() {
        const IDLE: Duration = Duration::from_millis(600);
        const PACE: Duration = Duration::from_millis(100);

        let scratch = ScratchDir::new();
        let vault = new_vault(&scratch, IDLE);
        let password = SecretString::new("activity");
        vault.create(&password, false).await.unwrap();
        let clock = ActivityClock::new(Duration::from_millis(10));

        // Report activity every 100 ms for three idle timeouts. This runs in
        // real time, so a machine that stalls for longer than the timeout
        // between two reports proves nothing either way: such a run is
        // thrown away and repeated.
        let mut kept_pace = false;
        for _attempt in 0..5 {
            let mut previous = Instant::now();
            if !vault.note_activity().await.unwrap() {
                vault.unlock(&password).await.unwrap();
                continue;
            }
            let mut longest_gap = Duration::ZERO;
            for _ in 0..18 {
                tokio::time::sleep(PACE).await;
                longest_gap = longest_gap.max(previous.elapsed());
                previous = Instant::now();
                clock.note(&vault).await;
            }
            let unlocked = vault.is_unlocked().await.unwrap();
            longest_gap = longest_gap.max(previous.elapsed());
            // Two neighbouring gaps under half the timeout each cannot hide a
            // stall as long as the timeout.
            if longest_gap < IDLE / 2 {
                assert!(
                    unlocked,
                    "the vault locked although activity was reported every {PACE:?}"
                );
                kept_pace = true;
                break;
            }
        }
        assert!(kept_pace, "this machine never kept the pace the test needs");

        tokio::time::sleep(IDLE + PACE).await;
        assert!(
            !vault.is_unlocked().await.unwrap(),
            "the vault must lock once the reports stop"
        );
    }

    /// A connection that is open lets anybody in without the vault. So a
    /// locked vault is an error of its own, and the vault counts as locked
    /// from the moment the app says that it is about to be.
    #[tokio::test]
    async fn a_locked_vault_is_an_error_of_its_own() {
        let scratch = ScratchDir::new();
        let vault = Arc::new(new_vault(&scratch, Duration::from_secs(600)));
        let repo = Arc::new(VaultRepository::new(Arc::clone(&vault)));
        let manager = SessionManager::with_defaults(Arc::clone(&repo) as _, repo);
        let locked = || Err("E_LOCKED: vault is locked".to_owned());

        assert_eq!(ensure_unlocked(&vault, &manager).await, locked());
        let password = SecretString::new("lock");
        vault.create(&password, false).await.unwrap();
        assert_eq!(ensure_unlocked(&vault, &manager).await, Ok(()));

        manager.set_locked(true);
        assert_eq!(ensure_unlocked(&vault, &manager).await, locked());
        manager.set_locked(false);
        assert_eq!(ensure_unlocked(&vault, &manager).await, Ok(()));

        vault.lock().await.unwrap();
        assert_eq!(ensure_unlocked(&vault, &manager).await, locked());
        let failed = manager.exec(Uuid::now_v7(), "true").await;
        assert_eq!(failed.map(|_| ()).map_err(host_error), locked());

        vault.unlock(&password).await.unwrap();
        assert_eq!(ensure_unlocked(&vault, &manager).await, Ok(()));
        // Every other error keeps the text it has everywhere.
        let failed = manager.exec(Uuid::now_v7(), "true").await;
        let failed = failed.map(|_| ()).expect_err("there is no such host");
        assert!(!host_error(failed).contains("E_LOCKED"));
    }

    fn manager() -> SessionManager {
        SessionManager::with_defaults(
            Arc::new(ssh_client_core::ssh::InMemoryHostStore::new()),
            Arc::new(ssh_client_core::ssh::StaticAuthProvider::password("none")),
        )
    }

    /// A shell on this computer is open behind the lock screen. Nobody types
    /// into it there, and a program in it that has asked the terminal
    /// something does not hang.
    #[test]
    fn behind_a_lock_only_the_terminal_itself_writes_to_a_shell() {
        let manager = manager();
        let (typed, answer) = (b"rm -rf x\r".as_slice(), b"\x1b[24;80R".as_slice());
        assert_eq!(may_be_written(&manager, typed), Ok(()));
        manager.set_locked(true);
        assert_eq!(may_be_written(&manager, typed), Err(LOCKED.into()));
        assert_eq!(may_be_written(&manager, answer), Ok(()));
        assert_eq!(refuse_locked(&manager), Err(LOCKED.into()));
        manager.set_locked(false);
        assert_eq!(may_be_written(&manager, typed), Ok(()));
    }

    /// Logging in takes seconds, and the lock can come in between. It closes
    /// what is in the table, so what comes after it may not get in there. Not
    /// either when the vault is unlocked again by then: nobody knows of it.
    #[tokio::test]
    async fn what_was_asked_for_before_a_lock_is_not_kept_after_it() {
        let (manager, table) = (manager(), tokio::sync::Mutex::default());
        let id = Uuid::now_v7();
        let then = manager.unlocked().unwrap();
        assert_eq!(
            keep_unless_locked(&manager, then, &table, id, 1).await,
            Ok(())
        );

        manager.set_locked(true);
        table.lock().await.clear();
        assert_eq!(
            keep_unless_locked(&manager, then, &table, id, 2).await,
            Err(2)
        );
        manager.set_locked(false);
        assert_eq!(
            keep_unless_locked(&manager, then, &table, id, 3).await,
            Err(3)
        );
        assert!(table.lock().await.is_empty());

        let now = manager.unlocked().unwrap();
        assert_eq!(
            keep_unless_locked(&manager, now, &table, id, 4).await,
            Ok(())
        );
    }

    /// Once the vault is locked nothing may reach a host: whatever could looks
    /// at the vault before it looks at a session or runs anything.
    /// The network is often not back yet when a tab tries again for the first time.
    #[test]
    fn a_client_left_behind_is_known_for_as_many_tries_as_it_takes() {
        let id = Uuid::now_v7();
        let client = |text| MuxClient::parse(text).expect("a client");
        left_behind().insert(id, client("40.7"));
        for told in [None, Some("30.7"), None] {
            let former = former_client(told, Some(&id.to_string()));
            assert_eq!(former, Some(client("40.7")));
        }
        assert_eq!(former_client(Some("30.7"), None), Some(client("30.7")));
        left_behind().remove(&id);
    }

    #[test]
    fn whatever_reaches_a_host_checks_the_lock_before_anything_else() {
        // A Windows checkout may store the file with CR LF.
        let source = include_str!("session_cmds.rs").replace("\r\n", "\n");
        let steps: [(&str, &[&str]); 7] = [
            (
                "pub async fn attach_terminal(",
                &[
                    "parse_uuid(",
                    "has_session(",
                    "state.sessions",
                    "attach_pty(",
                ],
            ),
            (
                "pub async fn open_kept_terminal(",
                &["parse_uuid(", "state.sessions", "open_pty_again("],
            ),
            (
                "pub async fn end_other_clients(",
                &["parse_uuid(", "state.sessions", "side_exec()"],
            ),
            (
                "pub async fn mux_pane_state(",
                &[
                    "parse_uuid(",
                    "state.sessions",
                    "state.local_sessions",
                    "side_exec()",
                    "pane_report(",
                ],
            ),
            (
                "pub async fn probe_session(",
                &[
                    "parse_uuid(",
                    "state.sessions",
                    "state.local_sessions",
                    ".probe(",
                ],
            ),
            (
                "pub async fn mux_kept_output(",
                &[
                    "parse_uuid(",
                    "state.sessions",
                    "for_login_shell(",
                    "side.exec(",
                ],
            ),
            (
                "pub(crate) async fn run_on_host(",
                &["approval_gate", "for_login_shell(script)", "exec_within("],
            ),
        ];
        for (command, steps) in steps {
            let body = between(&source, command, "\n}\n");
            let checked = body
                .find("ensure_unlocked(state.repo.vault(), &state.manager).await?;")
                .unwrap_or_else(|| panic!("{command} no longer checks that the vault is unlocked"));
            for step in steps {
                let at = body.find(step).unwrap_or_else(|| {
                    panic!("`{step}` not found: point this check at its new place")
                });
                assert!(checked < at, "`{step}` comes before the vault is checked");
            }
        }
    }

    /// Asking about a pane is not a person using the app. A tab asks by itself
    /// after a reattach, and anything that asks again later, on a paste or on
    /// a timer, must not hold the vault open by doing so.
    #[test]
    fn asking_about_a_pane_reports_no_activity() {
        let source = include_str!("session_cmds.rs").replace("\r\n", "\n");
        let command = between(&source, "pub async fn mux_pane_state(", "\n}\n");
        let report = between(&source, "async fn pane_report<", "\n}\n");
        assert_no_reporter(command, "mux_pane_state");
        assert_no_reporter(report, "pane_report");
    }

    /// What a host said about bash waiting at its prompt.
    const AT_PROMPT: &str = "tethra-pane|ok|shell|hooks\n\
        8267|0|5|0|80|24|0|1796936561|0|0|0|0\n\
        bash\n\
        /home/qa\n\
        tethra-pane|end\n";

    fn said(stdout: &str, exit_code: u32) -> ssh_client_core::Result<ExecResult> {
        Ok(ExecResult {
            stdout: stdout.as_bytes().to_vec(),
            stderr: Vec::new(),
            exit_code,
        })
    }

    #[tokio::test]
    async fn the_host_is_asked_once_with_the_script_for_that_session_and_two_seconds() {
        let asked = std::sync::Mutex::new(Vec::new());
        let report = pane_report(Some("tethra-ab12cd34"), |script, limit| {
            asked.lock().unwrap().push((script, limit));
            async { said(AT_PROMPT, 0) }
        })
        .await;

        assert_eq!(report, parse_pane_state(AT_PROMPT));
        assert_eq!(
            serde_json::to_value(report.dto()).unwrap()["state"],
            "prompt"
        );
        let script = for_login_shell(&mux_pane_state_script("tethra-ab12cd34").unwrap());
        assert_eq!(*asked.lock().unwrap(), [(script, Duration::from_secs(2))]);
    }

    /// A terminal that was not opened in tmux, and a name no terminal can
    /// have been opened with, are answered without a word to the host.
    #[tokio::test]
    async fn nothing_is_run_for_a_terminal_without_a_tmux_session() {
        for name in [None, Some(""), Some("x'; touch pwned; '"), Some("a:b")] {
            let asked = AtomicUsize::new(0);
            let report = pane_report(name, |_script, _limit| {
                asked.fetch_add(1, Ordering::SeqCst);
                async { said(AT_PROMPT, 0) }
            })
            .await;

            assert_eq!(report, PaneReport::bare(PaneState::Unknown), "{name:?}");
            assert_eq!(asked.load(Ordering::SeqCst), 0, "{name:?} reached the host");
        }
    }

    #[tokio::test]
    async fn a_host_that_does_not_answer_is_unknown_and_not_an_error() {
        let unknown = PaneReport::bare(PaneState::Unknown);
        let failures = [
            ssh_client_core::Error::Ssh("remote command timed out".into()),
            ssh_client_core::Error::ChannelClosed,
            ssh_client_core::Error::SessionClosed,
        ];
        for failure in failures {
            let report = pane_report(Some("tethra-ab12cd34"), |_, _| async { Err(failure) });
            assert_eq!(report.await, unknown);
        }
        // A host that ran something else: its login shell had no `command`,
        // or printed an error and gave up.
        for (stdout, exit_code) in [("", 127), ("sh: command: not found\n", 127), ("", 0)] {
            let report = pane_report(Some("tethra-ab12cd34"), |_, _| async move {
                said(stdout, exit_code)
            });
            assert_eq!(report.await, unknown, "{stdout:?}");
        }
    }

    fn secret(digit: &str) -> SessionSecret {
        SessionSecret::from_hex(&digit.repeat(64)).expect("64 digits")
    }

    #[tokio::test]
    async fn the_secret_a_session_keeps_goes_before_the_one_in_the_command() {
        let kept = format!("hooks|{}.{}.", TMUX_INTEGRATION_VERSION, "a".repeat(64));
        let keeps = AT_PROMPT.replacen("hooks", &kept, 1);
        let none = "tethra-pane|gone\ntethra-pane|end\n";
        for (said_by_the_host, given, key) in [
            // It was there before this terminal, whatever the command held.
            (&*keeps, Some("b"), Some("a")),
            (&*keeps, None, Some("a")),
            // It is being made, or it is older than the secrets.
            (AT_PROMPT, Some("b"), Some("b")),
            (AT_PROMPT, None, None),
            (none, Some("b"), Some("b")),
            // There is no tmux, or no answer.
            (
                "tethra-pane|notmux\ntethra-pane|end\n",
                Some("b"),
                Some("b"),
            ),
            ("", Some("b"), Some("b")),
            ("", None, None),
        ] {
            let report = pane_report(Some("tethra-ab12cd34"), |_, _| async {
                said(said_by_the_host, 0)
            });
            let found = secret_in_force(report.await, given.map(secret));
            let expected = key.map(secret);
            assert_eq!(found, expected, "{said_by_the_host:?} and {given:?}");
        }
    }

    /// A connection as a terminal and a question share it: what the host sends
    /// for one of them waits for what it has sent before for the other.
    async fn asked_beside(chunks: u32) -> Vec<Bytes> {
        let (terminal, output) = mpsc::channel(8);
        let (host, answer) = tokio::sync::oneshot::channel();
        let connection = tokio::spawn(async move {
            for number in 0..chunks {
                let data = Bytes::from(number.to_string());
                terminal.send(data).await.expect("somebody listens");
            }
            host.send("the key").expect("somebody asked");
            for text in ["later", "last"] {
                tokio::time::sleep(Duration::from_millis(1)).await;
                terminal.send(text.into()).await.expect("still there");
            }
        });
        let (answer, mut output) = beside(answer, output, Duration::from_secs(2)).await;
        let answer = answer.expect("the host gets its answer through");
        assert_eq!(answer, Ok("the key"));
        let mut read = Vec::new();
        while let Some(data) = output.recv().await {
            read.push(data);
        }
        connection.await.expect("all was sent");
        read
    }

    /// The pane of a tab that comes back may hold a program that prints
    /// without a pause. The answer has to get past that, and nothing of it may
    /// be lost or change its place.
    #[tokio::test]
    async fn a_host_is_heard_while_its_terminal_prints_without_a_pause() {
        for chunks in [0, 1, 4, 5, 8, 9, 40, 500] {
            let read = asked_beside(chunks).await;
            let numbers = (0..chunks).map(|number| number.to_string());
            let texts = ["later", "last"].map(str::to_owned);
            let expected: Vec<String> = numbers.chain(texts).collect();
            assert_eq!(read, expected, "{chunks}");
        }
    }

    /// The time to answer is counted from the moment there is something to show.
    /// A host that needs long for both is asked to the end, and one that shows
    /// its terminal and does not answer keeps nobody waiting.
    #[tokio::test]
    async fn the_time_to_answer_begins_with_the_output() {
        const PATIENCE: Duration = Duration::from_millis(400);
        let later = |factor| tokio::time::sleep(PATIENCE * factor);
        let started = Instant::now();

        let (terminal, output) = mpsc::channel(8);
        let (answer, _output) = beside(later(3), output, PATIENCE).await;
        assert_eq!(answer, Some(()), "nothing was shown before it");

        // Output, and the end of a terminal that had none.
        for data in [Some(Bytes::from_static(b"ready")), None] {
            let (terminal, output) = mpsc::channel(8);
            let asked = Instant::now();
            if let Some(data) = data.clone() {
                terminal.try_send(data).expect("room");
            } else {
                drop(terminal);
            }
            let (answer, mut output) = beside(later(60), output, PATIENCE).await;
            assert_eq!(answer, None, "{data:?}");
            assert!(asked.elapsed() >= PATIENCE, "{data:?}");
            assert_eq!(output.try_recv().ok(), data);
        }
        assert!(started.elapsed() < PATIENCE * 30);
        drop(terminal);
    }

    /// The end of a terminal whose output was kept is as good as any other:
    /// the sender hears that nobody listens, and the reader that nobody sends.
    #[tokio::test]
    async fn a_terminal_that_ends_while_its_host_is_asked_is_read_to_the_end() {
        let (terminal, output) = mpsc::channel(8);
        for _ in 0..8 {
            terminal.try_send(Bytes::from_static(b"x")).expect("room");
        }
        let answer = tokio::time::sleep(Duration::from_millis(50));
        let sender = terminal.clone();
        let (_, mut output) = beside(answer, output, Duration::from_secs(2)).await;
        drop(terminal);
        output.recv().await.expect("the first");
        drop(output);
        let closed = async { while sender.send(Bytes::from_static(b"y")).await.is_ok() {} };
        let closed = tokio::time::timeout(Duration::from_secs(2), closed).await;
        assert!(closed.is_ok(), "the sender never hears of it");
    }

    /// With a file of the system's like these, zsh never reads the one that
    /// takes the secret out of the environment.
    #[test]
    fn a_system_file_that_sends_zsh_elsewhere_is_recognised() {
        for text in [
            "export ZDOTDIR=\"$HOME/.config/zsh\"",
            "# mine\n  : ${ZDOTDIR:=$HOME/.zsh}",
            "unsetopt rcs",
            "setopt NO_RCS",
            "setopt norcs",
        ] {
            assert!(sends_zsh_elsewhere(text), "{text:?}");
        }
        for text in [
            "",
            "# NO_RCS and ZDOTDIR can be set in here",
            "export PATH=/usr/local/bin:/usr/bin:/bin\nsource /etc/zshenv.local",
        ] {
            assert!(!sends_zsh_elsewhere(text), "{text:?}");
        }
    }

    /// A shell gets a secret only if it will take it out of its environment
    /// before any program starts.
    #[test]
    fn a_shell_that_would_hand_its_secret_on_gets_none() {
        const TAKES_IT: [(&str, &str); 2] = [
            (".zshenv", "unset -v TETHRA_MARK_KEY"),
            ("bashrc", "unset -v TETHRA_MARK_KEY"),
        ];
        let name = format!("tethra-zshenv-{}", uuid::Uuid::new_v4());
        let file = std::env::temp_dir().join(name);
        let path = file.to_str().expect("a path");
        let system = [path, "/nonexistent/zshenv"];
        let (zsh, bash) = (HookShell::Zsh, HookShell::Bash);
        for (text, shell, files, gets_one) in [
            (None, zsh, &TAKES_IT[..], true),
            (None, zsh, &[(".zshenv", "true")], false),
            (None, zsh, &[], false),
            (Some(&b"umask 022\n"[..]), zsh, &TAKES_IT, true),
            (Some(b"ZDOTDIR=$HOME/zsh\n"), zsh, &TAKES_IT, false),
            // Not all of it has to be text.
            (Some(b"# \xff\nZDOTDIR=$HOME/zsh\n"), zsh, &TAKES_IT, false),
            // bash does not read that file.
            (Some(b"ZDOTDIR=$HOME/zsh\n"), bash, &TAKES_IT, true),
        ] {
            if let Some(text) = text {
                std::fs::write(&file, text).expect("a start-up file");
            }
            let variable = secret_variable_behind(&system, shell, files);
            let _ = std::fs::remove_file(&file);
            assert_eq!(variable.is_some(), gets_one, "{text:?} and {files:?}");
            if let Some(variable) = variable {
                assert!(SessionSecret::in_environment(&[variable]).is_some());
            }
        }
    }

    /// A vault whose idle time is up locks by itself, but nobody is told: the
    /// app closes the sessions when it next looks. Under the shortest idle
    /// lock there is, that has to be soon after it, not half a lock later.
    #[test]
    fn the_app_looks_for_a_lock_often_enough_for_the_shortest_one() {
        let scratch = ScratchDir::new();
        let vault = Vault::open_with_idle(
            Arc::new(FixedAppPaths {
                data: scratch.0.join("data"),
                cache: scratch.0.join("cache"),
            }),
            Arc::new(MemorySecretStore::default()),
            10 * 60 * SECOND,
        )
        .unwrap();
        vault.set_idle_timeout_secs(1);
        let shortest = vault.idle_timeout();
        assert!(
            crate::IDLE_CHECK * 10 <= shortest,
            "sessions stay open for up to {:?} after a lock that came after {shortest:?}",
            crate::IDLE_CHECK
        );
    }

    /// Bytes reach a PTY from two places: the `terminal_input` command and
    /// the native view's input queue. Keys travel there, and so does every
    /// answer the terminal gives a program. Neither place may report activity.
    #[test]
    fn pty_write_paths_do_not_report_activity() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = include_str!("native_terminal.rs").replace("\r\n", "\n");
        let command = between(&lib, "async fn terminal_input(", "\n}\n");
        let native_queue = between(
            &native,
            "NativeTerminalEvent::Input {",
            "NativeTerminalEvent::Resize {",
        );
        for (place, source) in [
            ("terminal_input", command),
            ("the native input queue", native_queue),
        ] {
            for reporter in ["note_user_activity", "note_activity", "ActivityClock"] {
                assert!(
                    !source.contains(reporter),
                    "{place} calls {reporter}: terminal replies are written there too, so a \
                     program that prints a query every few seconds would keep the vault unlocked"
                );
            }
        }
    }

    /// Reporting activity is for the handler of a person's own key press,
    /// click, scroll or paste, and for nothing else in this crate. A helper
    /// that `terminal_input` calls, the output pump, a transfer and a timer
    /// all run with nobody there, so no other source file names a reporter.
    /// The glue for the native view may, in one place: the arm for the event
    /// the view sends on the person's own input, calling the reporter by its
    /// full path. That event is `UserActivity`. No other arm may: bytes for
    /// the PTY, a change of size or focus and what a program printed come
    /// without a key being pressed, and an action the person picks comes with
    /// a key or a click that `UserActivity` has reported already.
    #[test]
    fn only_the_handler_of_a_persons_input_reports_activity() {
        const PERSONS_INPUT: [&str; 1] = ["UserActivity"];

        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut read = Vec::new();
        for path in rust_sources(&src) {
            let name = path.strip_prefix(&src).unwrap().to_string_lossy();
            let source = std::fs::read_to_string(&path).unwrap();
            match &*name {
                // Defines the reporters.
                "session_cmds.rs" => {}
                "native_terminal.rs" => {
                    let mut pieces = source.split("NativeTerminalEvent::");
                    assert_no_reporter(pieces.next().unwrap_or_default(), &name);
                    for piece in pieces {
                        let (arm, rest) = arm_and_rest(piece);
                        let event: String =
                            arm.chars().take_while(|c| c.is_alphanumeric()).collect();
                        if !PERSONS_INPUT.contains(&event.as_str()) {
                            assert_no_reporter(arm, &format!("the native view's {event} event"));
                        }
                        assert_no_reporter(rest, &name);
                    }
                }
                _ => {
                    // Registering the command is not calling it.
                    let source = source.replace("session_cmds::vault_note_activity,", "");
                    assert_no_reporter(&source, &name);
                }
            }
            read.push(name.into_owned());
        }
        for file in ["lib.rs", "native_terminal.rs", "session_cmds.rs"] {
            assert!(
                read.iter().any(|name| name == file),
                "{file} was not read: point this check at the crate's sources"
            );
        }
    }

    fn assert_no_reporter(source: &str, place: &str) {
        for reporter in ["note_user_activity", "note_activity", "ActivityClock"] {
            assert!(
                !source.contains(reporter),
                "{place} names {reporter}. Activity is a person's own key press, click, scroll \
                 or paste, reported by the handler of that event and by nothing else: whatever \
                 happens without one would keep the vault unlocked with nobody there"
            );
        }
    }

    /// Splits the text after an event's name into the match arm it opens and
    /// what follows that arm. The arms of the handler start eight spaces in,
    /// so an arm ends before the first line that starts further out.
    fn arm_and_rest(piece: &str) -> (&str, &str) {
        const ARM_INDENT: usize = 8;
        let mut end = 0;
        for (index, line) in piece.split_inclusive('\n').enumerate() {
            let indent = line.len() - line.trim_start_matches(' ').len();
            if index > 0 && indent < ARM_INDENT && !line.trim().is_empty() {
                break;
            }
            end += line.len();
        }
        piece.split_at(end)
    }

    /// Every `.rs` file under `dir`.
    fn rust_sources(dir: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(rust_sources(&path));
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                found.push(path);
            }
        }
        found
    }

    /// The text from `start` up to the next `end`. Panics when either is
    /// missing, so a check built on it cannot pass by looking at nothing.
    fn between<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
        let from = source
            .find(start)
            .unwrap_or_else(|| panic!("`{start}` not found: point this check at its new place"));
        let length = source[from..]
            .find(end)
            .unwrap_or_else(|| panic!("`{end}` not found after `{start}`"));
        &source[from..from + length]
    }
}
