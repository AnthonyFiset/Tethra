//! What is open in Rust, for a page that has been loaded anew.
//!
//! The process that draws a window can end: macOS stops it when memory is
//! short, and Tauri loads the page again. The shells and connections go on
//! meanwhile. The new page asks for them here, takes back what its tabs show,
//! and closes what no tab wants.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::{Manager, State, WebviewWindow};
use ts_rs::TS;
use uuid::Uuid;

use crate::{AppState, LocalSessions, Sessions, parse_uuid, pty_input, session_cmds};

/// The time between the two sizes. A program that hears of both at once sees
/// that nothing has changed, and draws nothing.
const BETWEEN_SIZES: Duration = Duration::from_millis(120);

/// This run of the app. Sessions live no longer than it does.
static RUN: LazyLock<Uuid> = LazyLock::new(Uuid::now_v7);

/// The sessions that each window has said it shows, by the window's label.
static SHOWN: LazyLock<Mutex<HashMap<String, HashSet<Uuid>>>> = LazyLock::new(Mutex::default);

fn shown() -> MutexGuard<'static, HashMap<String, HashSet<Uuid>>> {
    SHOWN.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum OpenSessionKind {
    Terminal,
    Local,
    Sftp,
}

/// A session that is open now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct OpenSessionDto {
    id: String,
    kind: OpenSessionKind,
    /// The terminal is the client of a tmux session at its host: another one
    /// finds that session as this one leaves it.
    in_tmux: bool,
    /// The native engine draws it, and has everything it has shown.
    native: bool,
    /// No other window shows it. `false` also when nobody has said who does and
    /// there is another window.
    ours: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct OpenSessionsDto {
    /// This run of the app: what a window has noted in another run names
    /// sessions that are gone.
    run: String,
    /// The labels of the windows there are.
    windows: Vec<String>,
    sessions: Vec<OpenSessionDto>,
}

#[cfg(test)]
pub fn export_bindings(config: &ts_rs::Config) {
    OpenSessionsDto::export_all(config).unwrap();
}

/// Whether the window `me` may take the session: it showed it before, or nobody
/// is there who could.
fn is_ours(session: Uuid, me: &str, windows: &[String]) -> bool {
    let shown = shown();
    let shows = |label: &str| shown.get(label).is_some_and(|ids| ids.contains(&session));
    let others = || windows.iter().filter(|label| *label != me);
    !others().any(|label| shows(label)) && (shows(me) || others().next().is_none())
}

/// The window that calls shows these sessions now, and no others.
#[tauri::command]
pub fn note_shown_sessions(window: WebviewWindow, session_ids: Vec<String>) -> Result<(), String> {
    let ids = session_ids.iter().map(|id| parse_uuid(id, "session"));
    let ids = ids.collect::<Result<HashSet<_>, _>>()?;
    let there = window.webview_windows();
    let mut shown = shown();
    shown.retain(|label, _| there.contains_key(label));
    shown.insert(window.label().to_owned(), ids);
    Ok(())
}

/// What is open in Rust, as the window that calls has to know it when its page
/// begins.
#[tauri::command]
pub async fn open_sessions(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<OpenSessionsDto, String> {
    session_cmds::ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let windows: Vec<String> = window.webview_windows().into_keys().collect();
    let mut sessions = listed(&state.sessions, &state.local_sessions).await;
    let files = state.sftp_sessions.lock().await;
    sessions.extend(files.keys().map(|&id| (id, OpenSessionKind::Sftp, false)));
    drop(files);
    let sessions = sessions
        .into_iter()
        .map(|(id, kind, in_tmux)| OpenSessionDto {
            id: id.to_string(),
            kind,
            in_tmux,
            native: state.native_terminal.has_session(id),
            ours: is_ours(id, window.label(), &windows),
        });
    Ok(OpenSessionsDto {
        run: RUN.to_string(),
        sessions: sessions.collect(),
        windows,
    })
}

async fn listed(remote: &Sessions, local: &LocalSessions) -> Vec<(Uuid, OpenSessionKind, bool)> {
    let mut listed = Vec::new();
    for (id, handle) in &*remote.lock().await {
        let in_tmux = handle.mux_session().is_some() && handle.client().is_some();
        listed.push((*id, OpenSessionKind::Terminal, in_tmux));
    }
    let local = local.lock().await;
    listed.extend(local.keys().map(|&id| (id, OpenSessionKind::Local, false)));
    listed
}

/// Has what runs in a terminal draw its screen again, for a page that has none
/// of it: the size changes and changes back, which shells and full-screen
/// programs answer by drawing. Nothing is typed.
#[tauri::command]
pub async fn redraw_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    session_cmds::ensure_unlocked(state.repo.vault(), &state.manager).await?;
    let id = parse_uuid(&session_id, "session")?;
    redraw(&state.sessions, &state.local_sessions, id, cols, rows).await
}

