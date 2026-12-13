//! The lines that a tmux session has kept above its screen, for a terminal that
//! attaches to it and has nothing yet.
//!
//! tmux draws the screen for a new client and nothing else. What was printed
//! before is asked for beside the terminal and put into its output in front of
//! that drawing, so that it comes to whatever draws the terminal in the one way
//! that output has.
//!
//! A program may print without a pause, and then some lines leave the screen
//! between the drawing and the answer. They would come twice, or not at all. So
//! tmux is told in one go to give the lines and to draw the screen again: the
//! second drawing is of the same moment as the lines, and the place for them is
//! before it. It is known by the rows in it, which come with the answer.
//!
//! What programs have printed at that time is text with colours here and nothing
//! else. tmux keeps control characters of the eight-bit kind as they came and
//! gives them back, and a terminal would take them for a mark of the shell, a
//! write to the clipboard or a mode.

use std::fmt::Write as _;
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::mux_client::{PARENT_OF, find};
use super::session::{PATH_PRELUDE, PtyExec};
use crate::model::PtySize;

/// No more rows than this are asked for, whatever the terminal could hold.
pub const HISTORY_MAX: u32 = 5000;

/// How long the host gets for it. Some megabytes may come over a slow line, and
/// nothing is shown until then.
const PATIENCE: Duration = Duration::from_secs(5);
/// How long the drawing may come after the answer.
const DRAWING: Duration = Duration::from_millis(400);
/// How much output is kept while the host is asked.
const HELD_MAX: usize = 16 << 20;
/// The pieces in which it goes on.
const PIECE: usize = 32 << 10;

const ANSWER: &str = "tethra-kept|";
const SCREEN_END: &str = "tethra-kept|screen";
const ANSWER_END: &str = "tethra-kept|end";

/// What the session has kept, on its way.
pub struct KeptHistory(JoinHandle<Option<Kept>>);

/// The host's answer.
#[derive(Debug, PartialEq, Eq)]
struct Kept {
    /// How many rows of the terminal the lines take.
    rows: usize,
    lines: Vec<u8>,
    /// The screen below them, as it was at the same moment.
    screen: Vec<String>,
}

impl KeptHistory {
    /// Ask for the newest `rows` of the session `name`, beside its terminal.
    pub fn ask(side: PtyExec, name: &str, rows: u32) -> Self {
        let rows = rows.clamp(1, HISTORY_MAX);
        let command = crate::terminal::stage0_encode(&script(name, rows));
        Self(tokio::spawn(async move {
            let answer = side.exec(&command, PATIENCE).await.ok()?;
            parse(&answer.stdout, rows as usize)
        }))
    }

    /// The terminal's output with the history in its place. Without an answer in
    /// time it is the output as it came.
    pub async fn put_into(
        mut self,
        size: PtySize,
        mut output: mpsc::Receiver<Bytes>,
    ) -> mpsc::Receiver<Bytes> {
        let mut held = BytesMut::new();
        let mut open = true;
        let late = tokio::time::sleep(PATIENCE);
        tokio::pin!(late);
        let kept = loop {
            tokio::select! {
                biased;
                kept = &mut self.0 => break kept.ok().flatten(),
                () = &mut late => break None,
                data = output.recv(), if open && held.len() < HELD_MAX => match data {
                    Some(data) => held.extend_from_slice(&data),
                    None => open = false,
                },
            }
        };
        self.0.abort();
        if let Some(kept) = kept.filter(|kept| kept.rows > 0) {
            let late = tokio::time::sleep(DRAWING);
            tokio::pin!(late);
            let mut place = last_drawing(&held, &kept.screen);
            while place.is_none() && open && held.len() < HELD_MAX {
                tokio::select! {
                    biased;
                    () = &mut late => break,
                    data = output.recv() => match data {
                        Some(data) => held.extend_from_slice(&data),
                        None => open = false,
                    },
                }
                place = last_drawing(&held, &kept.screen);
            }
            // With no drawing to go by it goes before the first one there is.
            let place = place.or_else(|| drawings(&held).next()).unwrap_or(0);
            let rest = held.split_off(place);
            let history = kept.as_output(size.rows as usize, &held);
            held.extend_from_slice(&history);
            held.unsplit(rest);
        }
        if held.is_empty() {
            return output;
        }
        // It holds one piece, so the host is slowed down when the app is.
        let (sender, receiver) = mpsc::channel(1);
        tokio::spawn(async move {
            let mut held = held.freeze();
            while !held.is_empty() {
                let piece = held.split_to(held.len().min(PIECE));
                if sender.send(piece).await.is_err() {
                    return;
                }
            }
            while let Some(data) = output.recv().await {
                if sender.send(data).await.is_err() {
                    return;
                }
            }
        });
        receiver
    }
}

