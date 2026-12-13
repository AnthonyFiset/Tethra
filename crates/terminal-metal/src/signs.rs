//! The characters that are drawn here and by no font: box drawing, block
//! elements, the separators and marks of prompts, and the curl of an
//! underline.
//!
//! They have to touch what is drawn in the cells beside them, whatever the
//! font and the height of a row, so they are made for the cell in its own
//! pixels. The tables and the outlines are those of
//! `scripts/gen-blocks-font.py`, which makes the font that the other engine
//! draws the same characters from.
//!
//! What is straight lies on whole pixels and is given as rectangles. Curves and
//! slants have soft edges and are given as a picture of exactly the cell.

use std::ops::Range;

/// Where the lines of a cell run, in whole device pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cell {
    pub width: u32,
    pub height: u32,
    /// How thick a light line is. A heavy one is twice as thick, and a double
    /// one is two light ones with as much between them.
    pub line: u32,
    /// From the top to the baseline of text.
    pub baseline: u32,
}

/// Part of a character, from the top left corner of its cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    /// How much of the color of the text it has.
    pub share: f32,
}

#[derive(Debug)]
pub enum Sign<'a> {
    Rects(&'a [Rect]),
    /// Ask [`Signs::picture`] for it.
    Picture,
}

const NONE: u8 = 0;
const LIGHT: u8 = 1;
const HEAVY: u8 = 2;
const DOUBLE: u8 = 3;

