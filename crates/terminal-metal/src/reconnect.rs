//! What a session sends right after it has got its connection back, held until
//! it is clear what becomes of the screen that the terminal still shows.
//!
//! That is first of all tmux's drawing of the whole screen. It is drawn in a
//! spare terminal that nobody sees and that answers nothing, and
//! [`TerminalEngine`](crate::vt::TerminalEngine) compares the two (see
//! [`plan_resync`](crate::resync::plan_resync)). Then what was held goes on to
//! the real terminal, all of it and in its order, so whatever it asks for is
//! done once.
//!
//! When the drawing is whole is told by the rows: tmux clears the screen and
//! then goes through every one of them. A connection that stops for a moment in
//! the middle of that does not end it.

use std::time::{Duration, Instant};

use alacritty_terminal::Term;
use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config as TermConfig, Osc52, TermDamage};
use alacritty_terminal::vte::ansi::Processor;
use ssh_client_core::terminal::ShellMark;

use crate::prefilter::Prefilter;
use crate::resync::{PaneActivity, Screen};
use crate::vt::GridSize;

/// A whole screen that nothing follows for this long has its cursor in place.
const SETTLED: Duration = Duration::from_millis(30);
/// Output that does not look like a drawing is over after this long.
const QUIET: Duration = Duration::from_millis(150);
/// How long a program that never stops printing is waited for.
const BUSY_LIMIT: Duration = Duration::from_secs(1);
/// How long a drawing that has begun may take to be whole.
const DRAWING_LIMIT: Duration = Duration::from_secs(3);
/// The app is not waited for any longer than this for what it knows of the pane.
const ANSWER_LIMIT: Duration = Duration::from_millis(1500);
/// Nothing is held for longer than this, whatever comes and whatever size the
/// terminal gets meanwhile. tmux asks a new client what it is and takes the
/// answers for five seconds. Those that come later it types into the pane.
const LONGEST: Duration = Duration::from_secs(4);
/// The most that is held. A drawing is some ten thousand bytes long.
const MOST_HELD: usize = 1024 * 1024;

/// How many rows of output behind the drawing the spare terminal can tell from
/// the drawing.
const SPARE_HISTORY: usize = 1_000;

/// What the app has found out about the pane of a session that has its
/// connection back. The default: nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PaneFacts {
    /// The connection is over again.
    pub lost: bool,
    /// The host has no tmux, so this is another shell.
    pub no_tmux: bool,
    pub activity: PaneActivity,
    /// How long the tmux session has been there, by the host's own clock.
    pub session_age: Option<Duration>,
}

impl PaneFacts {
    /// The host has the session, and tmux draws it.
    fn in_tmux(&self) -> bool {
        !self.no_tmux && (self.session_age.is_some() || self.activity != PaneActivity::Unknown)
    }
}

/// Something that came from the session.
pub(crate) enum Held {
    Output(Vec<u8>),
    Mark(ShellMark),
    /// The terminal got another size: what comes before is drawn for the old one.
    Resized,
}

/// What a mark takes of the room there is.
fn room_for(mark: &ShellMark) -> usize {
    let text = match mark {
        ShellMark::OutputStart { command } => command.as_ref().map_or(0, |it| it.text.len()),
        ShellMark::Cwd { host, path, .. } => host.len() + path.len(),
        ShellMark::Branch { name, .. } => name.as_ref().map_or(0, String::len),
        ShellMark::LineReport { body } => body.len(),
        _ => 0,
    };
    std::mem::size_of::<Held>() + text
}

/// What is to be done next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    Wait,
    /// The app is to say what it knows of the pane.
    Ask,
    /// The two screens can be compared.
    Compare,
    /// This is no drawing, only the last words of a connection that is over:
    /// they are shown below what is there.
    HandOn,
    /// The connection was lost again in the middle of the drawing. The next one
    /// draws it anew.
    Forget,
}

pub(crate) struct Reconnecting {
    /// When the connection was made anew, as the user reads a clock.
    pub(crate) time: String,
    /// The terminal has another size than the one the host was told.
    pub(crate) misfit: bool,
    pub(crate) facts: PaneFacts,
    held: Vec<Held>,
    bytes: usize,
    spare: Spare,
    /// When the first of it came.
    began: Option<Instant>,
    /// The same for what came since the terminal got its size, and the last.
    first: Option<Instant>,
    last: Option<Instant>,
    whole_since: Option<Instant>,
    asked: Option<Instant>,
    answered: bool,
    /// The app was asked once more, because the drawing has stopped halfway.
    asked_again: bool,
}

