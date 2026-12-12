//! What becomes of the screen of a terminal that has lost its connection, once
//! it has its tmux session back.
//!
//! The same rule as `planResync` in `apps/ui/src/sessions/resync.ts`, which the
//! xterm.js engine goes by. The two have to agree: what is changed here is
//! changed there as well, and the tests below are the ones of
//! `apps/ui/src/sessions/__tests__/resync.test.ts`. What is there about blocks
//! (`end`, `next`, the shell's first mark) and about the output that was missed
//! (`missedLines`) is not here, because this engine has neither.
//!
//! tmux draws the whole screen for the new client, and it draws over the old
//! one. So the two screens are compared first. Where the new one shows the old
//! one moved up, the terminal is scrolled by as many rows, and no row is missing
//! or there twice. Where that is not certain, the old screen goes to the
//! scrollback as it is, and one line says that output may be missing there.
//!
//! Pure: it works on rows of text and says what to do.

use std::borrow::Cow;

/// A screen as text, without the spaces at the end of its rows.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Screen {
    pub rows: Vec<String>,
    pub cursor_row: usize,
    /// How many characters stand before the cursor in its row.
    pub cursor_col: usize,
}

/// What the pane was doing when its connection was lost, or is doing now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PaneActivity {
    Prompt,
    Running,
    /// A full-screen program.
    Tui,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, Copy)]
pub struct ResyncInput<'a> {
    pub before: &'a Screen,
    pub now: &'a Screen,
    /// What the shell's marks said last.
    pub was: PaneActivity,
    /// What the host says.
    pub is: PaneActivity,
    /// Another shell answers: the session that the pane had is gone.
    pub new_shell: bool,
    /// Its host has no tmux. Nobody draws a screen: it writes from the cursor on.
    pub undrawn: bool,
    /// The terminal has another size than the one that `now` is drawn for.
    pub resized: bool,
}

/// What the line between two screens says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Divider {
    Missed,
    NewShell,
    NoTmux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ResyncPlan {
    /// Rows that leave the top of the screen before the new one is drawn.
    pub scroll: usize,
    /// The line that stands between the two screens.
    pub divider: Option<Divider>,
    /// The row of that line, where the old screen stays in view above it.
    /// Without one the line leaves with the old screen, because a whole one is
    /// drawn next.
    pub row: Option<usize>,
}

