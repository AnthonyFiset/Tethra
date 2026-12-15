//! One control-mode client: which pane is on screen, and the bytes to draw.
//!
//! Until tmux speaks, bytes pass through unchanged, so a shell that has not
//! started `tmux -CC` yet is a normal terminal. After that, `%output` of the
//! active pane is what the terminal draws. On attach the scrollback is read
//! with `capture-pane` before live output is shown. A `%pause` is answered
//! the same way: the rows tmux held back are captured, and only then is the
//! pane continued.

use std::collections::{BTreeMap, VecDeque};
use std::io::Write;

use super::parse::{Item, Notice, Parser};

const INPUT_MAX: usize = 64 * 1024;
const HELD_MAX: usize = 1024 * 1024;
const KEY_CHUNK: usize = 512;

/// A keyword that means the bytes are the control protocol and not a shell.
const STARTS: &[&[u8]] = &[
    b"%begin ",
    b"%extended-output ",
    b"%layout-change ",
    b"%output ",
    b"%session-changed ",
    b"%window-add ",
    b"%exit\n",
    b"%exit ",
    b"%exit\r",
];

/// What one read produced for the terminal, and what to write back to tmux.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Outcome {
    /// Bytes of the pane that is on screen. Empty when this read was only
    /// protocol, or output of a pane that is not on screen.
    pub view: Vec<u8>,
    /// Commands for tmux, each one line. Empty when there is nothing to send.
    pub commands: Vec<u8>,
}

/// Where a pane sits in its window. From the layout tmux reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PaneBox {
    pub id: u32,
    pub x: u32,
    pub y: u32,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug)]
struct Pane {
    x: u32,
    y: u32,
    cols: u32,
    rows: u32,
    /// Output from while this pane was not the one on screen.
    held: Vec<u8>,
}

/// Whether the scrollback has been asked for yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum History {
    /// Ask once a pane is known.
    Needed,
    /// `capture-pane` is in flight. Live output waits.
    Waiting,
    Done,
}

/// What the next command answer from tmux is for. Answers arrive in the
/// order the commands were sent, and a notification never arrives inside one.
#[derive(Debug)]
enum Reply {
    /// `refresh-client`, `send-keys`, and the continue after a pause.
    Discard,
    /// Scrollback at attach.
    History,
    /// Rows tmux did not send while the pane was paused.
    Held { pane: u32 },
}

#[derive(Debug)]
struct OpenReply {
    number: u64,
    reply: Reply,
    lines: Vec<Vec<u8>>,
}

/// The control client of one tab.
#[derive(Debug)]
pub struct Session {
    parser: Parser,
    /// `tmux -CC` has spoken. Before that, output and input are a normal pty.
    latched: bool,
    /// The size command for this latch has been queued.
    sized: bool,
    hold: Vec<u8>,
    cols: u16,
    rows: u16,
    active: Option<u32>,
    window: Option<u32>,
    panes: BTreeMap<u32, Pane>,
    /// Keys typed before a pane id was known.
    input_hold: Vec<u8>,
    history: History,
    /// Command answers not started yet, oldest first.
    replies: VecDeque<Reply>,
    open: Option<OpenReply>,
    /// `%output` that arrived while a capture was in flight. It is already
    /// in the snapshot, so it is not drawn again.
    staged: Vec<u8>,
}

impl Session {
    /// Pass-through until tmux speaks. `cols` and `rows` are what the first
    /// `refresh-client -C` will claim.
    pub fn new(cols: u16, rows: u16) -> Self {
        Self {
            parser: Parser::new(),
            latched: false,
            sized: false,
            hold: Vec::new(),
            cols: cols.max(1),
            rows: rows.max(1),
            active: None,
            window: None,
            panes: BTreeMap::new(),
            input_hold: Vec::new(),
            history: History::Needed,
            replies: VecDeque::new(),
            open: None,
            staged: Vec::new(),
        }
    }

    /// Already in control mode, for a stream that is only the protocol.
    /// Does not queue a size command on the first read, and does not ask
    /// for scrollback: the stream is the whole session.
    pub fn live(cols: u16, rows: u16) -> Self {
        let mut session = Self::new(cols, rows);
        session.latched = true;
        session.sized = true;
        session.history = History::Done;
        session
    }

    pub fn latched(&self) -> bool {
        self.latched
    }

    pub fn active_pane(&self) -> Option<u32> {
        self.active
    }

