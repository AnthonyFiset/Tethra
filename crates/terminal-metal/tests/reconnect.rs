//! What a terminal shows once its tmux session has come back, with what
//! tmux 3.7b sent to a client of 40 columns and 10 rows that was killed and to
//! the one that attached in its place.
//!
//! A line of a recording under `fixtures/reconnect` is one of these:
//!
//! - `> ` and what tmux wrote at once;
//! - `running` and the command that the shell said it runs;
//! - `connect`, the size of the next client, and what the pane was doing then;
//! - `| ` and a row that tmux has kept, down to the bottom of its screen.

use std::path::Path;
use std::time::{Duration, Instant};

use ssh_client_core::terminal::{CommandLine, ShellMark};
use terminal_metal::vt::{GridSize, TerminalEngine, VtFeedOutcome};
use terminal_metal::{PaneActivity, PaneFacts};

const SCROLLBACK: usize = 10_000;
const AGE: Duration = Duration::from_secs(60);

struct Recording {
    /// What the old client got.
    before: Vec<Vec<u8>>,
    command: Option<String>,
    size: (usize, usize),
    is: PaneActivity,
    /// What the new one got.
    after: Vec<Vec<u8>>,
    kept: Vec<String>,
}

fn unescape(text: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            bytes.push(ch as u8);
            continue;
        }
        bytes.push(match chars.next().unwrap() {
            'e' => 0x1b,
            'r' => b'\r',
            'n' => b'\n',
            'a' => 0x07,
            '\\' => b'\\',
            'x' => {
                let digits: String = chars.by_ref().take(2).collect();
                u8::from_str_radix(&digits, 16).unwrap()
            }
            other => panic!("\\{other}"),
        });
    }
    bytes
}

fn recording(name: &str) -> Recording {
    let path = format!("tests/fixtures/reconnect/{name}.txt");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
    let text = std::fs::read_to_string(path).unwrap();
    let mut it = Recording {
        before: Vec::new(),
        command: None,
        size: (0, 0),
        is: PaneActivity::Unknown,
        after: Vec::new(),
        kept: Vec::new(),
    };
    for line in text.lines() {
        if let Some(bytes) = line.strip_prefix("> ") {
            let there = it.size != (0, 0);
            let writes = if there { &mut it.after } else { &mut it.before };
            writes.push(unescape(bytes));
        } else if let Some(command) = line.strip_prefix("running ") {
            it.command = Some(command.into());
        } else if let Some(what) = line.strip_prefix("connect ") {
            let words: Vec<&str> = what.split(' ').collect();
            it.size = (words[0].parse().unwrap(), words[1].parse().unwrap());
            it.is = match words[2] {
                "prompt" => PaneActivity::Prompt,
                "running" => PaneActivity::Running,
                "tui" => PaneActivity::Tui,
                other => panic!("{other}"),
            };
        } else if let Some(row) = line.strip_prefix('|') {
            it.kept.push(row.strip_prefix(' ').unwrap_or(row).into());
        }
    }
    it
}

/// A terminal, and all that came of what it was fed.
struct Tab {
    engine: TerminalEngine,
    facts: Option<PaneFacts>,
    replies: Vec<u8>,
    bells: usize,
    titles: usize,
    asked: usize,
    /// Something new was shown.
    shown: usize,
}

impl Tab {
    /// One that shows what the old client got.
    fn of(it: &Recording) -> Self {
        let mut tab = Self {
            engine: TerminalEngine::new(40, 10, SCROLLBACK),
            facts: Some(PaneFacts {
                activity: it.is,
                session_age: Some(AGE),
                ..PaneFacts::default()
            }),
            replies: Vec::new(),
            bells: 0,
            titles: 0,
            asked: 0,
            shown: 0,
        };
        for write in &it.before {
            tab.feed(write);
        }
        if let Some(text) = &it.command {
            tab.runs(text);
        }
        tab
    }

