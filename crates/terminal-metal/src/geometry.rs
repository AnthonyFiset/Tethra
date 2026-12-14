//! Pane and scrollbar geometry.
//!
//! Plain arithmetic with no AppKit or Metal types, so it builds and is tested
//! on every platform.

use serde::{Deserialize, Serialize};

/// Inner padding around the cell grid, in points (matches `.xterm` in the web UI).
pub const PAD_X_PT: f32 = 10.0;
pub const PAD_Y_PT: f32 = 8.0;

/// Fewest columns a pane can show. A frame that cannot hold one row of this
/// many cells is not a pane size: the pane is being removed, hidden or laid
/// out, and its grid must survive that.
pub const MIN_GRID_COLS: usize = 4;

/// Largest grid a frame can ask for, however large the frame claims to be.
pub const MAX_GRID_COLS: usize = 2048;
pub const MAX_GRID_ROWS: usize = 1024;

// Cell positions travel as `u16` and grid sizes as `u32`.
const _: () = assert!(MAX_GRID_COLS <= u16::MAX as usize);
const _: () = assert!(MAX_GRID_ROWS <= u16::MAX as usize);

/// Smallest scrollbar thumb that is still easy to see and grab, in points.
const MIN_THUMB_PT: f32 = 24.0;

/// A pane's rectangle in CSS pixels, measured from the top-left corner of the
/// window's content area. It arrives over IPC, so nothing about it is trusted.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Why a frame was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    /// A coordinate is NaN or infinite.
    NotFinite,
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFinite => {
                f.write_str("the frame has a coordinate that is not a finite number")
            }
        }
    }
}

impl TerminalRect {
    /// Refuses a rectangle with a NaN or infinite coordinate.
    pub fn check_finite(&self) -> Result<(), FrameError> {
        if [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite())
        {
            Ok(())
        } else {
            Err(FrameError::NotFinite)
        }
    }

    /// The part of this rectangle that lies inside a content area of
    /// `content_w` x `content_h`. A negative size counts as empty, and a
    /// rectangle outside the area comes back empty on its nearest edge.
    ///
    /// The result never reaches past the window, so no frame can ask for
    /// more cells than the window has room for.
    pub fn within(&self, content_w: f64, content_h: f64) -> Result<TerminalRect, FrameError> {
        self.check_finite()?;
        let (x, width) = span_within(self.x, self.width, content_w);
        let (y, height) = span_within(self.y, self.height, content_h);
        Ok(TerminalRect {
            x,
            y,
            width,
            height,
        })
    }
}

/// The part of `start .. start + length` inside `0 .. limit`, as `(start, length)`.
fn span_within(start: f64, length: f64, limit: f64) -> (f64, f64) {
    let limit = if limit.is_finite() {
        limit.max(0.0)
    } else {
        0.0
    };
    let low = start.max(0.0).min(limit);
    let high = (start + length.max(0.0)).max(low).min(limit);
    (low, high - low)
}

/// The grid of whole cells that fits a pane of `width_pt` x `height_pt`
/// points with cells of `cell_w_pt` x `cell_h_pt`, or `None` when that is
/// not a pane size: the frame cannot hold one row of `MIN_GRID_COLS` cells
/// inside the padding, or a value is not a positive finite number.
///
/// Both counts are capped, so their product and every conversion of them to
/// a narrower integer are safe whatever the frame says.
pub fn grid_for_frame(
    width_pt: f64,
    height_pt: f64,
    cell_w_pt: f32,
    cell_h_pt: f32,
) -> Option<(usize, usize)> {
    if !(width_pt.is_finite() && height_pt.is_finite())
        || !(cell_w_pt.is_finite() && cell_h_pt.is_finite())
        || cell_w_pt <= 0.0
        || cell_h_pt <= 0.0
    {
        return None;
    }
    let cols = ((width_pt as f32 - PAD_X_PT * 2.0) / cell_w_pt).floor();
    let rows = ((height_pt as f32 - PAD_Y_PT * 2.0) / cell_h_pt).floor();
    // Written as positive tests so a NaN count is refused as well.
    if !(cols >= MIN_GRID_COLS as f32 && rows >= 1.0) {
        return None;
    }
    // The counts are compared as floats first: a huge frame gives a huge or
    // infinite count, which must become the cap and not a cast gone wrong.
    let cols = if cols >= MAX_GRID_COLS as f32 {
        MAX_GRID_COLS
    } else {
        cols as usize
    };
    let rows = if rows >= MAX_GRID_ROWS as f32 {
        MAX_GRID_ROWS
    } else {
        rows as usize
    };
    Some((cols, rows))
}