/// The first and the last of each run of characters that Unicode calls
/// `Extended_Pictographic`, which is what the other engine asks for, as of
/// Unicode 17. Their neighbours are none: `\u{279c}` begins many a prompt, and
/// the spaces behind it count.
#[rustfmt::skip]
const PICTOGRAMS: &[(u32, u32)] = &[
    (0xa9, 0xa9), (0xae, 0xae), (0x203c, 0x203c), (0x2049, 0x2049), (0x2122, 0x2122),
    (0x2139, 0x2139), (0x2194, 0x2199), (0x21a9, 0x21aa), (0x231a, 0x231b), (0x2328, 0x2328),
    (0x23cf, 0x23cf), (0x23e9, 0x23f3), (0x23f8, 0x23fa), (0x24c2, 0x24c2), (0x25aa, 0x25ab),
    (0x25b6, 0x25b6), (0x25c0, 0x25c0), (0x25fb, 0x25fe), (0x2600, 0x2604), (0x260e, 0x260e),
    (0x2611, 0x2611), (0x2614, 0x2615), (0x2618, 0x2618), (0x261d, 0x261d), (0x2620, 0x2620),
    (0x2622, 0x2623), (0x2626, 0x2626), (0x262a, 0x262a), (0x262e, 0x262f), (0x2638, 0x263a),
    (0x2640, 0x2640), (0x2642, 0x2642), (0x2648, 0x2653), (0x265f, 0x2660), (0x2663, 0x2663),
    (0x2665, 0x2666), (0x2668, 0x2668), (0x267b, 0x267b), (0x267e, 0x267f), (0x2692, 0x2697),
    (0x2699, 0x2699), (0x269b, 0x269c), (0x26a0, 0x26a1), (0x26a7, 0x26a7), (0x26aa, 0x26ab),
    (0x26b0, 0x26b1), (0x26bd, 0x26be), (0x26c4, 0x26c5), (0x26c8, 0x26c8), (0x26ce, 0x26cf),
    (0x26d1, 0x26d1), (0x26d3, 0x26d4), (0x26e9, 0x26ea), (0x26f0, 0x26f5), (0x26f7, 0x26fa),
    (0x26fd, 0x26fd), (0x2702, 0x2702), (0x2705, 0x2705), (0x2708, 0x270d), (0x270f, 0x270f),
    (0x2712, 0x2712), (0x2714, 0x2714), (0x2716, 0x2716), (0x271d, 0x271d), (0x2721, 0x2721),
    (0x2728, 0x2728), (0x2733, 0x2734), (0x2744, 0x2744), (0x2747, 0x2747), (0x274c, 0x274c),
    (0x274e, 0x274e), (0x2753, 0x2755), (0x2757, 0x2757), (0x2763, 0x2764), (0x2795, 0x2797),
    (0x27a1, 0x27a1), (0x27b0, 0x27b0), (0x27bf, 0x27bf), (0x2934, 0x2935), (0x2b05, 0x2b07),
    (0x2b1b, 0x2b1c), (0x2b50, 0x2b50), (0x2b55, 0x2b55), (0x3030, 0x3030), (0x303d, 0x303d),
    (0x3297, 0x3297), (0x3299, 0x3299), (0x1f004, 0x1f004), (0x1f02c, 0x1f02f),
    (0x1f094, 0x1f09f), (0x1f0af, 0x1f0b0), (0x1f0c0, 0x1f0c0), (0x1f0cf, 0x1f0d0),
    (0x1f0f6, 0x1f0ff), (0x1f170, 0x1f171), (0x1f17e, 0x1f17f), (0x1f18e, 0x1f18e),
    (0x1f191, 0x1f19a), (0x1f1ae, 0x1f1e5), (0x1f201, 0x1f20f), (0x1f21a, 0x1f21a),
    (0x1f22f, 0x1f22f), (0x1f232, 0x1f23a), (0x1f23c, 0x1f23f), (0x1f249, 0x1f25f),
    (0x1f266, 0x1f321), (0x1f324, 0x1f393), (0x1f396, 0x1f397), (0x1f399, 0x1f39b),
    (0x1f39e, 0x1f3f0), (0x1f3f3, 0x1f3f5), (0x1f3f7, 0x1f3fa), (0x1f400, 0x1f4fd),
    (0x1f4ff, 0x1f53d), (0x1f549, 0x1f54e), (0x1f550, 0x1f567), (0x1f56f, 0x1f570),
    (0x1f573, 0x1f57a), (0x1f587, 0x1f587), (0x1f58a, 0x1f58d), (0x1f590, 0x1f590),
    (0x1f595, 0x1f596), (0x1f5a4, 0x1f5a5), (0x1f5a8, 0x1f5a8), (0x1f5b1, 0x1f5b2),
    (0x1f5bc, 0x1f5bc), (0x1f5c2, 0x1f5c4), (0x1f5d1, 0x1f5d3), (0x1f5dc, 0x1f5de),
    (0x1f5e1, 0x1f5e1), (0x1f5e3, 0x1f5e3), (0x1f5e8, 0x1f5e8), (0x1f5ef, 0x1f5ef),
    (0x1f5f3, 0x1f5f3), (0x1f5fa, 0x1f64f), (0x1f680, 0x1f6c5), (0x1f6cb, 0x1f6d2),
    (0x1f6d5, 0x1f6e5), (0x1f6e9, 0x1f6e9), (0x1f6eb, 0x1f6f0), (0x1f6f3, 0x1f6ff),
    (0x1f7da, 0x1f7ff), (0x1f80c, 0x1f80f), (0x1f848, 0x1f84f), (0x1f85a, 0x1f85f),
    (0x1f888, 0x1f88f), (0x1f8ae, 0x1f8af), (0x1f8bc, 0x1f8bf), (0x1f8c2, 0x1f8cf),
    (0x1f8d9, 0x1f8ff), (0x1f90c, 0x1f93a), (0x1f93c, 0x1f945), (0x1f947, 0x1f9ff),
    (0x1fa58, 0x1fa5f), (0x1fa6e, 0x1faff), (0x1fc00, 0x1fffd),
];

