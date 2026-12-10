//! Pane and scrollbar geometry.
//!
//! Plain arithmetic with no AppKit or Metal types, so it builds and is tested
//! on every platform.

/// Smallest scrollbar thumb that is still easy to see and grab, in points.
const MIN_THUMB_PT: f32 = 24.0;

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
