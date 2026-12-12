//! Which color a character is drawn in, so that it can be read on what is
//! behind it.
//!
//! This is `apps/ui/src/terminal/theme/textColours.ts` and the arithmetic of
//! `color.ts` beside it, step for step: the same theme gives the same colors
//! in both engines. `tests/fixtures/text_colors.json` holds what that code
//! answers for every theme, and a test here asks this one the same.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::LazyLock;

use crate::theme::{Contrast, TerminalPalette};

/// An opaque sRGB color.
pub type Rgb8 = [u8; 3];

/// The contrast that text in a neutral color goes on to once it has to move,
/// and the most that default text is held to on a highlight.
const FULL_CONTRAST: f64 = 4.5;

/// The least contrast of dim text, unless the same text at full strength is
/// hard to read itself: it then keeps this share of that contrast.
const DIM_CONTRAST: f64 = 3.0;
const DIM_CONTRAST_SHARE: f64 = 0.7;

/// Below this, the way to black or to white is too short to end in text that
/// stands out.
const ROOM: f64 = 4.5;

/// The [`Glyph::ink`] of the theme's default text color. 0 to 15 are the ANSI
/// colors.
pub const DEFAULT_INK: u8 = 16;

/// The [`Glyph::ink`] of default text in reverse video on an ANSI color: the
/// background as a text color.
pub const BACKGROUND_INK: u8 = 17;

/// How many colors are kept before they are worked out again: a gradient of
/// 24-bit colors has no end.
const REMEMBERED: usize = 4096;

/// The inks without a hue: black, white, their bright kin and the theme's own
/// two.
fn is_neutral(ink: u8) -> bool {
    matches!(ink, 0 | 7 | 8 | 15 | DEFAULT_INK | BACKGROUND_INK)
}

/// Lines, blocks and separators. Those are fills, not text: beside a cell of
/// the same color they have to keep it.
pub fn is_shape(ch: char) -> bool {
    matches!(ch, '\u{2500}'..='\u{259f}' | '\u{e0a4}'..='\u{e0d6}')
}

/// The light each value of a channel gives, with the constants of xterm.js.
/// A frame of 24-bit colors asks a hundred thousand times.
static LIGHT: LazyLock<[f64; 256]> = LazyLock::new(|| {
    std::array::from_fn(|channel| {
        let s = channel as f64 / 255.0;
        if s <= 0.03928 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    })
});

/// Relative luminance as WCAG 2 defines it.
fn luminance(color: Rgb8) -> f64 {
    let [r, g, b] = color.map(|channel| LIGHT[usize::from(channel)]);
    r * 0.2126 + g * 0.7152 + b * 0.0722
}