/// The lines that leave a character: up, right, down and left.
const BOX: [(char, [u8; 4]); 109] = [
    ('\u{2500}', [0, 1, 0, 1]),
    ('\u{2501}', [0, 2, 0, 2]),
    ('\u{2502}', [1, 0, 1, 0]),
    ('\u{2503}', [2, 0, 2, 0]),
    ('\u{250c}', [0, 1, 1, 0]),
    ('\u{250d}', [0, 2, 1, 0]),
    ('\u{250e}', [0, 1, 2, 0]),
    ('\u{250f}', [0, 2, 2, 0]),
    ('\u{2510}', [0, 0, 1, 1]),
    ('\u{2511}', [0, 0, 1, 2]),
    ('\u{2512}', [0, 0, 2, 1]),
    ('\u{2513}', [0, 0, 2, 2]),
    ('\u{2514}', [1, 1, 0, 0]),
    ('\u{2515}', [1, 2, 0, 0]),
    ('\u{2516}', [2, 1, 0, 0]),
    ('\u{2517}', [2, 2, 0, 0]),
    ('\u{2518}', [1, 0, 0, 1]),
    ('\u{2519}', [1, 0, 0, 2]),
    ('\u{251a}', [2, 0, 0, 1]),
    ('\u{251b}', [2, 0, 0, 2]),
    ('\u{251c}', [1, 1, 1, 0]),
    ('\u{251d}', [1, 2, 1, 0]),
    ('\u{251e}', [2, 1, 1, 0]),
    ('\u{251f}', [1, 1, 2, 0]),
    ('\u{2520}', [2, 1, 2, 0]),
    ('\u{2521}', [2, 2, 1, 0]),
    ('\u{2522}', [1, 2, 2, 0]),
    ('\u{2523}', [2, 2, 2, 0]),
    ('\u{2524}', [1, 0, 1, 1]),
    ('\u{2525}', [1, 0, 1, 2]),
    ('\u{2526}', [2, 0, 1, 1]),
    ('\u{2527}', [1, 0, 2, 1]),
    ('\u{2528}', [2, 0, 2, 1]),
    ('\u{2529}', [2, 0, 1, 2]),
    ('\u{252a}', [1, 0, 2, 2]),
    ('\u{252b}', [2, 0, 2, 2]),
    ('\u{252c}', [0, 1, 1, 1]),
    ('\u{252d}', [0, 1, 1, 2]),
    ('\u{252e}', [0, 2, 1, 1]),
    ('\u{252f}', [0, 2, 1, 2]),
    ('\u{2530}', [0, 1, 2, 1]),
    ('\u{2531}', [0, 1, 2, 2]),
    ('\u{2532}', [0, 2, 2, 1]),
    ('\u{2533}', [0, 2, 2, 2]),
    ('\u{2534}', [1, 1, 0, 1]),
    ('\u{2535}', [1, 1, 0, 2]),
    ('\u{2536}', [1, 2, 0, 1]),
    ('\u{2537}', [1, 2, 0, 2]),
    ('\u{2538}', [2, 1, 0, 1]),
    ('\u{2539}', [2, 1, 0, 2]),
    ('\u{253a}', [2, 2, 0, 1]),
    ('\u{253b}', [2, 2, 0, 2]),
    ('\u{253c}', [1, 1, 1, 1]),
    ('\u{253d}', [1, 1, 1, 2]),
    ('\u{253e}', [1, 2, 1, 1]),
    ('\u{253f}', [1, 2, 1, 2]),
    ('\u{2540}', [2, 1, 1, 1]),
    ('\u{2541}', [1, 1, 2, 1]),
    ('\u{2542}', [2, 1, 2, 1]),
    ('\u{2543}', [2, 1, 1, 2]),
    ('\u{2544}', [2, 2, 1, 1]),
    ('\u{2545}', [1, 1, 2, 2]),
    ('\u{2546}', [1, 2, 2, 1]),
    ('\u{2547}', [2, 2, 1, 2]),
    ('\u{2548}', [1, 2, 2, 2]),
    ('\u{2549}', [2, 1, 2, 2]),
    ('\u{254a}', [2, 2, 2, 1]),
    ('\u{254b}', [2, 2, 2, 2]),
    ('\u{2550}', [0, 3, 0, 3]),
    ('\u{2551}', [3, 0, 3, 0]),
    ('\u{2552}', [0, 3, 1, 0]),
    ('\u{2553}', [0, 1, 3, 0]),
    ('\u{2554}', [0, 3, 3, 0]),
    ('\u{2555}', [0, 0, 1, 3]),
    ('\u{2556}', [0, 0, 3, 1]),
    ('\u{2557}', [0, 0, 3, 3]),
    ('\u{2558}', [1, 3, 0, 0]),
    ('\u{2559}', [3, 1, 0, 0]),
    ('\u{255a}', [3, 3, 0, 0]),
    ('\u{255b}', [1, 0, 0, 3]),
    ('\u{255c}', [3, 0, 0, 1]),
    ('\u{255d}', [3, 0, 0, 3]),
    ('\u{255e}', [1, 3, 1, 0]),
    ('\u{255f}', [3, 1, 3, 0]),
    ('\u{2560}', [3, 3, 3, 0]),
    ('\u{2561}', [1, 0, 1, 3]),
    ('\u{2562}', [3, 0, 3, 1]),
    ('\u{2563}', [3, 0, 3, 3]),
    ('\u{2564}', [0, 3, 1, 3]),
    ('\u{2565}', [0, 1, 3, 1]),
    ('\u{2566}', [0, 3, 3, 3]),
    ('\u{2567}', [1, 3, 0, 3]),
    ('\u{2568}', [3, 1, 0, 1]),
    ('\u{2569}', [3, 3, 0, 3]),
    ('\u{256a}', [1, 3, 1, 3]),
    ('\u{256b}', [3, 1, 3, 1]),
    ('\u{256c}', [3, 3, 3, 3]),
    ('\u{2574}', [0, 0, 0, 1]),
    ('\u{2575}', [1, 0, 0, 0]),
    ('\u{2576}', [0, 1, 0, 0]),
    ('\u{2577}', [0, 0, 1, 0]),
    ('\u{2578}', [0, 0, 0, 2]),
    ('\u{2579}', [2, 0, 0, 0]),
    ('\u{257a}', [0, 2, 0, 0]),
    ('\u{257b}', [0, 0, 2, 0]),
    ('\u{257c}', [0, 2, 0, 1]),
    ('\u{257d}', [1, 0, 2, 0]),
    ('\u{257e}', [0, 1, 0, 2]),
    ('\u{257f}', [2, 0, 1, 0]),
];

