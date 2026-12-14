//! Asking a shell to complete the line at its prompt, to put one of the
//! candidates on it, to change a part of it, and for its history.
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
    /// The shell says that its line editor can be asked to complete.
    offers: bool,
    /// And that it says and changes a line of several lines.
    edits: bool,
    /// And that it has a history to tell of.
    remembers: bool,
    /// It takes a paste in brackets, and no line end in one enters the line.
    takes_paste: bool,
    /// The prompt is complete, and no command has begun.
    prompts: bool,
    /// A key was typed that may have entered the line.
    entered: bool,
    /// A line end was typed as a part of the line: in a paste, or behind the
    /// key that takes the next one as it is. Whether the shell has taken it for
    /// that shows when it says that its line has one.
    broken: bool,
    /// What was typed last is that key.
    quotes: bool,
    /// What is typed is a paste.
    pasting: bool,
    /// What was typed last.
    last: [u8; 6],
}

const PASTE_BEGINS: [u8; 6] = *b"\x1b[200~";
const PASTE_ENDS: [u8; 6] = *b"\x1b[201~";
/// Control-V.
const QUOTES: u8 = 0x16;

impl Reading {
    fn typed(&mut self, byte: u8) {
        // Enter, the line feed that does the same, and Ctrl-O, which enters
        // the line and fetches the next one of the history.
        if matches!(byte, b'\r' | b'\n' | 0x0f) {
            if self.pasting && self.takes_paste || self.quotes && byte == b'\n' {
                self.broken = true;
            } else {
                self.entered = true;
            }
        }
        self.quotes = byte == QUOTES && !self.quotes && !self.pasting;
        self.last.rotate_left(1);
        self.last[5] = byte;
        match self.last {
            PASTE_BEGINS => self.pasting = true,
            PASTE_ENDS => self.pasting = false,
            _ => {}
        }
    }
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
            TerminalEvent::Block {
                phase, integration, ..
            } => match phase {
                TerminalBlockPhase::PromptStart => {
                    // What is on its way to the shell is so still.
                    *state = Reading {
                        takes_paste: integration
                            .as_ref()
                            .is_some_and(|said| said.bracketed_paste == Some(true)),
                        quotes: state.quotes,
                        pasting: state.pasting,
                        last: state.last,
                        ..Reading::default()
                    };
                }
                // Comes again when the prompt is drawn anew, also while a line
                // is being entered.
                TerminalBlockPhase::CommandStart => state.prompts = true,
                TerminalBlockPhase::OutputStart | TerminalBlockPhase::CommandEnd => {
                    state.prompts = false;
                }
            },
            TerminalEvent::LineReport { body } if body.starts_with("I;") => {
                state.offers = body.split(';').any(|field| field == "c=1");
                state.edits = body.split(';').any(|field| field == "l=1");
                state.remembers = body.split(';').any(|field| field == "h=1");
            }
            TerminalEvent::LineReport { body } if body.starts_with("L;") => {
                // It is the line editor that says it. After a lost connection
                // that is the first thing there is to know about the prompt.
                state.edits = true;
                state.prompts = true;
                state.broken &= !body.contains(r"\x0a");
            }
            _ => {}
        }
    }

    /// `data` is about to be typed into the terminal.
    fn typed(&self, data: &[u8]) {
        let mut state = self.state();
        for byte in data {
            state.typed(*byte);
        }
    }

    /// What to type to have the shell do `op`. `None`: it cannot be asked now.
    fn ask(&self, op: LineOp<'_>) -> Option<Vec<u8>> {
        let state = *self.state();
        let can = match op {
            LineOp::Complete | LineOp::Choose(_) => state.offers,
            LineOp::Edit { .. } => state.edits,
            LineOp::Suggest | LineOp::History { .. } => state.remembers && op.can_be_typed(),
        };
        let reads = state.prompts && !state.entered && !state.broken;
        (can && reads).then(|| self.secret.line_op(op).to_vec())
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
pub(crate) fn ask(session: Uuid, op: LineOp<'_>) -> Option<Vec<u8>> {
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
    type_op(
        &state,
        session,
        choice.map_or(LineOp::Complete, LineOp::Choose),
    )
    .await
}

/// Has the shell of a session delete a part of the line at its prompt and put
/// the cursor there: from `start` up to `end`, in characters, if the line has
/// `length` of them. The shell says in a line report what its line is then, and
/// the reports carry `number` from there on.
///
/// False: as for [`complete_line`].
#[tauri::command]
pub(crate) async fn edit_line(
    state: State<'_, AppState>,
    session_id: String,
    start: u32,
    end: u32,
    length: u32,
    number: u32,
) -> Result<bool, String> {
    let session = parse_uuid(&session_id, "session")?;
    let edit = LineOp::Edit {
        start,
        end,
        length,
        number,
    };
    type_op(&state, session, edit).await
}

/// Asks the shell of a session for its history: for the newest commands that
/// have `text` in them, in an answer with this `number`, or, without one, for
/// the newest that goes on from its line, also where that takes a while.
///
/// False: as for [`complete_line`], or `text` is none that can be asked for.
#[tauri::command]
pub(crate) async fn ask_history(
    state: State<'_, AppState>,
    session_id: String,
    number: u32,
    text: Option<String>,
) -> Result<bool, String> {
    let session = parse_uuid(&session_id, "session")?;
    let op = text
        .as_deref()
        .map_or(LineOp::Suggest, |text| LineOp::History { number, text });
    type_op(&state, session, op).await
}

async fn type_op(state: &AppState, session: Uuid, op: LineOp<'_>) -> Result<bool, String> {
    if state.manager.is_locked() || state.native_terminal.has_session(session) {
        return Ok(false);
    }
    let Some(asked) = ask(session, op) else {
        return Ok(false);
    };
    pty_input::write(&state.sessions, &state.local_sessions, session, asked).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal_event::TerminalIntegration;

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
            "A+" => line.heard(&TerminalEvent::Block {
                phase: TerminalBlockPhase::PromptStart,
                exit_code: None,
                command: None,
                integration: Some(TerminalIntegration {
                    version: 2,
                    shell: "zsh".into(),
                    bracketed_paste: Some(true),
                }),
            }),
            "edits" => line.heard(&report("I;v=1;s=zsh;sv=5.9;c=0;esc=0;two=0;l=1")),
            "remembers" => line.heard(&report("I;v=1;s=zsh;sv=5.9;c=0;esc=0;two=0;l=1;h=1")),
            "one" => line.heard(&report("L;2;0;ls;")),
            "two" => line.heard(&report(r"L;2;0;ls\x0acd;")),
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

    /// A line end that is a part of the line enters nothing, and the shell is
    /// asked again once it has said that it took one for that.
    #[test]
    fn a_line_of_several_lines_can_be_edited() {
        const EDIT: LineOp<'_> = LineOp::Edit {
            start: 0,
            end: 1,
            length: 5,
            number: 1,
        };
        for (events, asked) in [
            ("A edits B", true),
            ("A can B", false),
            // The connection is another one, and the prompt is still there.
            ("two", true),
            ("ls\n two", false),
            ("A edits B ls\u{16}\n", false),
            ("A edits B ls\u{16}\n two", true),
            ("A edits B ls\u{16}\n one", false),
            ("A edits B ls\u{16} \n two", true),
            ("A edits B ls\u{16}\u{16}\n two", false),
            ("A edits B ls\u{16}\n two \r", false),
            ("A edits B ls\u{16}\r two", false),
            ("A+ edits B \u{1b}[200~ls\ncd\u{1b}[201~", false),
            ("A+ edits B \u{1b}[200~ls\ncd\u{1b}[201~ two", true),
            ("A+ edits B \u{1b}[20 0~ls\ncd\u{1b}[201 ~ two", true),
            ("A+ edits B \u{1b}[200~ls\ncd\u{1b}[201~\n two", false),
            // Here the shell does not take the marks for any.
            ("A edits B \u{1b}[200~ls\ncd\u{1b}[201~ two", false),
            // A paste that goes on when the prompt is drawn anew.
            ("A+ edits B \u{1b}[200~ls A+ edits B \n two", true),
        ] {
            let secret = SessionSecret::from_hex(&format!("{KEY}{TOKEN}")).expect("a secret");
            let line = ShellLine::new(secret);
            for what in events.split(' ') {
                happens(&line, what);
            }
            assert_eq!(line.ask(EDIT).is_some(), asked, "{events:?}");
        }
    }

    /// A shell is asked for its history where it has said that it has one, and
    /// not while something else may read what is typed.
    #[test]
    fn a_history_is_asked_for_at_the_prompt() {
        let asks = |text| LineOp::History { number: 1, text };
        for (events, asked) in [
            ("A remembers B", true),
            ("A edits B", false),
            ("A remembers", false),
            ("A remembers B ls\r", false),
            ("A remembers B ls\r B C D A edits B", false),
        ] {
            let secret = SessionSecret::from_hex(&format!("{KEY}{TOKEN}")).expect("a secret");
            let line = ShellLine::new(secret);
            for what in events.split(' ') {
                happens(&line, what);
            }
            assert_eq!(line.ask(asks("git")).is_some(), asked, "{events:?}");
            assert_eq!(line.ask(LineOp::Suggest).is_some(), asked, "{events:?}");
            assert!(line.ask(asks("two\nlines")).is_none(), "{events:?}");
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