fn ratio_of(a: f64, b: f64) -> f64 {
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

/// WCAG contrast ratio of two colors: 1 (the same) to 21 (black on white).
pub fn contrast_ratio(a: Rgb8, b: Rgb8) -> f64 {
    ratio_of(luminance(a), luminance(b))
}

/// `over` laid over `under` at the given share (0 to 1).
fn mix(over: Rgb8, under: Rgb8, share: f64) -> Rgb8 {
    std::array::from_fn(|i| {
        let channel = f64::from(over[i]) * share + f64::from(under[i]) * (1.0 - share);
        channel.round() as u8
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Towards {
    Black,
    White,
}

/// Steps `color` a tenth of the way to black or to white until it has `ratio`
/// against `back`, or is there.
fn step(towards: Towards, back: Rgb8, color: Rgb8, ratio: f64) -> Rgb8 {
    let back = luminance(back);
    let tenth = |left: u8| (f64::from(left) * 0.1).ceil() as u8;
    let mut color = color;
    while ratio_of(luminance(color), back) < ratio {
        let before = color;
        color = color.map(|channel| match towards {
            Towards::Black => channel - tenth(channel),
            Towards::White => channel + tenth(255 - channel),
        });
        if color == before {
            break;
        }
    }
    color
}

/// `color`, moved away from `back` until the two have at least `ratio`
/// contrast, as xterm.js does it. When that direction runs out the other one
/// is tried and the better of the two results kept.
fn ensure_contrast(back: Rgb8, color: Rgb8, ratio: f64) -> Rgb8 {
    let (first, second) = if luminance(color) < luminance(back) {
        (Towards::Black, Towards::White)
    } else {
        (Towards::White, Towards::Black)
    };
    let a = step(first, back, color, ratio);
    let of_a = contrast_ratio(back, a);
    if of_a >= ratio {
        return a;
    }
    let b = step(second, back, color, ratio);
    if of_a > contrast_ratio(back, b) { a } else { b }
}

/// `ink` as text on a fill that is a color of its own: `ink` itself where the
/// two have `ratio`, moved away from the fill until they have `aim` otherwise.
/// It turns back where the way ahead is short.
fn ink_on_fill(fill: Rgb8, ink: Rgb8, ratio: f64, aim: f64) -> Rgb8 {
    if contrast_ratio(fill, ink) >= ratio {
        return ink;
    }
    let to_black = contrast_ratio(fill, [0; 3]);
    let to_white = contrast_ratio(fill, [255; 3]);
    let darker = luminance(ink) < luminance(fill);
    let ahead = if darker { to_black } else { to_white };
    let dark = if ahead >= ROOM {
        darker
    } else {
        to_black > to_white
    };
    let towards = if dark { Towards::Black } else { Towards::White };
    step(towards, fill, ink, aim)
}

/// What is known about a character.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Glyph {
    /// The color it is in.
    pub color: Rgb8,
    /// Which of the theme's inks that is. None for any other color.
    pub ink: Option<u8>,
    /// What it is drawn on.
    pub back: Rgb8,
    /// Which of the sixteen ANSI colors that is, where a program named one as
    /// the background.
    pub on: Option<u8>,
    pub dim: bool,
    /// See [`is_shape`].
    pub shape: bool,
}

impl Glyph {
    /// Whether its color can be another one than it is in.
    fn may_move(&self, contrast: Contrast) -> bool {
        self.dim || self.ink.is_some() || contrast == Contrast::All
    }

    fn key(&self) -> u64 {
        let bits = |color: Rgb8| u64::from(u32::from_be_bytes([0, color[0], color[1], color[2]]));
        // 24 bits for each color, 5 for each of the others.
        let which = |ink: Option<u8>| ink.map_or(0, |ink| u64::from(ink) + 1);
        bits(self.color)
            | bits(self.back) << 24
            | which(self.ink) << 48
            | which(self.on) << 53
            | u64::from(self.dim) << 58
            | u64::from(self.shape) << 59
    }
}

/// The colors of text in a theme.
pub struct TextColors {
    ansi_text: [Rgb8; 16],
    /// The backgrounds of the theme itself: the terminal's and the highlights.
    own: [Rgb8; 5],
    /// The contrast of the theme's default text.
    own_contrast: f64,
    dim: f64,
    contrast: Contrast,
    least: f64,
    remembered: RefCell<HashMap<u64, Rgb8>>,
}

impl TextColors {
    pub fn new(palette: &TerminalPalette) -> Self {
        let background = palette.background.to_rgb8();
        Self {
            ansi_text: palette.ansi_text.map(|color| color.to_rgb8()),
            own: [
                background,
                palette.selection_bg.to_rgb8(),
                palette.selection_inactive_bg.to_rgb8(),
                palette.search_match_bg.to_rgb8(),
                palette.search_active_bg.to_rgb8(),
            ],
            own_contrast: contrast_ratio(palette.foreground.to_rgb8(), background),
            dim: palette.dim,
            contrast: palette.contrast,
            least: palette.minimum_contrast,
            remembered: RefCell::default(),
        }
    }

    /// The color to draw `glyph` in.
    pub fn color_of(&self, glyph: &Glyph) -> Rgb8 {
        if !glyph.may_move(self.contrast) {
            return glyph.color;
        }
        let key = glyph.key();
        let mut remembered = self.remembered.borrow_mut();
        if let Some(&color) = remembered.get(&key) {
            return color;
        }
        let color = self.work_out(glyph);
        if remembered.len() >= REMEMBERED {
            remembered.clear();
        }
        remembered.insert(key, color);
        color
    }

    fn work_out(&self, glyph: &Glyph) -> Rgb8 {
        let &Glyph {
            color: asked,
            ink,
            back,
            on,
            dim,
            shape,
        } = glyph;
        // The ink on a color that a program named as the background.
        let paired = match (ink, on) {
            (Some(ink), Some(on)) if self.contrast == Contrast::Named && !shape => Some((ink, on)),
            _ => None,
        };
        let named = ink.filter(|_| on.is_none() && self.own.contains(&back));

        // The contrast to hold the glyph to. None where its color is its own
        // affair.
        let least = if shape || self.contrast == Contrast::Off {
            None
        } else if self.contrast == Contrast::All {
            Some(self.least)
        } else if let Some((ink, on)) = paired {
            // A color on itself is text that is meant not to be seen.
            (ink != on).then_some(self.least)
        } else {
            match named {
                None => None,
                // Default text is as the theme has it. On a highlight it keeps
                // that contrast, as far as text needs it.
                Some(DEFAULT_INK) => Some(FULL_CONTRAST.min(self.own_contrast)),
                Some(_) => Some(self.least),
            }
        };

        let drawn = match (least, named) {
            (Some(_), Some(ink)) => self.ansi_text.get(usize::from(ink)).copied(),
            _ => None,
        }
        .unwrap_or(asked);
        let full = match (least, paired) {
            (Some(least), Some((ink, _))) => {
                let aim = if is_neutral(ink) {
                    FULL_CONTRAST
                } else {
                    least
                };
                ink_on_fill(back, drawn, least, aim)
            }
            (Some(least), None) => ensure_contrast(back, drawn, least),
            (None, _) => drawn,
        };
        if !dim {
            return full;
        }
        let thinned = mix(full, back, self.dim);
        if least.is_none() {
            return thinned;
        }
        let least = DIM_CONTRAST.min(DIM_CONTRAST_SHARE * contrast_ratio(full, back));
        ensure_contrast(back, thinned, least)
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;
    use crate::theme::{NativePalette, Rgba};

    #[derive(Deserialize)]
    struct Recorded {
        /// Colors a program picked.
        picked: Vec<String>,
        /// A background that is none of the theme's.
        elsewhere: String,
        themes: Vec<Theme>,
    }

    #[derive(Deserialize)]
    struct Theme {
        theme: String,
        contrast: String,
        palette: NativePalette,
        /// One line per ink; what is in it says the test that writes it,
        /// `apps/ui/src/terminal/__tests__/nativePalette.test.ts`.
        text: Vec<String>,
    }

    fn rgb(hex: &str) -> Rgb8 {
        Rgba::from_hex(hex).expect("a color").to_rgb8()
    }

    /// Every theme at every contrast preference, each ink on each background.
    #[test]
    fn text_has_the_colors_the_other_engine_gives_it() {
        let recorded: Recorded =
            serde_json::from_str(include_str!("../tests/fixtures/text_colors.json"))
                .expect("the recorded colors");
        let (mut checked, mut wrong) = (0, Vec::new());
        for Theme {
            theme,
            contrast,
            palette: sent,
            text,
        } in recorded.themes
        {
            let palette = sent.resolve().expect("a palette");
            if (theme.as_str(), contrast.as_str()) == ("tethra-dark", "named") {
                assert_eq!(palette, TerminalPalette::default(), "the default theme");
            }
            let colors = TextColors::new(&palette);

            let ansi = palette.ansi.map(Rgba::to_rgb8);
            let mut inks: Vec<(Rgb8, Option<u8>)> = ansi.into_iter().zip((0..).map(Some)).collect();
            inks.push((palette.foreground.to_rgb8(), Some(DEFAULT_INK)));
            inks.push((palette.background.to_rgb8(), Some(BACKGROUND_INK)));
            inks.extend(recorded.picked.iter().map(|color| (rgb(color), None)));
            let mut backs: Vec<(Rgb8, Option<u8>)> = [
                &sent.background,
                &sent.selection,
                &sent.selection_inactive,
                &sent.search_match,
                &sent.search_active,
                &recorded.elsewhere,
            ]
            .map(|back| (rgb(back), None))
            .to_vec();
            backs.extend(ansi.into_iter().zip((0..).map(Some)));

            assert_eq!(text.len(), inks.len());
            for ((color, ink), line) in inks.into_iter().zip(&text) {
                let mut answers = line.split(' ');
                for shape in [false, true] {
                    for dim in [false, true] {
                        let on = if shape { &backs[..1] } else { &backs[..] };
                        for &(back, on) in on {
                            let glyph = Glyph {
                                color,
                                ink,
                                back,
                                on,
                                dim,
                                shape,
                            };
                            let answer = answers.next().expect("an answer for each");
                            let should_be = match answer {
                                "." => color,
                                digits => rgb(&format!("#{digits}")),
                            };
                            checked += 1;
                            // The second time it comes out of what it remembers.
                            for is in [colors.color_of(&glyph), colors.color_of(&glyph)] {
                                if is != should_be {
                                    wrong.push((
                                        theme.clone(),
                                        contrast.clone(),
                                        glyph,
                                        is,
                                        should_be,
                                    ));
                                }
                            }
                        }
                    }
                }
                assert_eq!(answers.next(), None);
            }
        }
        assert!(
            wrong.is_empty(),
            "{} of {checked}, such as {:?}",
            wrong.len(),
            wrong[0]
        );
        assert_eq!(checked, 33 * 23 * 46);
    }

    #[test]
    fn what_it_remembers_has_an_end() {
        let colors = TextColors::new(&TerminalPalette::default());
        for n in 0..10_000_u32 {
            let [_, r, g, b] = n.to_be_bytes();
            colors.color_of(&Glyph {
                color: [r, g, b],
                ink: None,
                back: [0; 3],
                on: None,
                dim: true,
                shape: false,
            });
        }
        assert!(colors.remembered.borrow().len() <= REMEMBERED);
    }
}