fn is_pictogram(ch: char) -> bool {
    let ch = ch as u32;
    let before = PICTOGRAMS.partition_point(|&(_, last)| last < ch);
    PICTOGRAMS
        .get(before)
        .is_some_and(|&(first, _)| first <= ch)
}

/// A row as it is compared. tmux and the terminal disagree about the width of
/// some signs that are put together from several: where a program prints one,
/// its row gets a space more than where tmux draws the whole row, or the sign
/// loses its last part. Such rows are the same when their text is.
fn plain(row: &str) -> Cow<'_, str> {
    if row.is_ascii() || !row.chars().any(is_pictogram) {
        return Cow::Borrowed(row);
    }
    let left_out = |ch: &char| {
        matches!(
            ch,
            ' ' | '\u{200d}' | '\u{fe0e}' | '\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}'
        )
    };
    Cow::Owned(row.chars().filter(|ch| !left_out(ch)).collect())
}

fn comparable(screen: &Screen) -> Screen {
    Screen {
        rows: screen
            .rows
            .iter()
            .map(|row| plain(row).into_owned())
            .collect(),
        ..*screen
    }
}

impl Screen {
    fn row(&self, row: usize) -> &str {
        self.rows.get(row).map_or("", String::as_str)
    }
}

/// The rows a screen fills, from the top.
pub fn filled_rows(screen: &Screen) -> usize {
    let last = screen.rows.iter().rposition(|row| !row.is_empty());
    let at_the_cursor = match screen.row(screen.cursor_row) {
        "" => 0,
        _ => screen.cursor_row + 1,
    };
    last.map_or(0, |row| row + 1).max(at_the_cursor)
}

/// The row with the cursor may be a line that is still being typed or drawn:
/// it is the same one when it goes on from what stood there.
fn goes_on(before: &Screen, now: &Screen, row: usize) -> bool {
    let typed = before.row(before.cursor_row);
    let start: String = typed.chars().take(before.cursor_col).collect();
    let start = start.trim_end();
    !start.is_empty() && now.row(row).starts_with(start)
}

/// How many rows the screen has moved up, when the new one shows the old one
/// and what came after it. None when it does not, and also when that is not
/// certain: the rows above the cursor have to be there one by one, and one of
/// them has to be a row that neither screen shows twice. The same command run
/// over and over looks the same at more than one place.
pub fn scrolled_by(before: &Screen, now: &Screen) -> Option<usize> {
    if before.rows.len() != now.rows.len() {
        return None;
    }
    let end = before.cursor_row.min(before.rows.len());
    // The rows with text that are the same, if all of them are.
    let matches = |by: usize| -> Option<Vec<&str>> {
        let old = &before.rows[by..end];
        (old == &now.rows[..end - by]).then(|| {
            let text = old.iter().filter(|row| !row.is_empty());
            text.map(String::as_str).collect()
        })
    };
    if matches(0).is_some_and(|still| still.len() > 1 || goes_on(before, now, end)) {
        return Some(0);
    }
    let once = |rows: &[String], text: &str| rows.iter().filter(|row| *row == text).count() == 1;
    (1..end).find(|&by| {
        // A row that stands at one place of each screen: no other distance fits.
        matches(by).is_some_and(|rows| {
            let mut texts = rows.iter();
            rows.len() >= 3 && texts.any(|text| once(&before.rows, text) && once(&now.rows, text))
        })
    })
}

/// Whether the two look the same, cursor and all. A screen of nothing but the
/// same row looks so however much of it a command has printed meanwhile.
fn same_screen(before: &Screen, now: &Screen, was: PaneActivity) -> bool {
    before == now && !looks_alike(before, was)
}