    fn runs(&mut self, text: &str) {
        let command = CommandLine {
            text: text.into(),
            truncated: false,
            partial: false,
            late: false,
        };
        let mark = ShellMark::OutputStart {
            command: Some(command),
        };
        let outcome = self.engine.on_shell_mark(&mark);
        self.take(outcome);
    }

    fn take(&mut self, outcome: VtFeedOutcome) {
        self.replies.extend(outcome.pty_writes.concat());
        self.bells += usize::from(outcome.bell);
        self.titles += usize::from(outcome.title.is_some());
        self.shown += usize::from(outcome.dirty);
        if let Some(connection) = outcome.asks_about_pane {
            self.asked += 1;
            if let Some(facts) = self.facts {
                let outcome = self.engine.pane_is(connection, facts);
                self.take(outcome);
            }
        }
    }

    fn feed(&mut self, bytes: &[u8]) {
        let outcome = self.engine.feed(bytes);
        self.take(outcome);
    }

    fn connect(&mut self, (cols, rows): (usize, usize)) {
        let size = GridSize::new(cols, rows);
        let outcome = self.engine.begin_connection(size, "2:02 PM".into());
        assert!(
            outcome.pty_writes.is_empty(),
            "the new client asked nothing"
        );
        self.take(outcome);
    }

    /// Lets the time pass that the engine asks for.
    fn wait(&mut self) {
        while let Some(deadline) = self.engine.deadline() {
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            let outcome = self.engine.flush_stale_sync();
            self.take(outcome);
        }
    }

    /// Everything from the oldest row on. The engine starts with an empty row
    /// above the first one that tmux draws.
    fn rows(&self) -> Vec<String> {
        let text = self.engine.recent_text(SCROLLBACK);
        let rows = text.lines().map(str::to_owned);
        rows.skip_while(String::is_empty).collect()
    }

    fn view(&self) -> (Vec<String>, usize) {
        let frame = self.engine.snapshot(true, true);
        let mut rows = vec![String::new(); frame.rows];
        for cell in &frame.cells {
            rows[usize::from(cell.row)].push(cell.ch);
        }
        let rows = rows.iter().map(|row| row.trim_end().to_owned()).collect();
        (rows, frame.history_size)
    }
}

/// The pieces that the output may come in: as tmux wrote it, all at once, and
/// cut wherever it happens to be cut.
fn pieces(writes: &[Vec<u8>]) -> Vec<Vec<Vec<u8>>> {
    let all = writes.concat();
    let cut = |size: usize| all.chunks(size).map(<[u8]>::to_vec).collect();
    vec![writes.to_vec(), vec![all.clone()], cut(7), cut(333)]
}

/// The rows after the connection was made anew, in whatever pieces its output
/// came.
fn reconnected(it: &Recording) -> Vec<String> {
    let mut seen: Option<Vec<String>> = None;
    for pieces in pieces(&it.after) {
        let mut tab = Tab::of(it);
        if it.size != (40, 10) {
            tab.engine.resize(it.size.0, it.size.1);
        }
        tab.connect(it.size);
        for piece in &pieces {
            tab.feed(piece);
        }
        tab.wait();
        assert_eq!(tab.titles, 2, "one for each client");
        let (screen, _) = tab.view();
        let kept = &it.kept[it.kept.len().saturating_sub(it.size.1)..];
        let last = |rows: &[String]| rows.iter().rfind(|row| !row.is_empty()).cloned();
        assert_eq!(last(&screen), last(kept), "the screen is the one tmux has");
        let rows = tab.rows();
        if let Some(seen) = &seen {
            assert_eq!(seen, &rows, "however it was cut");
        }
        seen = Some(rows);
    }
    seen.unwrap()
}

/// Where the terminal has every row that tmux has, once, and no other.
fn keeps_every_row(name: &str) {
    let it = recording(name);
    assert_eq!(reconnected(&it), it.kept, "{name}");
}

#[test]
fn a_screen_that_has_not_changed_leaves_nothing_in_the_scrollback() {
    keeps_every_row("nothing_changed");
    keeps_every_row("half_a_line");
}