    pub fn panes(&self) -> Vec<PaneBox> {
        self.panes
            .iter()
            .map(|(&id, pane)| PaneBox {
                id,
                x: pane.x,
                y: pane.y,
                cols: pane.cols,
                rows: pane.rows,
            })
            .collect()
    }

    /// PTY bytes from tmux. The view is what the terminal draws.
    pub fn push_output(&mut self, data: &[u8]) -> Outcome {
        if self.latched {
            self.consume(data)
        } else {
            self.until_protocol(data)
        }
    }

    /// Keys for the pane. `None`: tmux is not the client yet, so `data` goes
    /// to the pty as it is. `Some`: write this to tmux instead, even when it
    /// is empty because the keys are waiting for a pane id.
    pub fn push_input(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        if !self.latched || data.is_empty() {
            return None;
        }
        let Some(pane) = self.active else {
            self.buffer_input(data);
            return Some(Vec::new());
        };
        Some(self.send_keys(pane, data))
    }

    /// The window changed size. Remembered either way; sent only once tmux
    /// is the client, because the line would otherwise be typed into the shell.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cols = cols.max(1);
        self.rows = rows.max(1);
        if self.latched {
            self.size_command()
        } else {
            Vec::new()
        }
    }

    fn until_protocol(&mut self, data: &[u8]) -> Outcome {
        self.hold.extend_from_slice(data);
        let mut view = Vec::new();
        loop {
            if protocol_started(&self.hold) {
                self.latched = true;
                let rest = std::mem::take(&mut self.hold);
                let more = self.consume(&rest);
                view.extend(more.view);
                return Outcome {
                    view,
                    commands: more.commands,
                };
            }
            if let Some(end) = self.hold.iter().position(|byte| *byte == b'\n') {
                view.extend(self.hold.drain(..=end));
                continue;
            }
            if protocol_prefix(&self.hold) {
                break;
            }
            view.append(&mut self.hold);
            break;
        }
        Outcome {
            view,
            commands: Vec::new(),
        }
    }

    fn consume(&mut self, data: &[u8]) -> Outcome {
        let mut view = Vec::new();
        let mut commands = Vec::new();
        if !self.sized {
            self.sized = true;
            commands.extend(self.size_command());
            commands.extend(self.take_input());
        }
        for item in self.parser.push(data) {
            if !self.latched {
                if let Item::Plain(line) = item {
                    view.extend(line);
                    view.push(b'\n');
                }
                continue;
            }
            match item {
                Item::Plain(line) => {
                    view.extend(line);
                    view.push(b'\n');
                }
                Item::BlockLine { number, line } => self.reply_line(number, line),
                Item::Notice(Notice::Begin(guard)) => self.begin_reply(guard.number),
                Item::Notice(Notice::End(guard) | Notice::Error(guard)) => {
                    if let Some((drawn, more)) = self.finish_reply(guard.number) {
                        view.extend(drawn);
                        commands.extend(more);
                    }
                }
                Item::Notice(notice) => self.notice(notice, &mut view, &mut commands),
            }
        }
        if !self.latched {
            // The parser was holding a line that had not ended: the shell's
            // prompt, usually. It is terminal text now, not protocol.
            view.extend(self.parser.take_pending());
            self.parser = Parser::new();
            self.sized = false;
            self.active = None;
        }
        Outcome { view, commands }
    }

    fn notice(&mut self, notice: Notice, view: &mut Vec<u8>, commands: &mut Vec<u8>) {
        match notice {
            Notice::Output { pane, bytes } | Notice::ExtendedOutput { pane, bytes, .. } => {
                // Keys typed before any pane was known go out with the first one.
                let first = self.active.is_none();
                // The first look at a pane asks for its scrollback before any
                // of its live output is drawn, so the history is not missing
                // and is not drawn twice.
                if self.history == History::Needed {
                    self.history = History::Waiting;
                    commands.extend(self.capture_line(pane, Reply::History));
                }
                view.extend(self.pane_bytes(pane, &bytes));
                if first {
                    commands.extend(self.take_input());
                }
            }
            Notice::WindowPaneChanged { window, pane } => {
                if self.window.is_none() || self.window == Some(window) {
                    self.focus(pane, view, commands);
                }
            }
            Notice::SessionWindowChanged { window, .. } => self.window = Some(window),
            Notice::LayoutChange { window, layout, .. } => {
                if self.window.is_none() {
                    self.window = Some(window);
                }
                if self.window == Some(window) {
                    self.apply_layout(&layout);
                }
            }
            Notice::Pause { pane } => {
                // The rows tmux stopped sending are still in its history.
                // Continue only after that capture has been drawn.
                commands.extend(self.capture_line(pane, Reply::Held { pane }));
            }
            Notice::Exit { .. } => {
                self.latched = false;
            }
            _ => {}
        }
    }

    fn pane_bytes(&mut self, pane: u32, bytes: &[u8]) -> Vec<u8> {
        self.ensure(pane);
        if self.active.is_none() {
            self.active = Some(pane);
        }
        if self.holding_output() && self.active == Some(pane) {
            self.staged.extend_from_slice(bytes);
            return Vec::new();
        }
        if self.active == Some(pane) {
            return bytes.to_vec();
        }
        let held = &mut self.panes.get_mut(&pane).expect("just ensured").held;
        held.extend_from_slice(bytes);
        if held.len() > HELD_MAX {
            let extra = held.len() - HELD_MAX;
            held.drain(..extra);
        }
        Vec::new()
    }

    fn focus(&mut self, pane: u32, view: &mut Vec<u8>, commands: &mut Vec<u8>) {
        self.ensure(pane);
        if self.active == Some(pane) {
            return;
        }
        self.active = Some(pane);
        if self.history == History::Needed {
            self.history = History::Waiting;
            commands.extend(self.capture_line(pane, Reply::History));
        }
        if let Some(pane) = self.panes.get_mut(&pane) {
            view.extend(std::mem::take(&mut pane.held));
        }
        commands.extend(self.take_input());
    }

    fn ensure(&mut self, id: u32) {
        self.panes.entry(id).or_insert_with(|| Pane {
            x: 0,
            y: 0,
            cols: u32::from(self.cols),
            rows: u32::from(self.rows),
            held: Vec::new(),
        });
    }

    fn apply_layout(&mut self, layout: &str) {
        for geom in parse_layout(layout) {
            let pane = self.panes.entry(geom.id).or_insert_with(|| Pane {
                x: 0,
                y: 0,
                cols: geom.cols,
                rows: geom.rows,
                held: Vec::new(),
            });
            pane.x = geom.x;
            pane.y = geom.y;
            pane.cols = geom.cols;
            pane.rows = geom.rows;
        }
    }

    fn buffer_input(&mut self, data: &[u8]) {
        self.input_hold.extend_from_slice(data);
        if self.input_hold.len() > INPUT_MAX {
            let extra = self.input_hold.len() - INPUT_MAX;
            self.input_hold.drain(..extra);
        }
    }

    fn take_input(&mut self) -> Vec<u8> {
        let Some(pane) = self.active else {
            return Vec::new();
        };
        let data = std::mem::take(&mut self.input_hold);
        if data.is_empty() {
            Vec::new()
        } else {
            self.send_keys(pane, &data)
        }
    }

    fn size_command(&mut self) -> Vec<u8> {
        self.replies.push_back(Reply::Discard);
        format!("refresh-client -C {}x{}\n", self.cols, self.rows).into_bytes()
    }

    /// `capture-pane` from the start of tmux's history, escapes included.
    /// One command, so one answer.
    fn capture_line(&mut self, pane: u32, reply: Reply) -> Vec<u8> {
        self.replies.push_back(reply);
        format!("capture-pane -e -p -t %{pane} -S -\n").into_bytes()
    }

    fn holding_output(&self) -> bool {
        self.history == History::Waiting
            || self.replies.iter().any(|reply| reply.holds())
            || self.open.as_ref().is_some_and(|open| open.reply.holds())
    }

    fn begin_reply(&mut self, number: u64) {
        let reply = self.replies.pop_front().unwrap_or(Reply::Discard);
        self.open = Some(OpenReply {
            number,
            reply,
            lines: Vec::new(),
        });
    }

    fn reply_line(&mut self, number: u64, line: Vec<u8>) {
        if let Some(open) = self.open.as_mut()
            && open.number == number
        {
            open.lines.push(line);
        }
    }

    /// The bytes to draw and the commands to send, when this answer is the
    /// one that was open.
    fn finish_reply(&mut self, number: u64) -> Option<(Vec<u8>, Vec<u8>)> {
        let open = self.open.take()?;
        if open.number != number {
            self.open = Some(open);
            return None;
        }
        match open.reply {
            Reply::Discard => None,
            Reply::History => {
                self.history = History::Done;
                // What arrived as %output while tmux was copying the pane is
                // in that copy. Drawing it as well would show it twice.
                self.staged.clear();
                Some((join_capture(&open.lines), Vec::new()))
            }
            Reply::Held { pane } => {
                self.staged.clear();
                let mut drawn = Vec::new();
                if !open.lines.is_empty() {
                    // The terminal already has the rows from before the
                    // pause. The capture is the whole history, so start
                    // again from it rather than appending a second copy.
                    drawn.extend_from_slice(b"\x1bc");
                    drawn.extend(join_capture(&open.lines));
                }
                self.replies.push_back(Reply::Discard);
                let command = format!("refresh-client -A '%{pane}:continue'\n").into_bytes();
                Some((drawn, command))
            }
        }
    }

    fn send_keys(&mut self, pane: u32, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in data.chunks(KEY_CHUNK) {
            self.replies.push_back(Reply::Discard);
            let _ = write!(&mut out, "send-keys -t %{pane} -H");
            for byte in chunk {
                let _ = write!(&mut out, " {byte:02x}");
            }
            out.push(b'\n');
        }
        out
    }
}