/// A command fills the whole screen, and not one row of it stands there only once.
fn looks_alike(screen: &Screen, was: PaneActivity) -> bool {
    if was != PaneActivity::Running || screen.cursor_row + 1 < screen.rows.len() {
        return false;
    }
    let text = || screen.rows.iter().filter(|row| !row.is_empty());
    text().all(|row| text().filter(|other| *other == row).count() > 1)
}

pub fn plan_resync(input: &ResyncInput<'_>) -> ResyncPlan {
    let ResyncInput { was, is, .. } = *input;
    let before = comparable(input.before);
    let now = comparable(input.now);
    let filled = filled_rows(&before);
    let divided = |divider| ResyncPlan {
        scroll: filled,
        divider: Some(divider),
        row: None,
    };
    if input.new_shell && input.undrawn {
        // What was on the screen can stay there. The line takes the first free
        // row, and the shell needs one below it.
        let scroll = (filled + 2).saturating_sub(before.rows.len());
        return ResyncPlan {
            scroll,
            divider: Some(Divider::NoTmux),
            row: Some(filled.saturating_sub(scroll)),
        };
    }
    if input.new_shell {
        return divided(Divider::NewShell);
    }

    if was == PaneActivity::Tui && is == PaneActivity::Tui {
        // A program redraws its own screen. Whether another one was started in
        // between, with output before it, nobody can tell from here.
        return ResyncPlan::default();
    }
    if was == PaneActivity::Tui && is == PaneActivity::Prompt {
        // Its picture goes, as it does when it ends before the user's eyes, and
        // the shell's screen comes back. Until that is full nothing has left it.
        let full = now.cursor_row + 1 == now.rows.len() || input.resized;
        return ResyncPlan {
            divider: full.then_some(Divider::Missed),
            ..ResyncPlan::default()
        };
    }

    let moved = if input.resized {
        None
    } else if same_screen(&before, &now, was) {
        Some(0)
    } else if is == PaneActivity::Tui {
        None
    } else {
        scrolled_by(&before, &now).filter(|&by| by > 0 || !looks_alike(&before, was))
    };
    moved.map_or_else(
        || divided(Divider::Missed),
        |scroll| ResyncPlan {
            scroll,
            ..ResyncPlan::default()
        },
    )
}

/// The one line between the old screen and the new one, for `cols` columns.
/// `time`: when the connection was made anew, as the user reads a clock.
pub fn divider_text(divider: Divider, cols: usize, time: &str) -> String {
    let at = format!("Reconnected {time}.");
    let lines = match divider {
        Divider::Missed => vec![
            format!("{at} Output may be missing here."),
            "Output may be missing here.".into(),
        ],
        Divider::NewShell => vec![
            format!("{at} The session was gone from the host. This is a new shell."),
            "The session was gone. This is a new shell.".into(),
            "This is a new shell.".into(),
        ],
        Divider::NoTmux => vec![
            format!("{at} This is a new shell: without tmux the host keeps no session."),
            "This is a new shell: the host has no tmux.".into(),
            "This is a new shell.".into(),
        ],
    };
    // The last column stays free: a line that fills the row would wrap.
    let room = cols.saturating_sub(1);
    let fits = lines.iter().find(|line| line.chars().count() <= room);
    let line = fits.or(lines.last());
    line.map_or_else(String::new, |line| line.chars().take(room).collect())
}

#[cfg(test)]
mod tests {
    use super::PaneActivity::{Prompt, Running, Tui, Unknown};
    use super::*;

    /// A screen of `height` rows with these, and the cursor behind the last one.
    fn screen_of<S: AsRef<str>>(rows: &[S], height: usize) -> Screen {
        let mut all: Vec<String> = rows.iter().map(|row| row.as_ref().to_owned()).collect();
        let cursor_col = all.last().unwrap().chars().count();
        let cursor_row = all.len() - 1;
        all.resize(height.max(rows.len()), String::new());
        Screen {
            rows: all,
            cursor_row,
            cursor_col,
        }
    }

    fn screen<S: AsRef<str>>(rows: &[S]) -> Screen {
        screen_of(rows, 8)
    }