impl Reconnecting {
    /// `size`: the one the host was told.
    pub(crate) fn new(size: GridSize, misfit: bool, time: String) -> Self {
        Self {
            time,
            misfit,
            facts: PaneFacts::default(),
            held: Vec::new(),
            bytes: 0,
            spare: Spare::new(size),
            began: None,
            first: None,
            last: None,
            whole_since: None,
            asked: None,
            answered: false,
            asked_again: false,
        }
    }

    pub(crate) fn output(&mut self, bytes: &[u8], now: Instant) {
        self.comes(bytes.len(), now);
        self.spare.feed(bytes);
        if self.spare.whole {
            self.whole_since.get_or_insert(now);
        }
        match self.held.last_mut() {
            Some(Held::Output(before)) => before.extend_from_slice(bytes),
            _ => self.held.push(Held::Output(bytes.to_vec())),
        }
    }

    fn comes(&mut self, bytes: usize, now: Instant) {
        self.began.get_or_insert(now);
        self.first.get_or_insert(now);
        self.last = Some(now);
        self.bytes += bytes;
    }

    pub(crate) fn mark(&mut self, mark: ShellMark, now: Instant) {
        self.comes(room_for(&mark), now);
        self.held.push(Held::Mark(mark));
    }

    pub(crate) fn answer(&mut self, facts: PaneFacts) {
        self.facts = facts;
        self.answered = true;
    }

    /// The terminal and its host have another size from here on, and tmux draws
    /// the screen anew for it. It does not clear it before that.
    pub(crate) fn resized(&mut self, size: GridSize, now: Instant) {
        if size == self.spare.size {
            // The host was told this one, so that is what it draws for.
            self.misfit = false;
            return;
        }
        // A sequence that has begun goes on behind this.
        let mut begun = Vec::new();
        if self.spare.prefilter.is_inside_a_sequence()
            && let Some(Held::Output(output)) = self.held.last_mut()
            && let Some(at) = output.iter().rposition(|&byte| byte == 0x1b)
        {
            begun = output.split_off(at);
        }
        let drawing = self.spare.cleared;
        self.spare = Spare::new(size);
        self.spare.cleared = drawing;
        self.misfit = false;
        self.whole_since = None;
        if !self.held.is_empty() {
            self.held.push(Held::Resized);
        }
        // It takes a while to reach the host and come back.
        self.first = self.first.map(|_| now);
        self.last = self.last.map(|_| now);
        if !begun.is_empty() {
            self.spare.feed(&begun);
            self.held.push(Held::Output(begun));
        }
    }

    /// When what has come is all there is to wait for, unless more comes.
    fn ready(&self) -> Option<Instant> {
        let (first, last) = (self.first?, self.last?);
        Some(if let Some(whole) = self.whole_since {
            (last + SETTLED).min(whole + BUSY_LIMIT)
        } else if self.facts.no_tmux || !(self.spare.cleared || self.facts.in_tmux()) {
            (last + QUIET).min(first + BUSY_LIMIT)
        } else {
            first + DRAWING_LIMIT
        })
    }

    /// When the app is to be asked, if it has not been.
    fn asks_at(&self) -> Option<Instant> {
        let (first, last) = (self.first?, self.last?);
        let quiet = (last + QUIET).min(first + BUSY_LIMIT);
        Some(self.whole_since.unwrap_or(quiet))
    }