/// The overlay scrollbar thumb in device pixels, measured from the top-left
/// corner of the drawable.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ThumbRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Where the scrollbar thumb is drawn, or `None` when there is none to draw:
/// the view shows the live bottom, there is no history, or the track between
/// the vertical paddings is shorter than the smallest thumb.
///
/// `pad_y` is the vertical padding in device pixels and `scale` the backing
/// scale factor.
pub fn scrollbar_thumb(
    drawable_w: f32,
    drawable_h: f32,
    pad_y: f32,
    scale: f32,
    rows: usize,
    history_size: usize,
    display_offset: usize,
) -> Option<ThumbRect> {
    if history_size == 0 || display_offset == 0 {
        return None;
    }
    if ![drawable_w, drawable_h, pad_y, scale]
        .iter()
        .all(|v| v.is_finite())
    {
        return None;
    }
    let track_h = (drawable_h - pad_y * 2.0).max(0.0);
    let min_thumb = MIN_THUMB_PT * scale;
    // A pane too short for a thumb gets none.
    if track_h >= min_thumb {
        let total_lines = history_size.saturating_add(rows) as f32;
        let thumb_h = ((rows as f32 / total_lines) * track_h)
            .max(min_thumb)
            .min(track_h);
        let above = 1.0 - (display_offset as f32 / history_size as f32);
        let thumb_w = (4.0 * scale).round().max(3.0);
        Some(ThumbRect {
            x: drawable_w - thumb_w - (3.0 * scale).round(),
            y: pad_y + above.clamp(0.0, 1.0) * (track_h - thumb_h),
            width: thumb_w,
            height: thumb_h,
        })
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The thumb rule this module replaced. Its `clamp` panics when the track
    /// is shorter than the smallest thumb, so it is only an oracle for panes
    /// where it can run.
    fn thumb_before(
        drawable_w: f32,
        drawable_h: f32,
        pad_y: f32,
        scale: f32,
        rows: usize,
        history_size: usize,
        display_offset: usize,
    ) -> ThumbRect {
        let total_lines = (history_size + rows) as f32;
        let track_h = (drawable_h - pad_y * 2.0).max(20.0);
        let thumb_h = ((rows as f32 / total_lines) * track_h).clamp(24.0 * scale, track_h);
        let frac = 1.0 - (display_offset as f32 / history_size as f32);
        let thumb_w = (4.0 * scale).round().max(3.0);
        ThumbRect {
            x: drawable_w - thumb_w - (3.0 * scale).round(),
            y: pad_y + frac.clamp(0.0, 1.0) * (track_h - thumb_h),
            width: thumb_w,
            height: thumb_h,
        }
    }

    fn rect(x: f64, y: f64, width: f64, height: f64) -> TerminalRect {
        TerminalRect {
            x,
            y,
            width,
            height,
        }
    }

    /// The grid rule before frames had a floor: every size gave a grid, down
    /// to 2 x 1 for an empty frame.
    fn grid_before(width_pt: f64, height_pt: f64, cell_w: f32, cell_h: f32) -> (usize, usize) {
        let inner_w = (width_pt as f32 - PAD_X_PT * 2.0).max(cell_w);
        let inner_h = (height_pt as f32 - PAD_Y_PT * 2.0).max(cell_h);
        let cols = (inner_w / cell_w).floor().max(2.0) as usize;
        let rows = (inner_h / cell_h).floor().max(1.0) as usize;
        (cols, rows)
    }

    #[test]
    fn a_frame_with_a_coordinate_that_is_not_finite_is_refused() {
        let good = rect(224.0, 68.0, 608.0, 717.0);
        assert_eq!(good.check_finite(), Ok(()));
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            for field in 0..4 {
                let mut frame = good;
                match field {
                    0 => frame.x = bad,
                    1 => frame.y = bad,
                    2 => frame.width = bad,
                    _ => frame.height = bad,
                }
                assert_eq!(
                    frame.check_finite(),
                    Err(FrameError::NotFinite),
                    "{frame:?}"
                );
                assert_eq!(
                    frame.within(1440.0, 900.0),
                    Err(FrameError::NotFinite),
                    "{frame:?}"
                );
            }
        }
    }

    #[test]
    fn a_frame_is_cut_to_the_window_content_area() {
        let within = |x, y, width, height| rect(x, y, width, height).within(1440.0, 900.0);
        // Inside the window: unchanged.
        assert_eq!(
            within(224.0, 68.0, 608.0, 717.0),
            Ok(rect(224.0, 68.0, 608.0, 717.0))
        );
        // Larger than the window: cut to it.
        assert_eq!(
            within(0.0, 0.0, 1e12, 1e12),
            Ok(rect(0.0, 0.0, 1440.0, 900.0))
        );
        assert_eq!(
            within(224.0, 68.0, f64::MAX, f64::MAX),
            Ok(rect(224.0, 68.0, 1216.0, 832.0))
        );
        // Partly off the top-left corner: the part that is inside.
        assert_eq!(
            within(-100.0, -50.0, 600.0, 400.0),
            Ok(rect(0.0, 0.0, 500.0, 350.0))
        );
        // Wholly outside: empty, on the nearest edge.
        assert_eq!(
            within(5000.0, 5000.0, 600.0, 400.0),
            Ok(rect(1440.0, 900.0, 0.0, 0.0))
        );
        assert_eq!(
            within(-5000.0, -5000.0, 600.0, 400.0),
            Ok(rect(0.0, 0.0, 0.0, 0.0))
        );
        // A negative size is empty.
        assert_eq!(
            within(100.0, 100.0, -600.0, -400.0),
            Ok(rect(100.0, 100.0, 0.0, 0.0))
        );
        // The largest finite numbers stay finite on the way through.
        assert_eq!(
            within(f64::MAX, f64::MAX, f64::MAX, f64::MAX),
            Ok(rect(1440.0, 900.0, 0.0, 0.0))
        );
        assert_eq!(
            within(f64::MIN, f64::MIN, f64::MAX, f64::MAX),
            Ok(rect(0.0, 0.0, 0.0, 0.0))
        );
        // A content area that is not a size holds nothing.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -900.0] {
            assert_eq!(
                rect(224.0, 68.0, 608.0, 717.0).within(bad, bad),
                Ok(rect(0.0, 0.0, 0.0, 0.0)),
                "content area {bad}"
            );
        }
    }

    #[test]
    fn a_frame_that_cannot_hold_one_row_of_four_cells_has_no_grid() {
        let (cell_w, cell_h) = (7.5f32, 17.0f32);
        // What a detached or hidden element measures.
        assert_eq!(grid_for_frame(0.0, 0.0, cell_w, cell_h), None);
        // Exactly one row of four cells inside the padding.
        let (w, h) = (20.0 + 4.0 * 7.5, 16.0 + 17.0);
        assert_eq!(grid_for_frame(w, h, cell_w, cell_h), Some((4, 1)));
        // Half a point less either way.
        assert_eq!(grid_for_frame(w - 0.5, h, cell_w, cell_h), None);
        assert_eq!(grid_for_frame(w, h - 0.5, cell_w, cell_h), None);
        // Wide but flat, tall but thin, and a negative size.
        assert_eq!(grid_for_frame(2000.0, 20.0, cell_w, cell_h), None);
        assert_eq!(grid_for_frame(40.0, 2000.0, cell_w, cell_h), None);
        assert_eq!(grid_for_frame(-600.0, -400.0, cell_w, cell_h), None);
    }

    #[test]
    fn a_real_pane_gets_the_grid_it_always_got() {
        let mut compared = 0u32;
        for (cell_w, cell_h) in [
            (7.5f32, 17.0f32),
            (7.224, 15.0),
            (6.0, 12.0),
            (8.4287, 19.5),
            (14.4, 29.0),
        ] {
            for step in 0..=4300 {
                let w = f64::from(step) * 0.7;
                let h = w * 0.618;
                let before = grid_before(w, h, cell_w, cell_h);
                match grid_for_frame(w, h, cell_w, cell_h) {
                    Some(grid) => {
                        assert_eq!(grid, before, "{w} x {h} pt, cell {cell_w} x {cell_h}");
                        compared += 1;
                    }
                    // No grid only where the old rule had hit one of its floors.
                    None => assert!(
                        before.0 < MIN_GRID_COLS || before.1 == 1,
                        "{w} x {h} pt, cell {cell_w} x {cell_h}"
                    ),
                }
            }
        }
        assert!(compared > 20_000, "compared {compared} sizes");
    }

    #[test]
    fn an_absurd_frame_gets_the_largest_grid_instead_of_an_overflow() {
        let (cell_w, cell_h) = (7.5f32, 17.0f32);
        let largest = Some((MAX_GRID_COLS, MAX_GRID_ROWS));
        for huge in [1e7, 1e12, 1e39, 1e300, f64::MAX] {
            assert_eq!(
                grid_for_frame(huge, huge, cell_w, cell_h),
                largest,
                "{huge}"
            );
        }
        // The cap starts exactly where the count reaches it.
        let width_of = |cols: f64| 20.0 + 7.5 * cols;
        assert_eq!(
            grid_for_frame(width_of(2047.0), 400.0, cell_w, cell_h),
            Some((2047, 22))
        );
        assert_eq!(
            grid_for_frame(width_of(2048.0), 400.0, cell_w, cell_h),
            Some((2048, 22))
        );
        assert_eq!(
            grid_for_frame(width_of(2049.0), 400.0, cell_w, cell_h),
            Some((2048, 22))
        );
        // Cells of almost no size cannot multiply the count either.
        for tiny in [1e-30f32, f32::MIN_POSITIVE] {
            assert_eq!(
                grid_for_frame(3000.0, 2000.0, tiny, tiny),
                largest,
                "{tiny}"
            );
        }
        // The largest grid is a few million cells, far from any overflow.
        assert_eq!(
            MAX_GRID_COLS.checked_mul(MAX_GRID_ROWS),
            Some(2_097_152usize)
        );
    }

    #[test]
    fn a_grid_needs_finite_sizes_and_positive_cells() {
        let (cell_w, cell_h) = (7.5f32, 17.0f32);
        assert_eq!(grid_for_frame(600.0, 400.0, cell_w, cell_h), Some((77, 22)));
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(grid_for_frame(bad, 400.0, cell_w, cell_h), None, "{bad}");
            assert_eq!(grid_for_frame(600.0, bad, cell_w, cell_h), None, "{bad}");
        }
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.0, -7.5] {
            assert_eq!(grid_for_frame(600.0, 400.0, bad, cell_h), None, "{bad}");
            assert_eq!(grid_for_frame(600.0, 400.0, cell_w, bad), None, "{bad}");
        }
    }

    #[test]
    fn no_thumb_at_the_live_bottom_or_without_history() {
        assert_eq!(scrollbar_thumb(1200.0, 600.0, 16.0, 2.0, 18, 100, 0), None);
        assert_eq!(scrollbar_thumb(1200.0, 600.0, 16.0, 2.0, 18, 0, 0), None);
        assert_eq!(scrollbar_thumb(1200.0, 600.0, 16.0, 2.0, 18, 0, 5), None);
        assert!(scrollbar_thumb(1200.0, 600.0, 16.0, 2.0, 18, 100, 5).is_some());
    }

    #[test]
    fn a_track_shorter_than_the_smallest_thumb_gets_none() {
        for scale in [1.0f32, 1.5, 2.0, 3.0] {
            let pad_y = (8.0 * scale).round();
            for drawable_h in 0u32..=1000 {
                let track_h = drawable_h as f32 - pad_y * 2.0;
                let thumb = scrollbar_thumb(1200.0, drawable_h as f32, pad_y, scale, 1, 500, 3);
                assert_eq!(
                    thumb.is_some(),
                    track_h >= 24.0 * scale,
                    "scale {scale}, drawable height {drawable_h} px"
                );
                if let Some(t) = thumb {
                    assert!(t.height >= 24.0 * scale && t.height <= track_h);
                    assert!(t.y >= pad_y && t.y + t.height <= pad_y + track_h + 0.01);
                }
            }
        }
    }

    #[test]
    fn a_pane_tall_enough_for_a_thumb_keeps_the_earlier_rectangle() {
        let mut compared = 0u32;
        for scale in [1.0f32, 2.0, 3.0] {
            let pad_y = (8.0 * scale).round();
            for drawable_h in 0u32..=1600 {
                if drawable_h as f32 - pad_y * 2.0 < 24.0 * scale {
                    continue;
                }
                for (rows, history, offset) in [
                    (1, 500, 3),
                    (18, 101, 3),
                    (45, 10_000, 9_999),
                    (45, 7, 7),
                    (200, 100_000, 1),
                ] {
                    let h = drawable_h as f32;
                    assert_eq!(
                        scrollbar_thumb(1200.0, h, pad_y, scale, rows, history, offset),
                        Some(thumb_before(1200.0, h, pad_y, scale, rows, history, offset)),
                        "scale {scale}, height {drawable_h} px, rows {rows}, history {history}, offset {offset}"
                    );
                    compared += 1;
                }
            }
        }
        assert!(compared > 20_000);
    }

    #[test]
    fn nonsense_input_draws_nothing_instead_of_panicking() {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(scrollbar_thumb(1200.0, bad, 16.0, 2.0, 18, 100, 3), None);
            assert_eq!(scrollbar_thumb(1200.0, 600.0, bad, 2.0, 18, 100, 3), None);
            assert_eq!(scrollbar_thumb(1200.0, 600.0, 16.0, bad, 18, 100, 3), None);
        }
    }
}