/// Asks for the rows above the screen and for the screen, and has the screen
/// drawn again for the terminal on this same connection. Its client comes to the
/// session at about the time that this begins.
fn script(name: &str, rows: u32) -> String {
    let pane = format!("-t '={name}:'");
    format!(
        r#"{PATH_PRELUDE}IFS=' '
tmux -u -L tethra has-session -t '={name}' 2>/dev/null || exit 0
{PARENT_OF}_me=
_n=0
while [ -z "$_me" ] && [ "$_n" -lt 20 ]; do
  _me=$(tmux -u -L tethra list-clients -t '={name}' -F '#{{client_pid}} #{{client_tty}}' 2>/dev/null | while read -r _c _y; do
    _a=$(_parent "$_c")
    [ "$_a" = "$PPID" ] || [ "$(_parent "$_a")" = "$PPID" ] || continue
    echo "$_y"
    break
  done)
  [ -n "$_me" ] && break
  _n=$((_n+1))
  sleep 0.05 2>/dev/null || {{ sleep 1; _n=$((_n+10)); }}
done
set --
[ -z "$_me" ] || set -- ';' refresh-client -t "$_me"
tmux -u -L tethra display-message -p {pane} '{ANSWER}#{{history_size}}|#{{pane_height}}' \; capture-pane -p {pane} \; display-message -p '{SCREEN_END}' \; capture-pane -p -e -J -S -{rows} -E -1 {pane} \; display-message -p '{ANSWER_END}' "$@" 2>/dev/null
"#
    )
}

fn parse(answer: &[u8], asked: usize) -> Option<Kept> {
    // A start-up file of the login shell may print before it.
    let start = if answer.starts_with(ANSWER.as_bytes()) {
        0
    } else {
        find(answer, format!("\n{ANSWER}").as_bytes())? + 1
    };
    let mut rest = &answer[start..];
    let mut line = || {
        let end = rest.iter().position(|byte| *byte == b'\n')?;
        let line = &rest[..end];
        rest = &rest[end + 1..];
        Some(line)
    };
    let facts = std::str::from_utf8(line()?).ok()?;
    let (history, height) = facts.strip_prefix(ANSWER)?.split_once('|')?;
    let (history, height): (usize, usize) = (history.parse().ok()?, height.parse().ok()?);
    let mut screen = Vec::new();
    for _ in 0..height {
        screen.push(String::from_utf8_lossy(line()?).trim_end().to_owned());
    }
    if line()? != SCREEN_END.as_bytes() {
        return None;
    }
    let lines = rest.strip_suffix(format!("{ANSWER_END}\n").as_bytes())?;
    // Where there is no history tmux gives the first row of the screen.
    let rows = history.min(asked);
    let lines = if rows == 0 { Vec::new() } else { clean(lines) };
    Some(Kept {
        rows,
        lines,
        screen,
    })
}

/// The rows of a session, for a terminal that has most of them.
///
/// tmux draws once for all that it has read from a pane, and what comes and
/// leaves the screen within that is never drawn. A terminal that shows a burst
/// of output asks for what it did not get.
#[derive(Debug, PartialEq, Eq)]
pub struct KeptRows {
    /// The size of the pane, at which the text takes `above + rows` rows.
    pub cols: u32,
    pub rows: u32,
    /// How many rows above the screen are in the text.
    pub above: u32,
    /// How many there are.
    pub history: u32,
    /// There was nothing further up.
    pub whole: bool,
    /// The screen is that of a full-screen program, and what is above it is not
    /// what went before it.
    pub full_screen: bool,
    /// Text and colours and nothing else. Lines end with `\r\n`, all but the
    /// last one; a line that tmux has broken is one line.
    pub text: String,
}