/// Dashed lines: how many dashes are in a cell, how thick, whether vertical.
const DASHES: [(char, u32, u8, bool); 12] = [
    ('\u{2504}', 3, LIGHT, false),
    ('\u{2505}', 3, HEAVY, false),
    ('\u{2506}', 3, LIGHT, true),
    ('\u{2507}', 3, HEAVY, true),
    ('\u{2508}', 4, LIGHT, false),
    ('\u{2509}', 4, HEAVY, false),
    ('\u{250a}', 4, LIGHT, true),
    ('\u{250b}', 4, HEAVY, true),
    ('\u{254c}', 2, LIGHT, false),
    ('\u{254d}', 2, HEAVY, false),
    ('\u{254e}', 2, LIGHT, true),
    ('\u{254f}', 2, HEAVY, true),
];

/// Characters below this one are never drawn here.
const FIRST: char = '\u{2500}';
/// Straight characters and shades. The others are pictures.
const LINES: u32 = 0x80;
const BLOCKS: u32 = 0xa0;

/// Every character that is drawn here, made for one size of the cell.
pub struct Signs {
    cell: Cell,
    rects: Vec<Rect>,
    /// What belongs to each of the characters from [`FIRST`] on. Nothing where
    /// it is a picture.
    of: Vec<Range<usize>>,
}

impl Signs {
    pub fn new(cell: Cell) -> Self {
        let mut made = Self {
            cell,
            rects: Vec::new(),
            of: Vec::with_capacity(BLOCKS as usize),
        };
        for ch in (0..BLOCKS).filter_map(|n| char::from_u32(FIRST as u32 + n)) {
            let from = made.rects.len();
            made.make(ch);
            made.of.push(from..made.rects.len());
        }
        made
    }

