//! Asking a shell to complete the line at its prompt, and to put one of the
//! candidates on it.
//!
//! The question is typed into the terminal like a key (`hooks/tethra.zsh` in
//! the core takes it), and it holds a token that only this shell and the app
//! know. Any other program that reads the terminal would take it for typed
//! text and get to see the token. So it is typed only while the shell's line
//! editor is known to read: from the mark that ends a prompt on, until a key
//! may have entered the line. The UI learns whether that was so, and nothing
//! more: the token stays here.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use ssh_client_core::terminal::{LineOp, SessionSecret};
use tauri::State;
use uuid::Uuid;

use crate::terminal_event::{TerminalBlockPhase, TerminalEvent};
use crate::{AppState, parse_uuid, pty_input};

/// The shells that have a secret, by their session.
static LINES: Mutex<BTreeMap<Uuid, Arc<ShellLine>>> = Mutex::new(BTreeMap::new());

fn lines() -> MutexGuard<'static, BTreeMap<Uuid, Arc<ShellLine>>> {
    LINES.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The command line of one shell.
pub(crate) struct ShellLine {
    secret: SessionSecret,
    state: Mutex<Reading>,
}

/// What is known about this prompt.
#[derive(Clone, Copy, Default)]
struct Reading {
    /// The shell says that its line editor can be asked.
    offers: bool,
    /// The prompt is complete, and no command has begun.
    prompts: bool,
    /// A key was typed that may have entered the line.
    entered: bool,
}

impl ShellLine {
    pub(crate) fn new(secret: SessionSecret) -> Self {
        Self {
            secret,
            state: Mutex::default(),
        }
    }

    fn state(&self) -> MutexGuard<'_, Reading> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// An event read from the shell's output, in its order.
    fn heard(&self, event: &TerminalEvent) {
        let mut state = self.state();
        match event {
            TerminalEvent::Block { phase, .. } => match phase {
                TerminalBlockPhase::PromptStart => *state = Reading::default(),
                // Comes again when the prompt is drawn anew, also while a line
                // is being entered.
                TerminalBlockPhase::CommandStart => state.prompts = true,
                TerminalBlockPhase::OutputStart | TerminalBlockPhase::CommandEnd => {
                    state.prompts = false;
                }
            },
            TerminalEvent::LineReport { body } if body.starts_with("I;") => {
                state.offers = body.split(';').any(|field| field == "c=1");
            }
            _ => {}
        }
    }

    /// `data` is about to be typed into the terminal.
    fn typed(&self, data: &[u8]) {
        // Enter, the line feed that does the same, and Ctrl-O, which enters
        // the line and fetches the next one of the history.
        if data.iter().any(|byte| matches!(byte, b'\r' | b'\n' | 0x0f)) {
            self.state().entered = true;
        }
    }

    /// What to type to have the shell do `op`. `None`: it cannot be asked now.
    fn ask(&self, op: LineOp) -> Option<Vec<u8>> {
        let Reading {
            offers,
            prompts,
            entered,
        } = *self.state();
        (offers && prompts && !entered).then(|| self.secret.line_op(op).to_vec())
    }
}

/// Keeps the line of a session known for as long as its output is read, or
/// until another takes its place.
pub(crate) struct Registration {
    session: Uuid,
    line: Arc<ShellLine>,
}

impl Registration {
    pub(crate) fn new(session: Uuid, secret: SessionSecret) -> Self {
        let line = Arc::new(ShellLine::new(secret));
        lines().insert(session, Arc::clone(&line));
        Self { session, line }
    }

    pub(crate) fn heard(&self, event: &TerminalEvent) {
        self.line.heard(event);
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut lines = lines();
        let known = lines.get(&self.session);
        if known.is_some_and(|line| Arc::ptr_eq(line, &self.line)) {
            lines.remove(&self.session);
        }
    }
}

/// `data` is about to be typed into `session`.
pub(crate) fn typed(session: Uuid, data: &[u8]) {
    let line = lines().get(&session).cloned();
    if let Some(line) = line {
        line.typed(data);
    }
}