    /// When [`Self::next`] has something new to say, unless something comes
    /// before that.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        let ready = match self.asked {
            None => self.asks_at()?,
            Some(_) if self.answered => self.ready()?,
            Some(asked) => self.ready()?.max(asked + ANSWER_LIMIT),
        };
        Some(ready.min(self.began? + LONGEST))
    }

    pub(crate) fn next(&mut self, now: Instant) -> Step {
        let late = self.began.is_some_and(|began| now >= began + LONGEST);
        let full = late || self.bytes > MOST_HELD;
        if self.deadline().is_none_or(|deadline| now < deadline) && !full {
            return Step::Wait;
        }
        if self.asked.is_none() && !full {
            self.asked = Some(now);
            return Step::Ask;
        }
        let halfway = self.spare.cleared && self.whole_since.is_none();
        if halfway && !self.asked_again && !full && !self.facts.no_tmux {
            self.asked_again = true;
            self.asked = Some(now);
            self.answered = false;
            return Step::Ask;
        }
        match self.facts.lost {
            true if halfway => Step::Forget,
            true if !self.spare.cleared => Step::HandOn,
            _ => Step::Compare,
        }
    }

    /// Whether the screens can be compared, also if more was to come.
    pub(crate) fn can_be_shown(&self) -> bool {
        self.whole_since.is_some() && self.answered && !self.facts.lost
    }

    /// The screen that was drawn. Where output follows at once and scrolls it,
    /// the first screen still counts: the rest moves the real terminal as it
    /// does this one.
    pub(crate) fn screen(&mut self) -> Screen {
        self.spare.screen()
    }

    pub(crate) fn rows(&self) -> usize {
        self.spare.term.screen_lines()
    }

    /// Whether a shell that nobody draws the screen for empties it itself, as
    /// `clear` in its start-up files does.
    pub(crate) fn wipes(&self) -> bool {
        self.held.iter().any(|held| {
            let Held::Output(output) = held else {
                return false;
            };
            let has = |wanted: &[u8]| output.windows(wanted.len()).any(|bytes| bytes == wanted);
            has(b"\x1b[2J") || has(b"\x1b[H\x1b[J") || has(b"\x1bc")
        })
    }

    /// What was held, in its order. First what was drawn for a size that the
    /// terminal has no longer.
    pub(crate) fn into_held(mut self) -> (Vec<Held>, Vec<Held>) {
        let resized = |held: &Held| matches!(held, Held::Resized);
        let mut behind = self.held.iter().rposition(resized).map_or(0, |at| at + 1);
        if !self.spare.drawn.contains(&true) {
            // Nothing was drawn for the new one, so there is nothing else to show.
            behind = 0;
        }
        let rest = self.held.split_off(behind);
        (self.held, rest)
    }
}

/// A terminal that nobody sees. Nothing that a program asks of it is heard.
struct Spare {
    size: GridSize,
    term: Term<VoidListener>,
    processor: Processor,
    prefilter: Prefilter,
    /// The screen was cleared, as tmux does before it draws it.
    cleared: bool,
    /// The rows that were drawn since, or that the cursor was in.
    drawn: Vec<bool>,
    /// All of them were.
    whole: bool,
    /// Where the cursor stood before output began to scroll the screen.
    cursor: Option<(usize, usize)>,
}

impl Spare {
    fn new(size: GridSize) -> Self {
        let config = TermConfig {
            scrolling_history: SPARE_HISTORY,
            osc52: Osc52::Disabled,
            ..TermConfig::default()
        };
        let mut term = Term::new(config, &size, VoidListener);
        term.reset_damage();
        Self {
            size,
            term,
            processor: Processor::new(),
            prefilter: Prefilter::clearing_in_place(usize::MAX),
            cleared: false,
            drawn: vec![false; size.rows],
            whole: false,
            cursor: None,
        }
    }

    fn feed(&mut self, bytes: &[u8]) {
        let filtered = self.prefilter.rewrite(bytes);
        // Cut behind every line feed and every erase, so that the end of either
        // is seen.
        for piece in filtered.bytes.split_inclusive(|byte| b"\nJ".contains(byte)) {
            if self.cursor.is_some() {
                return;
            }
            let cursor = self.term.grid().cursor.point;
            self.processor.advance(&mut self.term, piece);
            if self.term.history_size() > 0 {
                self.cursor = Some((cursor.line.0.max(0) as usize, cursor.column.0));
                return;
            }
            self.look_at_the_rows(piece.last() == Some(&b'J'));
        }
    }