    /// What to draw for `ch`, or nothing if that is for a font to say.
    #[inline]
    pub fn get(&self, ch: char) -> Option<Sign<'_>> {
        if ch < FIRST {
            return None;
        }
        if let Some(of) = self.of.get((ch as u32 - FIRST as u32) as usize) {
            return Some(match self.rects.get(of.clone()) {
                Some(rects) if !rects.is_empty() => Sign::Rects(rects),
                _ => Sign::Picture,
            });
        }
        matches!(ch, '\u{e0a0}'..='\u{e0a3}' | '\u{e0b0}'..='\u{e0b7}').then_some(Sign::Picture)
    }

    fn make(&mut self, ch: char) {
        if ch as u32 - FIRST as u32 >= LINES {
            self.block(ch);
        } else if let Some((_, arms)) = BOX.iter().find(|(of, _)| *of == ch) {
            if arms.contains(&DOUBLE) {
                self.double_lines(*arms);
            } else {
                self.lines(*arms);
            }
        } else if let Some(&(_, count, weight, vertical)) = DASHES.iter().find(|(of, ..)| *of == ch)
        {
            self.dashes(count, weight, vertical);
        }
    }

    fn rect(&mut self, x: Range<u32>, y: Range<u32>) {
        self.tint(x, y, 1.0);
    }

    fn tint(&mut self, x: Range<u32>, y: Range<u32>, share: f32) {
        if x.is_empty() || y.is_empty() {
            return;
        }
        self.rects.push(Rect {
            x: x.start as f32,
            y: y.start as f32,
            width: (x.end - x.start) as f32,
            height: (y.end - y.start) as f32,
            share,
        });
    }

    /// What a line of this weight covers across a cell that is `size` there.
    /// Each lies around the middle. Where they cannot all lie evenly around it
    /// the heavy and the double one still have the light one within them, and
    /// so a line can go on from one weight into another.
    fn band(&self, size: u32, weight: u8) -> Range<u32> {
        let line = self.cell.line;
        let around = |thick: u32| {
            let from = (size.saturating_sub(thick)).div_ceil(2);
            from..(from + thick).min(size)
        };
        match weight {
            NONE => size / 2..size / 2,
            LIGHT => around(line),
            HEAVY => around(line * 2),
            _ => {
                let light = around(line);
                light.start.saturating_sub(line)..(light.end + line).min(size)
            }
        }
    }

    /// Light and heavy lines that meet in the middle. Each goes on to the far
    /// side of the thickest one that crosses it, so that a corner is filled.
    fn lines(&mut self, arms: [u8; 4]) {
        let [up, right, down, left] = arms;
        let (width, height) = (self.cell.width, self.cell.height);
        let column = |weight| self.band(width, weight);
        let row = |weight| self.band(height, weight);
        let across = column(up.max(down));
        let along = row(left.max(right));
        let mut parts = Vec::with_capacity(4);
        if up == down && up != NONE {
            parts.push((column(up), 0..height));
        } else {
            if up != NONE {
                parts.push((column(up), 0..along.end));
            }
            if down != NONE {
                parts.push((column(down), along.start..height));
            }
        }
        if left == right && left != NONE {
            parts.push((0..width, row(left)));
        } else {
            if left != NONE {
                parts.push((0..across.end, row(left)));
            }
            if right != NONE {
                parts.push((across.start..width, row(right)));
            }
        }
        for (x, y) in parts {
            self.rect(x, y);
        }
    }

    /// A character with a double line in it, alone or with light ones.
    ///
    /// The cell is divided into five columns and five rows. The middle three
    /// are one light line wide each, so a double line fills the first and the
    /// third of them and leaves the second empty: it is the border of a band
    /// three wide. Where bands meet, the border of what they cover together is
    /// what a double corner or crossing looks like.
    fn double_lines(&mut self, arms: [u8; 4]) {
        let [up, right, down, left] = arms;
        let vertical = up == DOUBLE || down == DOUBLE;
        let horizontal = left == DOUBLE || right == DOUBLE;

        // A band that ends in this cell ends at the far side of the band it
        // meets, or else in the middle, where the light line it meets closes
        // it.
        let mut band = [[false; 5]; 5];
        let mut cover = |columns: Range<usize>, rows: Range<usize>| {
            for row in &mut band[rows] {
                row[columns.clone()].fill(true);
            }
        };
        if right == DOUBLE {
            let from = if left == DOUBLE || vertical { 1 } else { 2 };
            cover(from..5, 1..4);
        }
        if left == DOUBLE {
            let to = if right == DOUBLE || vertical { 4 } else { 3 };
            cover(0..to, 1..4);
        }
        if up == DOUBLE {
            let to = if down == DOUBLE || horizontal { 4 } else { 3 };
            cover(1..4, 0..to);
        }
        if down == DOUBLE {
            let from = if up == DOUBLE || horizontal { 1 } else { 2 };
            cover(1..4, from..5);
        }
        // A band goes on beyond the cell's edge.
        let covered = |row: usize, column: usize| band[row.clamp(1, 5) - 1][column.clamp(1, 5) - 1];
        let mut filled = [[false; 5]; 5];
        for (row, squares) in filled.iter_mut().enumerate() {
            for (column, square) in squares.iter_mut().enumerate() {
                // Both count from one here, so that zero is outside.
                let around = (row..row + 3).all(|r| (column..column + 3).all(|c| covered(r, c)));
                *square = covered(row + 1, column + 1) && !around;
            }
        }

        // What a light line fills of the middle column or row. One that leaves
        // through both sides crosses everything. One that leaves through a
        // single side stops where it meets a double line that passes by, or
        // goes on to the far side of one that ends here.
        let light = |at_start: bool, at_end: bool, passes: bool, ends: bool| {
            let length = match (passes, ends) {
                (true, _) => 1,
                (_, true) => 4,
                _ => 3,
            };
            match (at_start, at_end) {
                (true, true) => 0..5,
                (true, false) => 0..length,
                (false, true) => 5 - length..5,
                (false, false) => 0..0,
            }
        };
        let passes = left == DOUBLE && right == DOUBLE;
        for row in light(up == LIGHT, down == LIGHT, passes, horizontal) {
            filled[row][2] = true;
        }
        let passes = up == DOUBLE && down == DOUBLE;
        for column in light(left == LIGHT, right == LIGHT, passes, vertical) {
            filled[2][column] = true;
        }
        self.squares(filled);
    }

    /// The squares of five columns and rows, put together to few rectangles.
    fn squares(&mut self, mut filled: [[bool; 5]; 5]) {
        let edges = |size: u32| {
            let (light, double) = (self.band(size, LIGHT), self.band(size, DOUBLE));
            [0, double.start, light.start, light.end, double.end, size]
        };
        let (xs, ys) = (edges(self.cell.width), edges(self.cell.height));
        for row in 0..5 {
            let mut column = 0;
            while column < 5 {
                if !filled[row][column] {
                    column += 1;
                    continue;
                }
                let from = column;
                while column < 5 && filled[row][column] {
                    column += 1;
                }
                let mut below = row + 1;
                while below < 5 && filled[below][from..column].iter().all(|&on| on) {
                    filled[below][from..column].fill(false);
                    below += 1;
                }
                self.rect(xs[from]..xs[column], ys[row]..ys[below]);
            }
        }
    }

    /// Each dash has a gap before and behind it, half as long as those between
    /// two dashes, so that they go on unchanged in the next cell.
    fn dashes(&mut self, count: u32, weight: u8, vertical: bool) {
        let (along, across) = if vertical {
            (self.cell.height, self.cell.width)
        } else {
            (self.cell.width, self.cell.height)
        };
        // A very small cell has no room for all of them.
        let count = count.min(along / 2).max(1);
        // Two fifths of it are gaps, and one that can be divided if there is
        // room for it.
        let least = if along >= count * 3 { 2 } else { 1 };
        let gap = ((along * 4 + count * 5) / (count * 10)).max(least);
        let ink = along.saturating_sub(count * gap);
        let thick = self.band(across, weight);
        for n in 0..count {
            let before = gap.div_ceil(2) + n * gap;
            let dash = before + ink * n / count..before + ink * (n + 1) / count;
            if vertical {
                self.rect(thick.clone(), dash);
            } else {
                self.rect(dash, thick.clone());
            }
        }
    }

    fn block(&mut self, ch: char) {
        let (w, h) = (self.cell.width, self.cell.height);
        let eighths = |size: u32, n: u32| ((size * n + 4) / 8).max(1);
        let n = ch as u32 & 0xf;
        let (middle, half) = (eighths(w, 4), eighths(h, 4));
        match ch {
            '\u{2580}' => self.rect(0..w, 0..half),
            '\u{2584}' => self.rect(0..w, half..h),
            '\u{2581}'..='\u{2588}' => self.rect(0..w, h - eighths(h, n)..h),
            '\u{2589}'..='\u{258f}' => self.rect(0..eighths(w, 16 - n), 0..h),
            '\u{2590}' => self.rect(middle..w, 0..h),
            '\u{2591}'..='\u{2593}' => self.tint(0..w, 0..h, n as f32 * 0.25),
            '\u{2594}' => self.rect(0..w, 0..eighths(h, 1)),
            '\u{2595}' => self.rect(w - eighths(w, 1)..w, 0..h),
            _ => {
                // Upper left, upper right, lower left and lower right.
                let quarters = match ch {
                    '\u{2596}' => [false, false, true, false],
                    '\u{2597}' => [false, false, false, true],
                    '\u{2598}' => [true, false, false, false],
                    '\u{2599}' => [true, false, true, true],
                    '\u{259a}' => [true, false, false, true],
                    '\u{259b}' => [true, true, true, false],
                    '\u{259c}' => [true, true, false, true],
                    '\u{259d}' => [false, true, false, false],
                    '\u{259e}' => [false, true, true, false],
                    _ => [false, true, true, true],
                };
                let places = [
                    (0..middle, 0..half),
                    (middle..w, 0..half),
                    (0..middle, half..h),
                    (middle..w, half..h),
                ];
                for (_, (x, y)) in quarters.iter().zip(places).filter(|(on, _)| **on) {
                    self.rect(x, y);
                }
            }
        }
    }

    /// How much of each pixel of the cell the character covers, row by row
    /// from the top.
    pub fn picture(&self, ch: char) -> Vec<u8> {
        let Cell { width, height, .. } = self.cell;
        let (w, h) = (width as f32, height as f32);
        let line = self.cell.line as f32;
        match ch {
            '\u{256d}'..='\u{2570}' => self.corner(ch),
            '\u{2571}'..='\u{2573}' => {
                let length = w.hypot(h);
                let rising = |x: f32, y: f32| (x * h + y * w - w * h).abs() <= length * line / 2.0;
                draw(width, height, |x, y| {
                    (ch != '\u{2572}' && rising(x, y)) || (ch != '\u{2571}' && rising(w - x, y))
                })
            }
            '\u{e0b0}'..='\u{e0b7}' => {
                // Those that point left are the same seen in a mirror.
                let left = matches!(ch, '\u{e0b2}' | '\u{e0b3}' | '\u{e0b6}' | '\u{e0b7}');
                let half = h / 2.0;
                // How wide a slanted line is, measured level.
                let level = line * w.hypot(half) / half;
                let round = |x: f32, y: f32, inset: f32| {
                    ((x / (w - inset)).powi(2) + ((y - half) / (half - inset)).powi(2)) <= 1.0
                };
                draw(width, height, |x, y| {
                    let x = if left { w - x } else { x };
                    // From 0 at the top and the bottom to 1 at the point.
                    let way = 1.0 - (y - half).abs() / half;
                    match ch {
                        '\u{e0b0}' | '\u{e0b2}' => x <= w * way,
                        '\u{e0b1}' | '\u{e0b3}' => {
                            let from = (w - level) * way;
                            (from..=from + level).contains(&x)
                        }
                        '\u{e0b4}' | '\u{e0b6}' => round(x, y, 0.0),
                        _ => round(x, y, 0.0) && !round(x, y, line),
                    }
                })
            }
            _ => self.mark(ch),
        }
    }

    /// A light line that turns a corner in a quarter circle.
    fn corner(&self, ch: char) -> Vec<u8> {
        let right = matches!(ch, '\u{256d}' | '\u{2570}');
        let down = matches!(ch, '\u{256d}' | '\u{256e}');
        let Cell { width, height, .. } = self.cell;
        let half = self.cell.line as f32 / 2.0;
        let x0 = self.band(width, LIGHT).start as f32 + half;
        let y0 = self.band(height, LIGHT).start as f32 + half;
        // As wide as the cell allows in all four, and then straight for the
        // last pixel, which the line of the next cell goes on from.
        let room = x0.min(width as f32 - x0).min(y0).min(height as f32 - y0);
        let radius = (room - 1.0).max(half);
        draw(width, height, |x, y| {
            let along = if right { x - x0 } else { x0 - x };
            let away = if down { y - y0 } else { y0 - y };
            if along >= radius {
                away.abs() <= half
            } else if away >= radius {
                along.abs() <= half
            } else {
                ((along - radius).hypot(away - radius) - radius).abs() <= half
            }
        })
    }

    /// The marks of a prompt: branch, line number, padlock, column number. They
    /// stand on the baseline like capitals and touch nothing.
    fn mark(&self, ch: char) -> Vec<u8> {
        let Cell { width, height, .. } = self.cell;
        // A cell is 600 units wide in the outlines, and up is positive there.
        let unit = 600.0 / width as f32;
        let baseline = self.cell.baseline as f32;
        draw(width, height, |x, y| {
            let (x, y) = (x * unit, (baseline - y) * unit);
            let within = |from: f32, to: f32, at: f32| (from..=to).contains(&at);
            match ch {
                '\u{e0a0}' => {
                    let dot = |cx: f32, cy: f32| (x - cx).hypot(y - cy) <= 100.0;
                    let trunk = within(120.0, 200.0, x) && within(80.0, 640.0, y);
                    let branch = if y >= 520.0 {
                        within(400.0, 480.0, x) && y <= 640.0
                    } else if x >= 240.0 {
                        within(160.0, 240.0, (x - 240.0).hypot(y - 520.0))
                    } else {
                        x >= 160.0 && within(280.0, 360.0, y)
                    };
                    dot(160.0, 80.0) || dot(160.0, 640.0) || dot(440.0, 640.0) || trunk || branch
                }
                '\u{e0a2}' => {
                    let arch = |radius: f32| {
                        (x - 300.0).abs() <= radius
                            && y >= 360.0
                            && (y <= 460.0 || (x - 300.0).hypot(y - 460.0) <= radius)
                    };
                    (within(80.0, 520.0, x) && within(0.0, 360.0, y))
                        || (arch(180.0) && !arch(100.0))
                }
                '\u{e0a1}' | '\u{e0a3}' => {
                    let number = within(320.0, 560.0, x)
                        && within(-40.0, 320.0, y)
                        && (x <= 380.0 || x >= 500.0 || {
                            let slant = 390.0 + (320.0 - y) * 110.0 / 233.0;
                            within(slant - 70.0, slant, x)
                        });
                    let letter = if ch == '\u{e0a1}' {
                        (within(40.0, 100.0, x) && within(360.0, 720.0, y))
                            || (within(40.0, 260.0, x) && within(360.0, 420.0, y))
                    } else {
                        // Around two centres, one above the other.
                        let up = y - y.clamp(480.0, 600.0);
                        let away = (x - 160.0).hypot(up);
                        if x <= 160.0 {
                            within(60.0, 120.0, away)
                        } else {
                            x <= 260.0 && within(60.0, 120.0, up.abs())
                        }
                    };
                    letter || number
                }
                _ => false,
            }
        })
    }
}