    fn lines(from: i32, to: i32) -> Vec<String> {
        (from..=to).map(|number| format!("line {number}")).collect()
    }

    /// Those lines and one more row.
    fn lines_and(from: i32, to: i32, last: &str) -> Vec<String> {
        let mut rows = lines(from, to);
        rows.push(last.into());
        rows
    }

    /// The same command runs before and after, and nothing else is special.
    fn input<'a>(before: &'a Screen, now: &'a Screen) -> ResyncInput<'a> {
        ResyncInput {
            before,
            now,
            was: Running,
            is: Running,
            new_shell: false,
            undrawn: false,
            resized: false,
        }
    }

    const SAME: ResyncPlan = ResyncPlan {
        scroll: 0,
        divider: None,
        row: None,
    };

    fn missed(scroll: usize) -> ResyncPlan {
        ResyncPlan {
            scroll,
            divider: Some(Divider::Missed),
            row: None,
        }
    }

    #[test]
    fn a_screen_is_the_old_one_moved_up_only_where_every_row_of_it_says_so() {
        let before = screen(&lines_and(1, 7, ""));
        assert_eq!(scrolled_by(&before, &before), Some(0));
        let moved = screen(&lines_and(4, 10, ""));
        assert_eq!(scrolled_by(&before, &moved), Some(3));
        let other = screen(&lines_and(30, 36, ""));
        assert_eq!(scrolled_by(&before, &other), None);
        let mut changed = moved;
        changed.rows[1] = "other".into();
        assert_eq!(scrolled_by(&before, &changed), None);
        // Two rows are left of the old screen: that can be a coincidence.
        let two = screen(&lines_and(6, 12, ""));
        assert_eq!(scrolled_by(&before, &two), None);
        let taller = screen_of(&lines_and(4, 10, ""), 9);
        assert_eq!(scrolled_by(&before, &taller), None, "another height");
    }

    #[test]
    fn the_same_command_over_and_over_can_have_moved_by_any_number_of_rows() {
        let again = screen(&["% make", "ok", "% make", "ok", "% make", "ok", "% "]);
        let now = screen(&["% make", "ok", "% make", "ok", "% make", "failed", "% "]);
        assert_eq!(scrolled_by(&again, &now), None);
        // Told apart by what comes before: the rows of one place are there once.
        let once = screen(&["a", "b", "c", "% make", "ok", "% make", "ok", "% "]);
        let now = screen(&["b", "c", "% make", "ok", "% make", "ok", "% x", "y"]);
        assert_eq!(scrolled_by(&once, &now), Some(1));
    }

    #[test]
    fn a_short_screen_goes_on_from_its_prompt() {
        let before = screen(&["% "]);
        let goes_on = screen(&["% ls", "a", "% "]);
        assert_eq!(scrolled_by(&before, &goes_on), Some(0));
        let another = screen(&["$ ls", "a", "$ "]);
        assert_eq!(scrolled_by(&before, &another), None);
    }

    #[test]
    fn in_doubt_the_old_screen_goes_to_the_scrollback_as_a_whole() {
        let before = screen(&lines_and(1, 4, ""));
        let other = screen(&lines(50, 57));
        assert_eq!(plan_resync(&input(&before, &other)), missed(4));
        assert_eq!(filled_rows(&before), 4);
        assert_eq!(filled_rows(&screen(&["a", "% "])), 2);
        let resized = ResyncInput {
            resized: true,
            ..input(&before, &before)
        };
        assert_eq!(plan_resync(&resized), missed(4));
        let now = screen(&lines(1, 5));
        let tui = ResyncInput {
            is: Tui,
            ..input(&before, &now)
        };
        assert_eq!(plan_resync(&tui), missed(4));
    }