/// What to type into `session` to have its shell do `op`. `None`: the shell
/// cannot be asked, or not now.
pub(crate) fn ask(session: Uuid, op: LineOp) -> Option<Vec<u8>> {
    let line = lines().get(&session).cloned();
    line.and_then(|line| line.ask(op))
}

/// Asks the shell of a session to complete the line at its prompt as Tab does,
/// or, with `choice`, to put that candidate of its last answer on the line (1
/// is the first). The answer comes as a line report.
///
/// False: the shell cannot be asked, or not at this moment. Then nothing was
/// typed, and Tab is the key to send.
#[tauri::command]
pub(crate) async fn complete_line(
    state: State<'_, AppState>,
    session_id: String,
    choice: Option<u32>,
) -> Result<bool, String> {
    let session = parse_uuid(&session_id, "session")?;
    if state.manager.is_locked() || state.native_terminal.has_session(session) {
        return Ok(false);
    }
    let op = choice.map_or(LineOp::Complete, LineOp::Choose);
    let Some(asked) = ask(session, op) else {
        return Ok(false);
    };
    pty_input::write(&state.sessions, &state.local_sessions, session, asked).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "0123456789abcdef0123456789abcdef";
    const TOKEN: &str = "fedcba9876543210fedcba9876543210";

    /// What can happen at a prompt, in the words of the table below.
    fn happens(line: &ShellLine, what: &str) {
        let block = |phase| TerminalEvent::Block {
            phase,
            exit_code: None,
            command: None,
            integration: None,
        };
        let report = |body: &str| TerminalEvent::LineReport { body: body.into() };
        match what {
            "A" => line.heard(&block(TerminalBlockPhase::PromptStart)),
            "B" => line.heard(&block(TerminalBlockPhase::CommandStart)),
            "C" => line.heard(&block(TerminalBlockPhase::OutputStart)),
            "D" => line.heard(&block(TerminalBlockPhase::CommandEnd)),
            "can" => line.heard(&report("I;v=1;s=zsh;sv=5.9;c=1")),
            "cannot" => line.heard(&report("I;v=1;s=zsh;sv=5.8;c=0")),
            "answer" => line.heard(&report("C;0;0;3;3;c=1")),
            typed => line.typed(typed.as_bytes()),
        }
    }

    #[test]
    fn a_shell_is_asked_only_while_its_line_editor_reads() {
        for (events, asked) in [
            ("", false),
            ("A can", false),
            ("A can B", true),
            ("A B", false),
            ("A cannot B", false),
            ("A can B ls", true),
            ("A can B ls answer", true),
            ("A B answer", false),
            // Entered: what reads next need not be the shell.
            ("A can B ls\r", false),
            ("A can B ls\n", false),
            ("A can B ls\u{f}", false),
            // The prompt is drawn anew while the line is entered.
            ("A can B ls\r B", false),
            ("A can B ls\r B C", false),
            ("A can B C", false),
            ("A can B C D", false),
            // What the last prompt offered says nothing about the next.
            ("A can B C D A B", false),
            ("A can B C D A can B", true),
            // An empty line, or one given up: a prompt and no command.
            ("A can B \r A can B", true),
        ] {
            let secret = SessionSecret::from_hex(&format!("{KEY}{TOKEN}")).expect("a secret");
            let line = ShellLine::new(secret);
            for what in events.split(' ') {
                happens(&line, what);
            }
            assert_eq!(line.ask(LineOp::Complete).is_some(), asked, "{events:?}");
            assert_eq!(line.ask(LineOp::Choose(1)).is_some(), asked, "{events:?}");
        }
    }

    #[test]
    fn a_session_is_forgotten_with_its_output_and_not_with_that_of_the_one_before() {
        let secret = || SessionSecret::generate().expect("random bytes");
        let session = Uuid::now_v7();
        let known = || lines().contains_key(&session);
        let before = Registration::new(session, secret());
        let after = Registration::new(session, secret());
        drop(before);
        assert!(known());
        drop(after);
        assert!(!known());
        typed(session, b"\r");
    }
}