#[test]
fn rows_that_were_added_meanwhile_move_the_old_ones_up() {
    keeps_every_row("rows_added");
}

#[test]
fn output_that_goes_on_is_neither_lost_nor_there_twice() {
    keeps_every_row("output_goes_on");
}

#[test]
fn a_terminal_of_another_size_has_every_row_once() {
    let it = recording("another_size");
    let rows = reconnected(&it);
    // The two wrap a long row anew in ways of their own.
    assert_eq!(rows[..2].concat(), it.kept[..2].concat());
    assert_eq!(rows[2..], it.kept[2..]);
}

#[test]
fn over_and_over_again_is_the_same_as_once() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    let (_, history) = tab.view();
    for _ in 0..5 {
        tab.connect(it.size);
        for write in &it.after {
            tab.feed(write);
        }
        tab.wait();
        assert_eq!(tab.view().1, history);
    }
    assert_eq!(tab.rows(), it.kept);
}

#[test]
fn where_rows_may_be_missing_the_old_screen_is_there_once_and_a_line_below_it() {
    let it = recording("more_than_a_screen");
    let rows = reconnected(&it);
    let line = rows.iter().position(|row| row.starts_with("Output may"));
    let line = line.unwrap_or_else(|| panic!("{rows:#?}"));
    assert_eq!(rows[line], "Output may be missing here.");
    // The last row of them was the prompt, and nothing was typed there yet.
    assert_eq!(rows[..line - 1], it.kept[..line - 1], "as it was");
    let new = &it.kept[it.kept.len() - 10..];
    assert_eq!(rows[line + 1..], *new, "and the screen of now");
}

#[test]
fn a_full_screen_program_draws_over_its_own_screen() {
    let it = recording("full_screen_program");
    let rows = reconnected(&it);
    let (above, screen) = rows.split_at(rows.len() - 10);
    assert_eq!(*screen, it.kept[it.kept.len() - 10..]);
    let before = Tab::of(&it).rows();
    assert_eq!(*above, before[..above.len()], "what was above it stays");
}

#[test]
fn the_picture_of_a_program_that_has_ended_goes() {
    let it = recording("program_ended");
    let rows = reconnected(&it);
    assert!(!rows.iter().any(|row| row.starts_with("note")), "{rows:#?}");
    assert_eq!(rows[rows.len() - 10..], it.kept[it.kept.len() - 10..]);
}

#[test]
fn the_screen_from_before_a_full_screen_program_is_above_it() {
    let it = recording("program_began");
    let rows = reconnected(&it);
    let before = Tab::of(&it).rows();
    assert_eq!(rows[..before.len()], before);
    assert_eq!(rows[before.len()], "Output may be missing here.");
    assert_eq!(rows.len(), before.len() + 11);
}

// ── While the output is held ────────────────────────────────────────────────

/// Halfway through tmux's first drawing of the screen.
fn half_a_drawing(it: &Recording) -> (Vec<u8>, Vec<u8>) {
    let all = it.after.concat();
    let wanted = b"old 18";
    let at = all.windows(wanted.len()).position(|bytes| bytes == wanted);
    let (half, rest) = all.split_at(at.unwrap());
    (half.to_vec(), rest.to_vec())
}

#[test]
fn a_drawing_that_stops_for_a_moment_is_still_one() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    let (half, rest) = half_a_drawing(&it);
    let shown = tab.shown;
    tab.feed(&half);
    // Longer than output has to be quiet for elsewhere.
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(100));
        let outcome = tab.engine.flush_stale_sync();
        tab.take(outcome);
    }
    assert_eq!(tab.shown, shown, "nobody sees half of it");
    assert_eq!(tab.rows(), it.kept);
    tab.feed(&rest);
    tab.wait();
    assert_eq!(tab.rows(), it.kept);
    assert_eq!(tab.shown, shown + 1);
}