/// The lines that leave a character: up, right, down and left. 1 is a light
/// one, 2 a heavy and 3 a double one.
#[cfg(test)]
pub fn arms_of(ch: char) -> Option<[u8; 4]> {
    BOX.iter().find(|(of, _)| *of == ch).map(|(_, arms)| *arms)
}

/// How much of each pixel is inside, from eight by eight points in it.
fn draw(width: u32, height: u32, inside: impl Fn(f32, f32) -> bool) -> Vec<u8> {
    const POINTS: u32 = 8;
    let at = |pixel: u32, n: u32| pixel as f32 + (n as f32 + 0.5) / POINTS as f32;
    let mut covered = Vec::with_capacity((width * height) as usize);
    for y in 0..height {
        for x in 0..width {
            let points = (0..POINTS * POINTS)
                .filter(|n| inside(at(x, n % POINTS), at(y, n / POINTS)))
                .count() as u32;
            covered.push((points * 255 / (POINTS * POINTS)) as u8);
        }
    }
    covered
}

/// A line in waves, one cell of it, as high as [`curl_height`] says. It goes on
/// from cell to cell.
pub fn curl(width: u32, line: u32) -> Vec<u8> {
    let height = curl_height(line);
    let (w, line) = (width as f32, line as f32);
    let waves = (w / (line * 5.0)).round().max(1.0);
    let turn = waves * std::f32::consts::TAU / w;
    let reach = (height as f32 - line) / 2.0;
    draw(width, height, |x, y| {
        let (sin, cos) = (x * turn).sin_cos();
        // Measured across the line and not straight up.
        let slope = 1.0f32.hypot(cos * turn * reach);
        (y - height as f32 / 2.0 - sin * reach).abs() <= line / 2.0 * slope
    })
}