/// Asks for the newest `rows` rows above the screen of the session `name`, and
/// for the screen. Prints nothing when there is no such session.
pub fn kept_rows_script(name: &str, rows: u32) -> String {
    let pane = format!("-t '={name}:'");
    format!(
        r#"{PATH_PRELUDE}tmux -u -L tethra has-session -t '={name}' 2>/dev/null || exit 0
tmux -u -L tethra display-message -p {pane} '{ANSWER}#{{history_size}}|#{{history_limit}}|#{{pane_height}}|#{{pane_width}}|#{{alternate_on}}' \; capture-pane -p -e -J -S -{rows} {pane} \; display-message -p '{ANSWER_END}' 2>/dev/null
"#
    )
}

/// What [`kept_rows_script`] printed, when it was asked for `asked` rows.
pub fn parse_kept_rows(answer: &[u8], asked: u32) -> Option<KeptRows> {
    // A start-up file of the login shell may print before it.
    let start = if answer.starts_with(ANSWER.as_bytes()) {
        0
    } else {
        find(answer, format!("\n{ANSWER}").as_bytes())? + 1
    };
    let rest = &answer[start + ANSWER.len()..];
    let end = rest.iter().position(|byte| *byte == b'\n')?;
    let facts = std::str::from_utf8(&rest[..end]).ok()?;
    let mut facts = facts.split('|').map(str::parse::<u32>);
    let mut fact = || facts.next()?.ok();
    let (history, limit, rows, cols, alternate) = (fact()?, fact()?, fact()?, fact()?, fact()?);
    let lines = rest[end + 1..].strip_suffix(format!("{ANSWER_END}\n").as_bytes())?;
    let mut text = String::from_utf8(clean(lines)).ok()?;
    text.truncate(text.strip_suffix("\r\n")?.len());
    Some(KeptRows {
        cols,
        rows,
        above: history.min(asked),
        history,
        // tmux drops a tenth of what it keeps when that has reached the limit.
        whole: history <= asked && history < limit - limit / 8,
        full_screen: alternate != 0,
        text,
    })
}

/// The colours and the like of a character, as `SGR` sets them.
#[derive(Clone, Default, PartialEq, Eq)]
struct Look {
    /// Bold, underlined and so on, as they were set.
    marks: Vec<String>,
    ink: Option<String>,
    paper: Option<String>,
    line: Option<String>,
}

impl Look {
    /// Takes the parameters of one `SGR`.
    fn set(&mut self, parameters: &str) {
        let mut all = parameters.split(';');
        while let Some(one) = all.next() {
            let (code, has_more) = one.split_once(':').map_or((one, false), |(c, _)| (c, true));
            match code {
                "" | "0" => *self = Self::default(),
                "38" | "48" | "58" => {
                    let mut colour = one.to_owned();
                    if !has_more {
                        let more = match all.next() {
                            Some(kind @ "5") => (kind, 1),
                            Some(kind @ "2") => (kind, 3),
                            _ => continue,
                        };
                        colour = format!("{code};{}", more.0);
                        for value in all.by_ref().take(more.1) {
                            let _ = write!(colour, ";{value}");
                        }
                    }
                    let place = match code {
                        "38" => &mut self.ink,
                        "48" => &mut self.paper,
                        _ => &mut self.line,
                    };
                    *place = Some(colour);
                }
                "39" => self.ink = None,
                "49" => self.paper = None,
                "59" => self.line = None,
                _ => match code.parse::<u8>() {
                    Ok(30..=37 | 90..=97) => self.ink = Some(code.to_owned()),
                    Ok(40..=47 | 100..=107) => self.paper = Some(code.to_owned()),
                    Ok(1..=9 | 21 | 53) if !self.marks.iter().any(|mark| mark == one) => {
                        self.marks.push(one.to_owned());
                    }
                    Ok(22..=29 | 55) => {
                        let off = |mark: &str| match code {
                            "22" => mark == "1" || mark == "2",
                            "24" => mark == "21" || mark.starts_with('4'),
                            "25" => mark == "5" || mark == "6",
                            "55" => mark == "53",
                            _ => code.strip_prefix('2') == Some(mark),
                        };
                        self.marks.retain(|mark| !off(mark));
                    }
                    _ => {}
                },
            }
        }
    }