#[test]
fn what_a_program_asks_for_is_done_once() {
    let it = recording("nothing_changed");
    let mut plain = Tab::of(&it);
    let before = (plain.replies.len(), plain.titles);
    for write in &it.after {
        plain.feed(write);
    }
    plain.feed(b"\x07");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    tab.feed(b"\x07");
    assert_eq!(
        (tab.replies.len(), tab.titles, tab.bells),
        (before.0, before.1, 0)
    );
    tab.wait();
    assert!(tab.replies.len() > before.0);
    assert_eq!(tab.replies, plain.replies, "as if nothing had been held");
    assert_eq!((tab.titles, tab.bells), (plain.titles, 1));
}

#[test]
fn the_clipboard_is_asked_and_written_once() {
    use terminal_metal::Osc52Policy;
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.engine.set_osc52_policy(Osc52Policy::ReadWrite);
    tab.facts = None;
    tab.connect(it.size);
    let mut seen = (0, 0);
    let mut look = |outcome: &VtFeedOutcome| {
        seen.0 += usize::from(outcome.clipboard_store.is_some());
        seen.1 += usize::from(outcome.clipboard_read.is_some());
        seen
    };
    look(&tab.engine.feed(&it.after.concat()));
    let copied = look(&tab.engine.feed(b"\x1b]52;c;aGVsbG8=\x07"));
    assert_eq!(copied, (0, 0), "it is held");
    assert_eq!(look(&tab.engine.feed(b"\x1b]52;c;?\x07")), (0, 0));
    let mut outcome = tab.engine.pane_is(1, PaneFacts::default());
    while let Some(deadline) = tab.engine.deadline() {
        look(&outcome);
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
        outcome = tab.engine.flush_stale_sync();
    }
    // What was copied is what the program reads, and that is written first.
    let read = outcome.clipboard_read.as_ref().unwrap();
    assert_eq!(read.copied_before.as_deref(), Some("hello"));
    assert_eq!(look(&outcome), (0, 1));
}

#[test]
fn a_connection_that_is_lost_in_the_middle_of_the_drawing_leaves_the_old_screen() {
    let it = recording("nothing_changed");
    let (half, _) = half_a_drawing(&it);
    // The next connection is there before anybody has noticed.
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    tab.feed(&half);
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    tab.wait();
    assert_eq!(tab.rows(), it.kept);

    // Or it takes its time, and there is none to ask about the pane.
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    tab.facts = Some(PaneFacts {
        lost: true,
        ..PaneFacts::default()
    });
    tab.feed(&half);
    tab.wait();
    assert_eq!(tab.rows(), it.kept);
    assert_eq!(tab.titles, 1, "what was held is gone");
}

#[test]
fn the_last_words_of_a_connection_that_is_over_are_shown() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.facts = Some(PaneFacts {
        lost: true,
        ..PaneFacts::default()
    });
    tab.connect(it.size);
    tab.feed(b"sessions should be nested with care\r\n");
    tab.wait();
    let rows = tab.rows();
    assert_eq!(
        rows.last().unwrap(),
        "% sessions should be nested with care"
    );
    assert_eq!(rows[..rows.len() - 1], it.kept[..it.kept.len() - 1]);
}

#[test]
fn what_the_old_connection_left_half_sent_is_over() {
    let it = recording("nothing_changed");
    for half in [
        "\x1b[?2026h\x1b[3;1Hhalf a frame\x1b[3",
        "\x1b]0;half a title",
        "\x1b]52;c;aGFsZg",
    ] {
        let mut tab = Tab::of(&it);
        tab.feed(half.as_bytes());
        tab.connect(it.size);
        for write in &it.after {
            tab.feed(write);
        }
        tab.wait();
        assert_eq!(tab.rows(), it.kept, "{half:?}");
    }
}