pub fn curl_height(line: u32) -> u32 {
    line * 2
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    /// The tables that the font of the other engine is made from.
    const GENERATOR: &str = include_str!("../../../scripts/gen-blocks-font.py");

    /// The entries of the table `name` there: the character, and what is in the
    /// parentheses behind it.
    fn table(name: &str) -> Vec<(char, Vec<String>)> {
        let from = GENERATOR
            .find(&format!("\n{name} = {{"))
            .expect("the table");
        let text = &GENERATOR[from..];
        let text = &text[..text.find("\n}").expect("its end")];
        text.split("0x")
            .skip(1)
            .map(|entry| {
                let (code, values) = entry.split_once(": (").expect("an entry");
                let values = &values[..values.find(')').expect("its end")];
                let ch = char::from_u32(u32::from_str_radix(code, 16).unwrap()).unwrap();
                (ch, values.split(',').map(|v| v.trim().to_owned()).collect())
            })
            .collect()
    }

    #[test]
    fn the_tables_are_those_of_the_font() {
        let arms: Vec<_> = table("BOX");
        assert_eq!(arms.len(), BOX.len());
        for (ch, values) in arms {
            let values: Vec<u8> = values.iter().map(|v| v.parse().unwrap()).collect();
            let here = BOX.iter().find(|(of, _)| *of == ch);
            assert_eq!(
                here.map(|(_, arms)| arms.as_slice()),
                Some(&values[..]),
                "{ch}"
            );
        }
        let dashes = table("DASHES");
        assert_eq!(dashes.len(), DASHES.len());
        for (ch, values) in dashes {
            let weight = if values[1] == "T" { LIGHT } else { HEAVY };
            let there = (ch, values[0].parse().unwrap(), weight, values[2] == "True");
            assert!(DASHES.contains(&there), "{ch}");
        }
    }

    /// A cell of any size gets something for every character, and nothing that
    /// sticks out of it.
    #[test]
    fn everything_fits_into_a_cell_of_any_size() {
        for (width, height, line) in (4..40)
            .flat_map(|w| (8..60).step_by(3).map(move |h| (w, h)))
            .flat_map(|(w, h)| (1..=3).map(move |line| (w, h, line)))
            .filter(|(w, _, line)| w / 4 >= *line)
        {
            let signs = Signs::new(Cell {
                width,
                height,
                line,
                baseline: height * 3 / 4,
            });
            for ch in '\u{2500}'..='\u{259f}' {
                let Some(Sign::Rects(rects)) = signs.get(ch) else {
                    assert!(matches!(ch, '\u{256d}'..='\u{2573}'), "{ch} is drawn");
                    continue;
                };
                for rect in rects {
                    assert!(
                        rect.x + rect.width <= width as f32
                            && rect.y + rect.height <= height as f32
                            && rect.width * rect.height > 0.0,
                        "{ch} in {width}x{height}: {rect:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_other_characters_are_left_to_the_fonts() {
        let signs = Signs::new(Cell {
            width: 8,
            height: 17,
            line: 1,
            baseline: 13,
        });
        for ch in "a\u{24ff}\u{25a0}\u{e09f}\u{e0a4}\u{e0af}\u{e0b8}\u{f115}\u{10ffff}".chars() {
            assert!(signs.get(ch).is_none(), "{ch:?}");
        }
    }
}