    /// The sequence that sets it from nothing.
    fn sequence(&self) -> String {
        let colours = [&self.ink, &self.paper, &self.line];
        let all = self.marks.iter().chain(colours.into_iter().flatten());
        all.fold(String::from("\x1b[0"), |text, one| text + ";" + one) + "m"
    }
}

/// What line drawing looks like without the character set for it.
fn drawn(c: char) -> char {
    const FROM: &str = "`afghijklmnopqrstuvwxyz{|}~";
    const TO: &str = "◆▒°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
    let at = FROM.chars().position(|from| from == c);
    at.and_then(|at| TO.chars().nth(at)).unwrap_or(c)
}

/// The lines as a terminal may have them: text, colours and the ends of lines.
/// Each line has its own colours from the start and leaves none behind, or the
/// rows that the terminal adds below would get them.
fn clean(lines: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(lines);
    let mut out = String::with_capacity(text.len());
    let (mut look, mut now) = (Look::default(), Look::default());
    let mut line_drawing = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\n' => {
                if now != Look::default() {
                    out.push_str("\x1b[0m");
                    now = Look::default();
                }
                out.push_str("\r\n");
            }
            '\x0e' => line_drawing = true,
            '\x0f' => line_drawing = false,
            '\x1b' => match chars.next() {
                Some('[') => {
                    let mut parameters = String::new();
                    let last = chars.by_ref().find(|c| {
                        let is_last = ('@'..='~').contains(c);
                        if !is_last {
                            parameters.push(*c);
                        }
                        is_last
                    });
                    let plain = |c: char| c.is_ascii_digit() || c == ';' || c == ':';
                    if last == Some('m') && parameters.chars().all(plain) {
                        look.set(&parameters);
                    }
                }
                // A string, such as the target of a link, up to its end.
                Some(']' | 'P' | 'X' | '^' | '_') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                // A character set has one more character.
                Some('(' | ')' | '*' | '+' | '#' | ' ' | '%') => {
                    chars.next();
                }
                _ => {}
            },
            // Both the seven-bit and the eight-bit ones.
            c if c.is_control() && c != '\t' => {}
            c => {
                if look != now {
                    out.push_str(&look.sequence());
                    now = look.clone();
                }
                out.push(if line_drawing { drawn(c) } else { c });
            }
        }
    }
    if now != Look::default() {
        out.push_str("\x1b[0m");
    }
    if !out.is_empty() && !out.ends_with("\r\n") {
        out.push_str("\r\n");
    }
    out.into_bytes()
}

/// The last margins that were set in `before`, or all of the screen.
fn margins(before: &[u8]) -> &[u8] {
    let ends = before.iter().enumerate().rev().filter(|(_, b)| **b == b'r');
    for (end, _) in ends {
        let digits = |byte: &&u8| byte.is_ascii_digit() || **byte == b';';
        let length = before[..end].iter().rev().take_while(digits).count();
        let start = end - length;
        if before[..start].ends_with(b"\x1b[") {
            return &before[start - 2..=end];
        }
    }
    b"\x1b[r"
}

impl Kept {
    /// The history as it goes into the output of a terminal of `height` rows,
    /// after `before`. All of it is above the screen then. What tmux believes of
    /// the terminal (the cursor, the colours, the margins) is true again after.
    fn as_output(&self, height: usize, before: &[u8]) -> Vec<u8> {
        let mut out = b"\x1b7\x1b(B\x1b[0m\x1b[r\x1b[H".to_vec();
        if drawings(before).next().is_some() {
            // What the terminal has already is in the history as well.
            out.extend_from_slice(b"\x1b[2J\x1b[3J");
        }
        out.extend_from_slice(&self.lines);
        // From the row below the last line down to the bottom, and once more for
        // each row above it. How many that are need not be known: another client
        // can decide the width that tmux counts its rows at.
        out.extend(std::iter::repeat_n(b'\n', height.saturating_sub(1)));
        out.extend_from_slice(margins(before));
        out.extend_from_slice(b"\x1b8");
        out
    }
}