#[test]
fn modes_of_the_old_connection_do_not_outlive_it() {
    let it = recording("nothing_changed");
    let mut fresh = Tab::of(&it);
    for write in &it.after {
        fresh.feed(write);
    }
    let mut tab = Tab::of(&it);
    tab.feed(b"\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[?6h\x1b[4h\x1b[3;7r\x1b[7m\x1b(0");
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    assert!(
        tab.engine.mouse_mode_active(),
        "until the new screen is there"
    );
    tab.wait();
    assert_eq!(tab.engine.mode(), fresh.engine.mode());
    assert_eq!(tab.rows(), it.kept);
}

#[test]
fn another_size_while_the_drawing_is_held_waits_for_the_drawing_of_that_size() {
    let small = recording("nothing_changed");
    let large = recording("another_size");
    let (half, rest) = half_a_drawing(&small);
    for first in [half, [half_a_drawing(&small).0, rest].concat()] {
        // Also where that ends in the middle of a sequence.
        for cut in [0, 3] {
            let first = &first[..first.len() - cut];
            let mut tab = Tab::of(&small);
            tab.connect(small.size);
            let outcome = tab.engine.feed(first);
            tab.replies.extend(outcome.pty_writes.concat());
            tab.engine.resize(50, 14);
            // tmux goes on where it was, and does not clear the screen again.
            let all = large.after.concat();
            let drawing = b"\x1b[1;14r";
            let at = all
                .windows(drawing.len())
                .rposition(|bytes| bytes == drawing);
            tab.feed(&all[at.unwrap()..]);
            tab.wait();
            let rows = tab.rows();
            assert_eq!(rows[2..], large.kept[2..], "cut {cut}: {rows:#?}");
            assert!(
                tab.engine.bracketed_paste_active(),
                "what it asked for holds"
            );
            assert!(!tab.replies.is_empty(), "and is answered");
        }
    }
}

/// What tmux sends to a client that has got another size.
fn drawing_for(it: &Recording) -> Vec<u8> {
    let all = it.after.concat();
    let region = format!("\x1b[1;{}r", it.size.1).into_bytes();
    let at = all.windows(region.len()).rposition(|bytes| bytes == region);
    all[at.unwrap()..].to_vec()
}

#[test]
fn a_drawing_for_a_larger_size_leaves_no_trace_in_a_smaller_one() {
    let small = recording("nothing_changed");
    let large = recording("another_size");
    let mut tab = Tab::of(&small);
    tab.connect(large.size);
    let _ = tab.engine.feed(&large.after.concat());
    // The view was never larger, and the host hears of that now.
    tab.engine.resize(41, 10);
    tab.engine.resize(40, 10);
    tab.feed(&drawing_for(&small));
    tab.wait();
    assert_eq!(tab.rows(), small.kept);
}

#[test]
fn a_sequence_goes_on_behind_another_size() {
    let small = recording("nothing_changed");
    let large = recording("another_size");
    let mut tab = Tab::of(&small);
    tab.feed(b"\x1b[?2004l");
    tab.connect(small.size);
    let all = small.after.concat();
    let mode = b"\x1b[?2004h";
    let at = all.windows(mode.len()).position(|bytes| bytes == mode);
    let (begun, rest) = all.split_at(at.unwrap() + 4);
    tab.feed(begun);
    tab.engine.resize(50, 14);
    tab.feed(&rest[..4]);
    tab.feed(&drawing_for(&large));
    tab.wait();
    assert!(tab.engine.bracketed_paste_active());
    assert_eq!(tab.rows()[2..], large.kept[2..]);
}

/// `count` rows of output.
fn output(count: usize) -> (String, Vec<String>) {
    let rows: Vec<String> = (1..=count).map(|it| format!("more {it}")).collect();
    (format!("\r{}\r\n% ", rows.join("\x1b[K\r\n")), rows)
}

#[test]
fn any_amount_of_output_can_follow_the_drawing() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    let (text, more) = output(3_000);
    tab.feed(&it.after.concat());
    for piece in text.as_bytes().chunks(500) {
        tab.feed(piece);
    }
    tab.wait();
    let rows = tab.rows();
    let old = it.kept.len() - 1;
    assert_eq!(rows[..old], it.kept[..old]);
    assert_eq!(rows[old..old + 3_000], more);
    assert_eq!(rows.len(), old + 3_001);
}