impl Reply {
    fn holds(&self) -> bool {
        matches!(self, Self::History | Self::Held { .. })
    }
}

/// Lines of a `capture-pane` answer, with the newlines tmux put between them.
fn join_capture(lines: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            out.push(b'\n');
        }
        out.extend_from_slice(line);
    }
    if !lines.is_empty() {
        out.push(b'\n');
    }
    out
}

fn protocol_started(hold: &[u8]) -> bool {
    STARTS.iter().any(|start| hold.starts_with(start))
}

fn protocol_prefix(hold: &[u8]) -> bool {
    !hold.is_empty() && STARTS.iter().any(|start| start.starts_with(hold))
}

/// Leaves of a classic tmux layout (`checksum,WxH,x,y,...`). Empty when the
/// text is the JSON form or not a layout.
fn parse_layout(layout: &str) -> Vec<PaneBox> {
    let Some((_, cells)) = layout.split_once(',') else {
        return Vec::new();
    };
    if !cells.starts_with(|c: char| c.is_ascii_digit()) {
        return Vec::new();
    }
    parse_cell(cells)
        .map(|(leaves, _)| leaves)
        .unwrap_or_default()
}

fn parse_cell(input: &str) -> Option<(Vec<PaneBox>, &str)> {
    let (cols, input) = take_u32(input)?;
    let input = input.strip_prefix('x')?;
    let (rows, input) = take_u32(input)?;
    let input = input.strip_prefix(',')?;
    let (x, input) = take_u32(input)?;
    let input = input.strip_prefix(',')?;
    let (y, input) = take_u32(input)?;
    if let Some(input) = input.strip_prefix(',') {
        let (id, input) = take_u32(input)?;
        return Some((
            vec![PaneBox {
                id,
                x,
                y,
                cols,
                rows,
            }],
            input,
        ));
    }
    let (end, mut input) = match input.chars().next() {
        Some('[') => (']', &input[1..]),
        Some('{') => ('}', &input[1..]),
        _ => return None,
    };
    let mut leaves = Vec::new();
    loop {
        let (more, rest) = parse_cell(input)?;
        leaves.extend(more);
        input = rest;
        if input.starts_with(end) {
            return Some((leaves, &input[end.len_utf8()..]));
        }
        input = input.strip_prefix(',')?;
    }
}