    fn look_at_the_rows(&mut self, erased: bool) {
        match self.term.damage() {
            TermDamage::Full if erased => {
                self.cleared = true;
                self.drawn.fill(false);
            }
            TermDamage::Full => {}
            TermDamage::Partial(lines) => {
                for line in lines {
                    if let Some(drawn) = self.drawn.get_mut(line.line) {
                        *drawn = true;
                    }
                }
            }
        }
        self.term.reset_damage();
        self.whole |= self.cleared && self.drawn.iter().all(|drawn| *drawn);
    }

    fn screen(&mut self) -> Screen {
        // Of a frame that has not ended, what there is of it counts.
        self.processor.stop_sync(&mut self.term);
        let top = -(self.term.history_size() as i32);
        let mut screen = screen_of(&self.term, top);
        if let Some((row, column)) = self.cursor {
            screen.cursor_row = row;
            screen.cursor_col = characters_before(&self.term, top + row as i32, column);
        }
        screen
    }
}

/// The text of a row, with the spaces at its end.
pub(crate) fn text_of<T>(term: &Term<T>, line: i32) -> String {
    let columns = term.columns();
    let mut text = String::with_capacity(columns);
    for cell in cells_before(term, line, columns) {
        text.push(cell.c);
        text.extend(cell.zerowidth().unwrap_or_default());
    }
    text
}

/// The cells of a row up to a column, but for the second halves of wide ones.
fn cells_before<T>(term: &Term<T>, line: i32, column: usize) -> impl Iterator<Item = &Cell> {
    let row = &term.grid()[Line(line)];
    (0..column.min(term.columns()))
        .map(move |column| &row[Column(column)])
        .filter(|cell| !cell.flags.contains(Flags::WIDE_CHAR_SPACER))
}

fn characters_before<T>(term: &Term<T>, line: i32, column: usize) -> usize {
    cells_before(term, line, column)
        .map(|cell| 1 + cell.zerowidth().map_or(0, <[char]>::len))
        .sum()
}

/// As many rows from `top` on as the terminal has on its screen, and the cursor
/// as it stands in them.
pub(crate) fn screen_of<T>(term: &Term<T>, top: i32) -> Screen {
    let rows = term.screen_lines() as i32;
    let cursor = term.grid().cursor.point;
    let cursor_row = (cursor.line.0 - top).clamp(0, rows - 1);
    Screen {
        rows: (top..top + rows)
            .map(|line| text_of(term, line).trim_end().to_owned())
            .collect(),
        cursor_row: cursor_row as usize,
        cursor_col: characters_before(term, top + cursor_row, cursor.column.0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// tmux takes the terminal's answers for five seconds, and what is asked is
    /// answered when the output is let go of.
    #[test]
    fn nothing_is_held_for_so_long_that_the_answers_come_too_late() {
        let start = Instant::now();
        fn drawing(rows: usize) -> Vec<u8> {
            let rows = "row\x1b[K\r\n".repeat(rows - 1);
            format!("\x1b[H\x1b[2J\x1b[c{rows}last\x1b[K").into_bytes()
        }
        // What comes every few milliseconds: a drawing that is never whole, or
        // another size, as of a window that is dragged, and its drawing.
        let dragged = |held: &mut Reconnecting, step: usize, now: Instant| {
            let rows = 10 + step % 2;
            held.resized(GridSize::new(40, rows), now);
            held.output(&drawing(rows), now);
        };
        let halfway = |held: &mut Reconnecting, step: usize, now: Instant| {
            held.output(if step == 0 { b"\x1b[H\x1b[2J" } else { b"\rx" }, now);
        };
        type Comes = fn(&mut Reconnecting, usize, Instant);
        let every: [Comes; 2] = [dragged, halfway];
        for comes in every {
            for answers in [true, false] {
                let mut held = Reconnecting::new(GridSize::new(40, 10), false, String::new());
                let mut now = start;
                let mut step = 0;
                loop {
                    comes(&mut held, step, now);
                    match held.next(now) {
                        Step::Wait => {}
                        Step::Ask if answers => held.answer(PaneFacts {
                            activity: PaneActivity::Running,
                            ..PaneFacts::default()
                        }),
                        Step::Ask => {}
                        Step::Compare => break,
                        other => panic!("{other:?}"),
                    }
                    step += 1;
                    now += Duration::from_millis(10);
                    assert!(now < start + Duration::from_millis(4_500), "{step}");
                }
            }
        }
    }
}