async fn redraw(
    remote: &Sessions,
    local: &LocalSessions,
    id: Uuid,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let other = if rows > 2 { rows - 1 } else { rows + 1 };
    pty_input::resize(remote, local, id, cols, other).await?;
    tokio::time::sleep(BETWEEN_SIZES).await;
    pty_input::resize(remote, local, id, cols, rows).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_takes_back_what_it_showed_and_never_what_another_one_shows() {
        let [mine, theirs, unsaid] = [Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7()];
        let labels = |of: &[&str]| of.iter().map(|&l| l.to_owned()).collect::<Vec<_>>();
        let (me, other) = ("test-main", "test-workspace");
        shown().insert(me.into(), HashSet::from([mine]));
        shown().insert(other.into(), HashSet::from([theirs]));
        let both = labels(&[me, other]);
        assert!(is_ours(mine, me, &both));
        assert!(!is_ours(theirs, me, &both));
        assert!(
            !is_ours(unsaid, me, &both),
            "it may have just been opened there"
        );
        assert!(is_ours(theirs, other, &both));
        // The other window is gone, and what it had is nobody's.
        let alone = labels(&[me]);
        assert!(
            [mine, theirs, unsaid]
                .iter()
                .all(|&id| is_ours(id, me, &alone))
        );
        // A tab on its way is shown in both for a moment.
        shown().insert(other.into(), HashSet::from([theirs, mine]));
        assert!(!is_ours(mine, me, &both));
        let mut all = shown();
        all.remove(me);
        all.remove(other);
    }

    #[cfg(unix)]
    async fn until_quiet(
        output: &mut tokio::sync::mpsc::Receiver<bytes::Bytes>,
        quiet: u64,
    ) -> String {
        let mut text = String::new();
        let quiet = Duration::from_millis(quiet);
        while let Ok(Some(bytes)) = tokio::time::timeout(quiet, output.recv()).await {
            text.push_str(&String::from_utf8_lossy(&bytes));
        }
        text
    }

    /// The local shells there are, as the app starts them, each in a home of its
    /// own: after the page is gone, a change of size and back has them draw
    /// their prompt again, and the same shell still has what it was given.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_shell_and_a_full_screen_program_draw_again_when_the_size_changes_and_back() {
        use platform::{LocalPty, PtySize, ShellSpec};
        use std::sync::Arc;

        let home = std::env::temp_dir().join(format!("tethra-redraw-{}", Uuid::now_v7()));
        std::fs::create_dir(&home).expect("a home");
        let full_screen =
            "printf ready; trap 'printf DRAWN-AGAIN' WINCH; while :; do sleep 0.02; done";
        let runs: [(&str, &[&str], &str, &str); 3] = [
            ("/bin/zsh", &["-f", "-i"], "READY-%% ", "READY-% "),
            (
                "/bin/bash",
                &["--norc", "--noprofile", "-i"],
                "READY-$ ",
                "READY-$ ",
            ),
            ("/bin/sh", &["-c", full_screen], "", "DRAWN-AGAIN"),
        ];
        for (program, args, prompt, again) in runs {
            if !std::path::Path::new(program).exists() {
                continue;
            }
            let spec = ShellSpec {
                program: program.into(),
                args: args.iter().map(|&arg| arg.to_owned()).collect(),
                env: [
                    ("HOME", home.to_string_lossy().as_ref()),
                    ("PS1", prompt),
                    ("TERM", "xterm-256color"),
                ]
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .into(),
                cwd: Some(home.clone()),
            };
            let pty = platform_desktop::DesktopLocalPty;
            let (handle, mut output) = pty.spawn(spec, PtySize::new(80, 24)).expect(program);
            let id = Uuid::now_v7();
            let remote = Sessions::default();
            let local: LocalSessions = Arc::default();
            local.lock().await.insert(id, handle);
            assert_eq!(
                listed(&remote, &local).await,
                [(id, OpenSessionKind::Local, false)]
            );

            let first = until_quiet(&mut output, 1_200).await;
            assert!(!first.is_empty(), "{program} said nothing");
            // Both sizes at once are no change.
            redraw(&remote, &local, id, 80, 24).await.expect(program);
            let drawn = until_quiet(&mut output, 700).await;
            assert!(
                drawn.contains(again),
                "{program} drew {drawn:?} after {first:?}"
            );
            let handle = local.lock().await.remove(&id).expect("it is open");
            tokio::task::spawn_blocking(move || handle.close())
                .await
                .expect("it ends")
                .expect(program);
        }
        let _ = std::fs::remove_dir_all(&home);
    }
}