fn take_u32(input: &str) -> Option<(u32, &str)> {
    let end = input
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(input.len());
    if end == 0 {
        return None;
    }
    let value = input[..end].parse().ok()?;
    Some((value, &input[end..]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::tmux_control::escape;

    fn line(pane: u32, bytes: &[u8]) -> Vec<u8> {
        let mut out = format!("%output %{pane} ").into_bytes();
        out.extend(escape(bytes));
        out.push(b'\n');
        out
    }

    fn view_of(wire: &[u8]) -> Vec<u8> {
        Session::live(80, 24).push_output(wire).view
    }

    fn at(haystack: &[u8], needle: &[u8]) -> usize {
        haystack
            .windows(needle.len())
            .position(|window| window == needle)
            .unwrap_or_else(|| {
                panic!("missing {}", String::from_utf8_lossy(needle));
            })
    }

    fn rows(n: usize) -> Vec<u8> {
        (1..=n)
            .flat_map(|i| line(0, format!("row {i}\r\n").as_bytes()))
            .collect()
    }

    #[test]
    fn a_shell_passes_through_until_tmux_speaks() {
        let mut session = Session::new(80, 24);
        let first = session.push_output(b"ready> ");
        assert_eq!(first.view, b"ready> ");
        assert!(!session.latched());
        assert_eq!(session.push_input(b"ls\n"), None);
        let started = session.push_output(&line(0, b"ls\r\n"));
        assert!(session.latched());
        // The live bytes wait: the scrollback capture comes first.
        assert!(started.view.is_empty());
        let commands = String::from_utf8(started.commands).unwrap();
        assert!(
            commands.starts_with("refresh-client -C 80x24\n"),
            "{commands}"
        );
        assert!(
            commands.contains("capture-pane -e -p -t %0 -S -\n"),
            "{commands}"
        );
    }

    #[test]
    fn keys_wait_for_a_pane_and_then_go_as_hex() {
        let mut session = Session::new(80, 24);
        session.push_output(b"%session-changed $1 main\n");
        assert_eq!(session.push_input(b"ab"), Some(vec![]));
        let out = session.push_output(&line(4, b""));
        let text = String::from_utf8(out.commands).unwrap();
        assert!(text.contains("send-keys -t %4 -H 61 62\n"), "{text}");
    }

    #[test]
    fn attach_replays_scrollback_before_anything_live() {
        let mut session = Session::new(80, 24);
        assert_eq!(session.push_output(b"boot\n").view, b"boot\n");
        let started = session.push_output(&line(0, b"live\r\n"));
        assert!(started.view.is_empty(), "live output waits for the history");
        // The size command was sent first, so its empty answer comes first.
        assert!(
            session
                .push_output(b"%begin 1 0 1\n%end 1 0 1\n")
                .view
                .is_empty()
        );
        let history = session.push_output(b"%begin 2 1 1\nold row\nstill there\n%end 2 1 1\n");
        let text = String::from_utf8(history.view).unwrap();
        assert!(text.starts_with("old row\nstill there\n"), "{text}");
        assert!(!text.contains("live"), "{text}");
        assert_eq!(session.push_output(&line(0, b"next\r\n")).view, b"next\r\n");
    }

    #[test]
    fn a_pause_fetches_held_rows_before_continuing() {
        let mut session = Session::live(80, 24);
        assert_eq!(
            session.push_output(&line(3, b"shown\r\n")).view,
            b"shown\r\n"
        );
        let paused = session.push_output(b"%pause %3\n");
        let asked = String::from_utf8(paused.commands).unwrap();
        assert!(asked.contains("capture-pane -e -p -t %3 -S -\n"), "{asked}");
        assert!(!asked.contains("continue"), "{asked}");
        let caught = session.push_output(b"%begin 9 4 1\nheld one\nheld two\n%end 9 4 1\n");
        let text = String::from_utf8(caught.view).unwrap();
        assert!(text.contains("held one\nheld two\n"), "{text}");
        assert_eq!(
            String::from_utf8(caught.commands).unwrap(),
            "refresh-client -A '%3:continue'\n"
        );
    }

    #[test]
    fn a_layout_names_every_pane() {
        let mut session = Session::live(80, 24);
        session.push_output(b"%layout-change @1 dead,80x24,0,0[80x12,0,0,0,80x11,0,13,1] same *\n");
        assert_eq!(
            session.panes(),
            vec![
                PaneBox {
                    id: 0,
                    x: 0,
                    y: 0,
                    cols: 80,
                    rows: 12
                },
                PaneBox {
                    id: 1,
                    x: 0,
                    y: 13,
                    cols: 80,
                    rows: 11
                },
            ]
        );
    }

    #[test]
    fn another_panes_bytes_stay_off_the_screen() {
        let mut session = Session::live(80, 24);
        let mut wire = line(0, b"one");
        wire.extend(line(1, b"two"));
        assert_eq!(session.push_output(&wire).view, b"one");
        let switched = session.push_output(b"%window-pane-changed @0 %1\n");
        assert_eq!(switched.view, b"two");
    }

    #[test]
    fn fast_output_is_not_missing_a_row() {
        let view = view_of(&rows(3000));
        let text = String::from_utf8(view).unwrap();
        for i in 1..=3000 {
            assert!(text.contains(&format!("row {i}\r\n")), "row {i}");
        }
    }

    #[test]
    fn rows_a_program_cleared_are_still_in_the_stream() {
        let mut wire = rows(40);
        wire.extend(line(0, b"\x1b[H\x1b[2J"));
        let view = view_of(&wire);
        assert!(at(&view, b"row 1\r\n") < at(&view, b"\x1b[H\x1b[2J"));
    }

    #[test]
    fn a_scroll_region_below_the_first_row_keeps_its_lines() {
        let mut bytes = b"\x1b[8;20r".to_vec();
        for i in 1..=30 {
            bytes.extend(format!("region {i}\r\n").into_bytes());
        }
        let view = view_of(&line(0, &bytes));
        let text = String::from_utf8(view).unwrap();
        for i in 1..=30 {
            assert!(text.contains(&format!("region {i}\r\n")), "region {i}");
        }
    }

    #[test]
    fn a_wide_line_in_an_odd_width_is_not_split() {
        // Five fullwidth characters are 10 columns. In 9 columns tmux's
        // capture of the screen reports them as separate lines and does not
        // say the line goes on. The pane wrote one line.
        let text = "字字字字字|";
        let view = view_of(&line(0, text.as_bytes()));
        assert_eq!(view, text.as_bytes());
        assert!(!view.contains(&b'\n'));
    }

    #[test]
    fn indic_text_is_the_bytes_the_program_wrote() {
        for text in [
            "नमस्ते|",
            "নমস্কার|",
            "வணக்கம்|",
            "നമസ്കാരം|",
            "မင်္ဂလာပါ|",
            "ជំរាបសួរ|",
        ] {
            assert_eq!(
                view_of(&line(0, text.as_bytes())),
                text.as_bytes(),
                "{text}"
            );
        }
    }

    #[test]
    fn clear_and_a_command_on_one_line_keep_the_output() {
        let bytes = b"\x1b[H\x1b[2J\x1b]133;C;cmdline_url=clear%3B%20printf%20hello\x07hello\r\n\x1b]133;D;0\x07";
        let view = view_of(&line(0, bytes));
        assert!(at(&view, b"hello\r\n") < at(&view, b"\x1b]133;D;0\x07"));
    }

    #[test]
    fn a_command_end_after_a_flood_is_not_thrown_away() {
        let mut bytes = Vec::new();
        for i in 1..=4000 {
            bytes.extend(format!("row {i}\n").into_bytes());
        }
        bytes.extend(b"\x1b]133;D;7\x07");
        let view = view_of(&line(0, &bytes));
        assert!(at(&view, b"row 4000\n") < at(&view, b"\x1b]133;D;7\x07"));
    }

    #[test]
    fn a_resize_while_a_tab_starts_does_not_drop_rows() {
        let mut session = Session::live(80, 30);
        let mut wire = rows(1500);
        wire.extend(b"%layout-change @1 beef,81x40,0,0,0 beef,81x40,0,0,0 *\n");
        let sized = session.resize(81, 40);
        assert_eq!(sized, b"refresh-client -C 81x40\n");
        wire.extend(rows(1500));
        let text = String::from_utf8(session.push_output(&wire).view).unwrap();
        // `rows` starts at 1 both times, so each number is there twice.
        for i in 1..=1500 {
            assert_eq!(text.matches(&format!("row {i}\r\n")).count(), 2, "row {i}");
        }
    }

    #[test]
    fn a_full_screen_program_is_in_the_stream_both_ways() {
        let quick = b"kept\r\n\x1b[?1049hPAGE\x1b[?1049l";
        assert_eq!(view_of(&line(0, quick)), quick);
        // The connection ends while the program still has the screen: the
        // page is in the stream, and the rows from before it are too.
        let open = b"kept\r\n\x1b[?1049hPAGE";
        assert_eq!(view_of(&line(0, open)), open);
    }

    #[test]
    fn after_exit_the_shell_is_a_terminal_again() {
        let mut session = Session::live(80, 24);
        let mut wire = b"%exit detached\n".to_vec();
        wire.extend(b"ready> ");
        let out = session.push_output(&wire);
        assert!(!session.latched());
        assert_eq!(out.view, b"ready> ");
        assert_eq!(session.push_input(b"x"), None);
    }
}