#[test]
fn output_of_a_connection_that_is_lost_again_stays_where_its_screen_was_whole() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    let (text, more) = output(4);
    tab.feed(text.as_bytes());
    assert_eq!(tab.rows(), it.kept, "it is held, as more may come");
    let replies = tab.replies.len();
    tab.connect(it.size);
    assert_eq!(tab.replies.len(), replies, "nobody is there to be answered");
    let old = it.kept.len() - 1;
    assert_eq!(tab.rows()[old..old + 4], more);
    let rows = [&it.kept[old - 5..old], &more[..], &["% ".into()]].concat();
    let drawing = rows.join("\x1b[K\r\n");
    tab.feed(format!("\x1b[H\x1b[2J\x1b[1;10r\x1b[H{drawing}\x1b[K").as_bytes());
    tab.wait();
    assert_eq!(tab.rows()[old..old + 4], more);
    assert_eq!(tab.rows().len(), old + 5);
}

#[test]
fn another_size_that_nothing_is_drawn_for_hides_no_output() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    if tab.engine.deadline().is_some() {
        tab.engine.resize(50, 14);
        tab.wait();
    }
    let rows = tab.rows();
    assert_eq!(rows.last().unwrap(), "%");
    assert_eq!(rows[rows.len() - 2], "old 24");
}

#[test]
fn the_screen_does_not_wait_for_an_answer_for_ever() {
    let it = recording("rows_added");
    let mut tab = Tab::of(&it);
    tab.facts = None;
    tab.connect(it.size);
    let began = Instant::now();
    for write in &it.after {
        tab.feed(write);
    }
    tab.wait();
    let took = began.elapsed();
    assert!(took < Duration::from_secs(3), "{took:?}");
    assert_eq!(tab.rows(), it.kept);
}

#[test]
fn no_more_is_held_than_there_is_room_for() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.facts = None;
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    let lines = "some output\r\n".repeat(5_000);
    let held = |tab: &Tab| tab.titles == 1;
    for _ in 0..40 {
        if !held(&tab) {
            break;
        }
        tab.feed(lines.as_bytes());
    }
    assert!(!held(&tab), "it is let go of");
}

#[test]
fn a_host_without_tmux_gets_its_new_shell_below_the_old_screen() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.facts = Some(PaneFacts {
        no_tmux: true,
        ..PaneFacts::default()
    });
    tab.connect(it.size);
    tab.feed(b"\x1b[?2004h$ ");
    tab.wait();
    let rows = tab.rows();
    let before = it.kept.len();
    assert_eq!(rows[..before], it.kept);
    assert_eq!(rows[before..], ["This is a new shell.", "$"]);
}

#[test]
fn a_view_that_is_scrolled_up_stays_at_what_is_read() {
    use alacritty_terminal::index::Side;
    let it = recording("rows_added");
    let mut tab = Tab::of(&it);
    tab.engine.scroll_display(6);
    let (seen, _) = tab.view();
    // Two rows that are still on the screen, and will have left it.
    let row = seen.iter().position(|row| row == "old 17").unwrap();
    tab.engine.start_selection(0, row, 1, Side::Left);
    tab.engine.update_selection(5, row + 1, Side::Right);
    let found = tab.engine.search("old 2", true, false);
    tab.engine.scroll_to_bottom();
    tab.engine.scroll_display(6);
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    tab.wait();
    assert_eq!(tab.rows(), it.kept);
    assert_eq!(tab.view().0, seen);
    assert_eq!(tab.engine.selected_text().unwrap(), "old 17\nold 18");
    let next = tab.engine.search("old 2", true, false);
    assert_eq!(next.total, found.total, "nothing stands there twice");
    assert_eq!(next.active_index, found.active_index - 1);
}