const HOME: &[u8] = b"\x1b[H";
const HIDES_CURSOR: &[u8] = b"\x1b[?25l";

/// The places in `output` where tmux may begin to draw the whole screen.
fn drawings(output: &[u8]) -> impl Iterator<Item = usize> {
    let homes = output.windows(HOME.len()).enumerate();
    homes.filter_map(move |(at, window)| {
        // tmux clears the screen once before it draws it for the first time.
        let is_one = window == HOME && !output[at + HOME.len()..].starts_with(b"\x1b[2J");
        let hidden = output[..at].ends_with(HIDES_CURSOR);
        is_one.then(|| at - if hidden { HIDES_CURSOR.len() } else { 0 })
    })
}

/// The last place where the rows of `screen` are drawn. A row that has changed
/// in between, such as that of a clock, is no reason to look elsewhere.
fn last_drawing(output: &[u8], screen: &[String]) -> Option<usize> {
    // Each one ends where the next begins, however much comes behind it.
    let places: Vec<usize> = drawings(output).chain([output.len()]).collect();
    let mut each = places.windows(2).rev().map(|ends| (ends[0], ends[1]));
    let is_it = |&(at, end): &(usize, usize)| {
        let (rows, whole) = drawn_rows(&output[at..end], screen.len());
        let other = rows.iter().zip(screen).filter(|(a, b)| a != b).count();
        whole && other * 4 <= screen.len()
    };
    each.find(is_it).map(|(at, _)| at)
}

/// The text of the rows that are drawn from the first one down, as far as they
/// are drawn one after the other, and whether the last one was reached.
fn drawn_rows(output: &[u8], height: usize) -> (Vec<String>, bool) {
    let text = String::from_utf8_lossy(output);
    let mut rows: Vec<String> = vec![String::new()];
    let mut chars = text.chars().peekable();
    let mut line_drawing = false;
    while let Some(c) = chars.next() {
        match c {
            '\r' => {}
            '\n' if rows.len() >= height => break,
            '\n' => rows.push(String::new()),
            '\x1b' => match chars.next() {
                Some('[') => {
                    let mut parameters = String::new();
                    let last = chars.by_ref().find(|c| {
                        let is_last = ('@'..='~').contains(c);
                        if !is_last {
                            parameters.push(*c);
                        }
                        is_last
                    });
                    let (first, second) = parameters.split_once(';').unwrap_or((&parameters, ""));
                    let number = |text: &str| text.parse::<usize>().unwrap_or(1).min(1000);
                    match last {
                        Some('C') => {
                            let gap = " ".repeat(number(first));
                            rows.last_mut().expect("a row").push_str(&gap);
                        }
                        Some('H') => {
                            let row = number(first);
                            if row < rows.len() || row > height {
                                // It is done, or goes on elsewhere.
                                if rows.len() > 1 {
                                    break;
                                }
                                continue;
                            }
                            rows.resize(row, String::new());
                            let to = number(second) - 1;
                            let last = rows.last_mut().expect("a row");
                            let gap = to.saturating_sub(last.chars().count());
                            last.push_str(&" ".repeat(gap));
                        }
                        None => break,
                        _ => {}
                    }
                }
                Some(']' | 'P') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                Some('(') => line_drawing = chars.next() == Some('0'),
                _ => {}
            },
            c if c.is_control() => {}
            c => rows
                .last_mut()
                .expect("a row")
                .push(if line_drawing { drawn(c) } else { c }),
        }
    }
    let whole = rows.len() >= height;
    let rows = rows.into_iter().map(|row| row.trim_end().to_owned());
    (rows.collect(), whole)
}

#[cfg(test)]
#[path = "kept_history_tests.rs"]
mod tests;