    #[test]
    fn a_screen_that_looks_just_the_same_is_the_same_one() {
        // Right below its command, and nothing printed yet.
        let silent = screen(&["% sleep 60", ""]);
        assert_eq!(plan_resync(&input(&silent, &silent)), SAME);
        // A program that nobody knew to be a full-screen one.
        let picture = screen(&lines_and(1, 7, ":"));
        let tui = |now| ResyncInput {
            is: Tui,
            ..input(&picture, now)
        };
        assert_eq!(plan_resync(&tui(&picture)), SAME);
        let moved = Screen {
            cursor_row: 2,
            cursor_col: 0,
            ..picture.clone()
        };
        assert_eq!(plan_resync(&tui(&moved)).divider, Some(Divider::Missed));
    }

    #[test]
    fn a_command_that_prints_one_row_over_and_over_may_have_printed_more_of_it() {
        let mut rows = vec!["retrying"; 7];
        rows.push("");
        let full = screen(&rows);
        let plan = plan_resync(&input(&full, &full));
        assert_eq!(plan.divider, Some(Divider::Missed));
        // As long as it has not filled the screen, nothing can have left it.
        let part = screen(&["retrying", "retrying", "retrying", ""]);
        assert_eq!(plan_resync(&input(&part, &part)).divider, None);
        // A shell that waits prints nothing.
        let prompts = screen(&["% "; 8]);
        let waits = ResyncInput {
            was: Prompt,
            is: Prompt,
            ..input(&prompts, &prompts)
        };
        assert_eq!(plan_resync(&waits).divider, None);
    }

    #[test]
    fn a_sign_that_tmux_draws_in_another_width_than_it_printed_it_is_the_same_one() {
        // As tmux 3.7 sends them: first while a program prints, then for a new
        // client.
        let before = screen(&[
            "% check",
            "\u{26a0}\u{fe0f}  two warnings \u{2764}\u{fe0f}  end",
            "\u{1f44d} skin",
            "% ",
        ]);
        let drawn = [
            "% check",
            "\u{26a0}\u{fe0f} two warnings \u{2764}\u{fe0f} end",
            "\u{1f44d}\u{1f3fd} skin",
        ];
        let divider = |rows: &[&str]| plan_resync(&input(&before, &screen(rows))).divider;
        assert_eq!(divider(&[drawn[0], drawn[1], drawn[2], "% "]), None);
        let gone = divider(&[drawn[1], drawn[2], "a", "% "]);
        assert_eq!(gone, Some(Divider::Missed));
        let other = drawn[1].replace("two", "ten");
        let changed = divider(&[drawn[0], &other, drawn[2], "% "]);
        assert_eq!(changed, Some(Divider::Missed));
    }

    #[test]
    fn a_command_that_has_ended_meanwhile_leaves_its_rows_where_they_are() {
        let before = screen(&lines_and(1, 7, ""));
        let ends = |now| ResyncInput {
            is: Prompt,
            ..input(&before, now)
        };
        let moved = screen(&lines_and(3, 9, "% "));
        let by_two = ResyncPlan { scroll: 2, ..SAME };
        assert_eq!(plan_resync(&ends(&moved)), by_two);
        let far = screen(&lines_and(90, 96, "% "));
        assert_eq!(plan_resync(&ends(&far)), missed(7));
        // Nobody knows: the command goes on.
        let unknown = ResyncInput {
            is: Unknown,
            ..input(&before, &moved)
        };
        assert_eq!(plan_resync(&unknown), by_two);
    }

    #[test]
    fn a_prompt_that_is_not_the_one_at_the_cursor_any_more_stays_on_its_row() {
        let before = screen(&["a", "b", "c", "% "]);
        let at_prompt = |now, is| ResyncInput {
            was: Prompt,
            is,
            ..input(&before, now)
        };
        let now = screen(&["a", "b", "c", "% make", "ok", "% "]);
        assert_eq!(plan_resync(&at_prompt(&now, Prompt)), SAME);
        assert_eq!(plan_resync(&at_prompt(&before, Prompt)), SAME);
        let runs = screen(&["a", "b", "c", "% make", ""]);
        assert_eq!(plan_resync(&at_prompt(&runs, Running)), SAME);
    }