#[test]
fn a_selection_stays_when_tmux_draws_the_screen_once_more() {
    use alacritty_terminal::index::Side;
    for name in ["nothing_changed", "rows_added"] {
        let it = recording(name);
        let mut tab = Tab::of(&it);
        let (seen, _) = tab.view();
        let row = seen.iter().position(|row| row == "old 22").unwrap();
        tab.engine.start_selection(0, row, 1, Side::Left);
        tab.engine.update_selection(5, row + 1, Side::Right);
        tab.connect(it.size);
        tab.feed(&it.after.concat());
        tab.wait();
        let selected = |tab: &mut Tab| tab.engine.selected_text();
        assert_eq!(selected(&mut tab).as_deref(), Some("old 22\nold 23"));
        // It has its answers now.
        tab.feed(&drawing_for(&it));
        assert_eq!(
            selected(&mut tab).as_deref(),
            Some("old 22\nold 23"),
            "{name}"
        );
        // Other text in its place is not what was selected.
        tab.feed(b"\x1b[H\x1b[Jsomething else");
        assert_eq!(selected(&mut tab), None);
    }
}

#[test]
fn a_selection_whose_text_is_gone_goes_with_it() {
    use alacritty_terminal::index::Side;
    let it = recording("rows_added");
    let mut tab = Tab::of(&it);
    // The prompt: a command stands behind it now.
    tab.engine.start_selection(0, 9, 3, Side::Left);
    assert_eq!(tab.engine.selected_text().unwrap().trim_end(), "%");
    tab.connect(it.size);
    for write in &it.after {
        tab.feed(write);
    }
    tab.wait();
    assert_eq!(tab.engine.selected_text(), None);
}

#[test]
fn the_marks_of_the_shell_keep_their_place_among_the_output() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    let epoch = tab.engine.prompt_epoch();
    tab.connect(it.size);
    let epoch_then = tab.engine.prompt_epoch();
    assert!(epoch_then > epoch, "who asked before is gone");
    for write in &it.after {
        tab.feed(write);
    }
    // A frame that a program left open ends at the prompt, not before it.
    tab.feed(b"\r\n\x1b[?2026hfrom a frame\r\n");
    let outcome = tab
        .engine
        .on_shell_mark(&ShellMark::PromptStart { integration: None });
    tab.take(outcome);
    tab.feed(b"% ");
    assert_eq!(tab.engine.prompt_epoch(), epoch_then);
    tab.wait();
    assert_eq!(tab.engine.prompt_epoch(), epoch_then + 1);
    let rows = tab.rows();
    assert_eq!(rows[rows.len() - 2..], ["from a frame", "%"]);
}

#[test]
fn a_program_whose_drawing_is_the_last_of_a_connection_leaves_no_copy_of_it() {
    let it = recording("full_screen_program");
    let rows = reconnected(&it);
    let mut tab = Tab::of(&it);
    let facts = tab.facts.replace(PaneFacts {
        lost: true,
        ..PaneFacts::default()
    });
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    tab.wait();
    assert_eq!(tab.rows(), rows, "nobody is left to say what the pane does");
    tab.facts = facts;
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    tab.wait();
    assert_eq!(tab.rows(), rows);
}

#[test]
fn a_host_can_say_any_age_of_its_session() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.facts = tab.facts.map(|facts| PaneFacts {
        session_age: Some(Duration::from_secs(u64::MAX)),
        ..facts
    });
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    tab.wait();
    assert_eq!(tab.rows(), it.kept);
}

#[test]
fn marks_without_any_output_are_not_held_for_ever() {
    let it = recording("nothing_changed");
    let mut tab = Tab::of(&it);
    tab.connect(it.size);
    let outcome = tab.engine.on_shell_mark(&ShellMark::Cwd {
        host: String::new(),
        path: "/srv".into(),
        verified: true,
    });
    assert!(outcome.cwd.is_none(), "it is held");
    let deadline = tab.engine.deadline().expect("and somebody looks after it");
    assert!(deadline < Instant::now() + Duration::from_secs(1));
    // So many of them that there is no room.
    let mut told = false;
    for _ in 0..1_000 {
        let outcome = tab.engine.on_shell_mark(&ShellMark::LineReport {
            body: "x".repeat(4_000),
        });
        told |= outcome.cwd.is_some();
    }
    assert!(told);
}