    #[test]
    fn a_full_screen_program_draws_over_its_own_screen() {
        let before = screen(&["~", "~", "[No Name]"]);
        let full = screen(&lines(1, 8));
        let tui = |now, is| ResyncInput {
            was: Tui,
            is,
            ..input(&before, now)
        };
        assert_eq!(plan_resync(&tui(&full, Tui)), SAME);
        let short = screen(&["% vi", "% "]);
        assert_eq!(plan_resync(&tui(&short, Prompt)), SAME);
        let plan = plan_resync(&tui(&full, Prompt));
        assert_eq!(plan, missed(0), "what was above is not there");
    }

    #[test]
    fn another_shell_begins_below_the_old_screen_whatever_it_shows() {
        let same = screen(&["% "]);
        let anew = ResyncInput {
            was: Prompt,
            is: Prompt,
            new_shell: true,
            ..input(&same, &same)
        };
        let expected = ResyncPlan {
            scroll: 1,
            divider: Some(Divider::NewShell),
            row: None,
        };
        assert_eq!(plan_resync(&anew), expected);
    }

    #[test]
    fn a_shell_that_nobody_draws_a_screen_for_begins_below_the_rows_that_were_there() {
        let prompt = screen(&["% "]);
        let below = |before: &Screen| {
            let plan = plan_resync(&ResyncInput {
                was: Prompt,
                is: Unknown,
                new_shell: true,
                undrawn: true,
                ..input(before, &prompt)
            });
            assert_eq!(plan.divider, Some(Divider::NoTmux));
            (plan.scroll, plan.row)
        };
        assert_eq!(below(&screen(&["% make", "ok", "% ls", "a"])), (0, Some(4)));
        // The line and the prompt below it need two rows of the eight.
        for (filled, scroll, row) in [(6, 0, 6), (7, 1, 6), (8, 2, 6)] {
            assert_eq!(below(&screen(&lines(1, filled))), (scroll, Some(row)));
        }
        let (scroll, row) = below(&screen_of(&["% "], 1));
        assert!(row == Some(0) && scroll >= 1, "a terminal of one row");
    }

    #[test]
    fn the_line_between_two_screens_takes_one_row_however_narrow_it_is() {
        let kinds = [Divider::Missed, Divider::NewShell, Divider::NoTmux];
        for kind in kinds {
            for cols in 2..120 {
                let text = divider_text(kind, cols, "2:02 PM");
                let length = text.chars().count();
                assert!(
                    length < cols && length > 0,
                    "{kind:?} in {cols} columns: {text}"
                );
            }
        }
        let [missed, gone, bare] = kinds.map(|kind| divider_text(kind, 100, "2:02 PM"));
        assert_eq!(missed, "Reconnected 2:02 PM. Output may be missing here.");
        assert_eq!(
            gone,
            "Reconnected 2:02 PM. The session was gone from the host. This is a new shell."
        );
        assert_eq!(
            bare,
            "Reconnected 2:02 PM. This is a new shell: without tmux the host keeps no session."
        );
    }

    #[test]
    fn the_spaces_of_a_row_count_but_for_one_with_a_pictogram() {
        let typed = |row: &str| Screen {
            cursor_col: 7,
            ..screen(&[row])
        };
        // A line that a shell has filled up behind the cursor, and that went on
        // in another way.
        let before = typed("\u{279c}  ~ git status");
        let now = screen(&["\u{279c}  ~ git diff"]);
        assert_eq!(plan_resync(&input(&before, &now)), SAME);
        let before = screen(&["\u{2610} a b", "% "]);
        let now = screen(&["\u{2610} ab", "% "]);
        assert_eq!(plan_resync(&input(&before, &now)), missed(2));
    }

    #[test]
    fn what_counts_as_a_pictogram() {
        for sign in ['\u{a9}', '\u{26a0}', '\u{2764}', '\u{1f44d}', '\u{1f9d1}'] {
            assert!(is_pictogram(sign), "{sign:?}");
        }
        // Digits, letters, box drawing and the signs of a prompt are none.
        for sign in [
            '1', '#', 'é', '日', '│', '─', '█', '❯', '\u{e0b0}', '→', '●', '\u{279c}', '\u{2610}',
        ] {
            assert!(!is_pictogram(sign), "{sign:?}");
        }
    }
}