#[test]
fn an_answer_about_the_connection_before_says_nothing_about_this_one() {
    let it = recording("full_screen_program");
    let rows = reconnected(&it);
    let mut tab = Tab::of(&it);
    let facts = tab.facts.take();
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    assert_eq!(tab.asked, 1);
    tab.connect(it.size);
    tab.feed(&it.after.concat());
    assert_eq!(tab.asked, 2);
    // It took its time to find out that there was nobody to ask.
    let lost = PaneFacts {
        lost: true,
        ..PaneFacts::default()
    };
    let outcome = tab.engine.pane_is(1, lost);
    tab.take(outcome);
    std::thread::sleep(Duration::from_millis(60));
    let outcome = tab.engine.flush_stale_sync();
    tab.take(outcome);
    let outcome = tab.engine.pane_is(2, facts.unwrap());
    tab.take(outcome);
    tab.wait();
    assert_eq!(tab.rows(), rows);
}

/// The way through the app: the terminal is opened again under its id.
#[cfg(target_os = "macos")]
#[test]
fn a_session_that_is_opened_again_asks_about_its_pane_and_is_shown() {
    use std::sync::{Arc, Mutex};
    use terminal_metal::{NativeTerminalEvent, NativeTerminalManager};

    let it = recording("nothing_changed");
    let events = Arc::new(Mutex::new(Vec::new()));
    let told = Arc::clone(&events);
    let manager = NativeTerminalManager::new(move |event| told.lock().unwrap().push(event));
    let id = uuid::Uuid::now_v7();
    manager.create_session(id, 40, 10, Default::default());
    for write in &it.before {
        manager.feed_output(id, write);
    }
    let asked = || {
        let events = events.lock().unwrap();
        let asks = |event: &&NativeTerminalEvent| {
            matches!(event, NativeTerminalEvent::AsksAboutPane { .. })
        };
        events.iter().filter(asks).count()
    };
    assert_eq!(asked(), 0, "nothing is held for a terminal that is new");
    let rows =
        |manager: &NativeTerminalManager| manager.recent_text(id, SCROLLBACK).lines().count();
    let before = rows(&manager);

    // The host was told a size that the view does not have any more.
    let mut connection = 0;
    for (told, resized) in [((40, 10), 0), ((41, 10), 1)] {
        events.lock().unwrap().clear();
        manager.create_session(id, told.0, told.1, Default::default());
        manager.feed_output(id, &it.after.concat());
        assert_eq!(asked(), 1);
        connection += 1;
        manager.pane_is(
            id,
            connection,
            PaneFacts {
                activity: PaneActivity::Prompt,
                session_age: Some(AGE),
                ..PaneFacts::default()
            },
        );
        // Its clock lets go of what is held, whatever comes or does not come.
        std::thread::sleep(Duration::from_millis(500));
        let events = events.lock().unwrap();
        let sizes = events.iter().filter(|event| {
            matches!(
                event,
                NativeTerminalEvent::Resize {
                    cols: 40,
                    rows: 10,
                    ..
                }
            )
        });
        assert_eq!(sizes.count(), resized);
        let replies = events
            .iter()
            .filter(|event| matches!(event, NativeTerminalEvent::Input { .. }));
        assert!(replies.count() > 0, "tmux has its answers");
        assert_eq!(rows(&manager) > before, resized == 1);
    }
    // One that closes while bytes are held.
    manager.create_session(id, 40, 10, Default::default());
    manager.feed_output(id, &it.after.concat());
    manager.dispose_session(id);
    manager.pane_is(id, connection + 1, PaneFacts::default());
    std::thread::sleep(Duration::from_millis(300));
    assert!(!manager.has_session(id));
}
