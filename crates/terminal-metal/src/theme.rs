//! The colors of a terminal. The themes live in `apps/ui/src/terminal/theme`;
//! the UI sends the one in use as a [`NativePalette`].

use alacritty_terminal::vte::ansi::NamedColor;
use serde::{Deserialize, Serialize};

use crate::text_colors::Rgb8;

/// Linear/sRGB floating-point RGBA color in `[0.0, 1.0]`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

/// Each byte as a share of 255. A frame asks for tens of thousands.
static SHARES: [f32; 256] = {
    let mut shares = [0.0; 256];
    let mut byte = 0;
    while byte < 256 {
        shares[byte] = byte as f32 / 255.0;
        byte += 1;
    }
    shares
};

impl Rgba {
    pub const fn from_u8(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self {
            r: SHARES[r as usize],
            g: SHARES[g as usize],
            b: SHARES[b as usize],
            a: SHARES[a as usize],
        }
    }

    pub const fn from_rgb(r: u8, g: u8, b: u8) -> Self {
        Self::from_u8(r, g, b, 255)
    }

    pub const fn to_array(self) -> [f32; 4] {
        [self.r, self.g, self.b, self.a]
    }

    /// An opaque color written `#rrggbb`, and nothing else.
    pub fn from_hex(hex: &str) -> Option<Self> {
        let digits = hex.strip_prefix('#')?;
        if digits.len() != 6 || !digits.bytes().all(|digit| digit.is_ascii_hexdigit()) {
            return None;
        }
        let [_, r, g, b] = u32::from_str_radix(digits, 16).ok()?.to_be_bytes();
        Some(Self::from_rgb(r, g, b))
    }

    /// Its red, green and blue, whatever its opacity.
    pub fn to_rgb8(self) -> Rgb8 {
        [self.r, self.g, self.b].map(|channel| (channel.clamp(0.0, 1.0) * 255.0).round() as u8)
    }
}

/// Which text is held to a least contrast.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Contrast {
    /// Text in the ANSI colors and the default color, on the theme's own
    /// backgrounds and on the ANSI colors.
    Named,
    /// All text.
    All,
    /// None: every color is drawn as it was asked for.
    Off,
}

/// Everything a terminal is drawn in.
#[derive(Debug, Clone, PartialEq)]
pub struct TerminalPalette {
    pub background: Rgba,
    pub foreground: Rgba,
    pub cursor: Rgba,
    /// The character under a block cursor.
    pub cursor_text: Rgba,
    /// Behind selected text, with and without the keyboard.
    pub selection_bg: Rgba,
    pub selection_inactive_bg: Rgba,
    /// Behind a find match, and behind the one the user is on.
    pub search_match_bg: Rgba,
    pub search_active_bg: Rgba,
    pub scrollbar_thumb: Rgba,
    /// Sixteen colors: 0 to 7 normal, 8 to 15 bright. As fills they are used
    /// as they are.
    pub ansi: [Rgba; 16],
    /// The sixteen as text: a theme's own ink where an ANSI color is meant as
    /// a fill, the same color otherwise.
    pub ansi_text: [Rgba; 16],
    /// The share of its color that dim text keeps on its background.
    pub dim: f64,
    pub contrast: Contrast,
    /// The ratio `contrast` asks for.
    pub minimum_contrast: f64,
}

/// A palette as the UI sends it: what `currentPalette()` in
/// `apps/ui/src/terminal/theme` gives, every color as `#rrggbb`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePalette {
    pub background: String,
    pub foreground: String,
    pub cursor: String,
    pub cursor_text: String,
    pub selection: String,
    pub selection_inactive: String,
    pub search_match: String,
    pub search_active: String,
    pub scrollbar_thumb: String,
    pub ansi: Vec<String>,
    pub ansi_text: Vec<String>,
    pub dim: f64,
    pub contrast: String,
    pub minimum_contrast: f64,
}

impl NativePalette {
    /// The palette this is, or what is wrong with it. Nothing in it is
    /// trusted: a color is `#rrggbb`, and the numbers are brought into the
    /// range they mean something in.
    pub fn resolve(&self) -> Result<TerminalPalette, String> {
        fn color(name: &str, value: &str) -> Result<Rgba, String> {
            Rgba::from_hex(value).ok_or_else(|| format!("the palette's {name} is not #rrggbb"))
        }
        fn sixteen(name: &str, values: &[String]) -> Result<[Rgba; 16], String> {
            let colors = values
                .iter()
                .map(|value| color(name, value))
                .collect::<Result<Vec<_>, _>>()?;
            <[Rgba; 16]>::try_from(colors)
                .map_err(|colors| format!("the palette's {name} has {} colors", colors.len()))
        }
        fn number(name: &str, value: f64, least: f64, most: f64) -> Result<f64, String> {
            if value.is_finite() {
                Ok(value.clamp(least, most))
            } else {
                Err(format!("the palette's {name} is not a number"))
            }
        }
        Ok(TerminalPalette {
            background: color("background", &self.background)?,
            foreground: color("foreground", &self.foreground)?,
            cursor: color("cursor", &self.cursor)?,
            cursor_text: color("cursorText", &self.cursor_text)?,
            selection_bg: color("selection", &self.selection)?,
            selection_inactive_bg: color("selectionInactive", &self.selection_inactive)?,
            search_match_bg: color("searchMatch", &self.search_match)?,
            search_active_bg: color("searchActive", &self.search_active)?,
            scrollbar_thumb: color("scrollbarThumb", &self.scrollbar_thumb)?,
            ansi: sixteen("ansi", &self.ansi)?,
            ansi_text: sixteen("ansiText", &self.ansi_text)?,
            dim: number("dim", self.dim, 0.0, 1.0)?,
            contrast: match self.contrast.as_str() {
                "named" => Contrast::Named,
                "all" => Contrast::All,
                "off" => Contrast::Off,
                _ => return Err("the palette's contrast is not one there is".into()),
            },
            minimum_contrast: number("minimumContrast", self.minimum_contrast, 1.0, 21.0)?,
        })
    }
}

/// Tethra Dark, the theme the app starts with. Every terminal is given the
/// theme in use when it is opened; this is for one that was not.
impl Default for TerminalPalette {
    fn default() -> Self {
        let rgb = |[r, g, b]: Rgb8| Rgba::from_rgb(r, g, b);
        let ansi = [
            rgb([0x1b, 0x1b, 0x1b]),
            rgb([0xe5, 0x54, 0x4b]),
            rgb([0x3f, 0xb9, 0x50]),
            rgb([0xd2, 0x99, 0x22]),
            rgb([0x3d, 0x8e, 0xf0]),
            rgb([0xc6, 0x78, 0xdd]),
            rgb([0x56, 0xb6, 0xc2]),
            rgb([0xb4, 0xb6, 0xbb]),
            rgb([0x8b, 0x8d, 0x93]),
            rgb([0xff, 0x7b, 0x72]),
            rgb([0x56, 0xd3, 0x64]),
            rgb([0xe3, 0xb3, 0x41]),
            rgb([0x5a, 0xa0, 0xf5]),
            rgb([0xd2, 0xa8, 0xff]),
            rgb([0x76, 0xe3, 0xea]),
            rgb([0xed, 0xed, 0xee]),
        ];
        let mut ansi_text = ansi;
        // Black is a fill in this theme: as text it has a gray of its own.
        ansi_text[0] = rgb([0x7a, 0x7c, 0x82]);
        Self {
            background: rgb([0x0d, 0x0d, 0x0d]),
            foreground: rgb([0xed, 0xed, 0xee]),
            cursor: rgb([0x3d, 0x8e, 0xf0]),
            cursor_text: rgb([0x0d, 0x0d, 0x0d]),
            selection_bg: rgb([0x2c, 0x4a, 0x75]),
            selection_inactive_bg: rgb([0x1e, 0x2f, 0x46]),
            search_match_bg: rgb([0x43, 0x34, 0x13]),
            search_active_bg: rgb([0x70, 0x53, 0x18]),
            scrollbar_thumb: rgb([0x3f, 0x40, 0x46]),
            ansi,
            ansi_text,
            dim: 0.5,
            contrast: Contrast::Named,
            minimum_contrast: 3.0,
        }
    }
}

impl TerminalPalette {
    /// The colors a program can ask for by number, as the theme has them: 0
    /// to 255, then default text, the background and the cursor.
    pub fn numbered(&self) -> [Rgb8; NUMBERED] {
        std::array::from_fn(|index| match index {
            0..=15 => self.ansi[index].to_rgb8(),
            16..=231 => {
                // The 6 x 6 x 6 color cube of xterm.
                let cube = index - 16;
                [cube / 36, cube / 6 % 6, cube % 6].map(|level| match level {
                    0 => 0,
                    level => 55 + level as u8 * 40,
                })
            }
            // 24 steps of gray, 8 to 238.
            232..=255 => [8 + (index as u8 - 232) * 10; 3],
            FOREGROUND => self.foreground.to_rgb8(),
            BACKGROUND => self.background.to_rgb8(),
            _ => self.cursor.to_rgb8(),
        })
    }
}

/// The numbers the core gives to the colors behind the 256.
pub const FOREGROUND: usize = NamedColor::Foreground as usize;
pub const BACKGROUND: usize = NamedColor::Background as usize;
pub const CURSOR: usize = NamedColor::Cursor as usize;
pub const NUMBERED: usize = CURSOR + 1;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_color_is_six_digits_and_nothing_else() {
        assert_eq!(
            Rgba::from_hex("#0dFf80").map(Rgba::to_rgb8),
            Some([13, 255, 128])
        );
        for not_one in [
            "",
            "#",
            "0d0d0d",
            "#0d0d0",
            "#0d0d0d0",
            "#0d0d0dff",
            " #0d0d0d",
            "#0d0d0d ",
            "#+d0d0d",
            "#0d0d-1",
            "#éab0",
            "#éé0d",
            "red",
            "#gggggg",
        ] {
            assert_eq!(Rgba::from_hex(not_one), None, "{not_one:?}");
        }
    }

    fn sent() -> NativePalette {
        let hex = |color: Rgba| {
            let [r, g, b] = color.to_rgb8();
            format!("#{r:02x}{g:02x}{b:02x}")
        };
        let palette = TerminalPalette::default();
        NativePalette {
            background: hex(palette.background),
            foreground: hex(palette.foreground),
            cursor: hex(palette.cursor),
            cursor_text: hex(palette.cursor_text),
            selection: hex(palette.selection_bg),
            selection_inactive: hex(palette.selection_inactive_bg),
            search_match: hex(palette.search_match_bg),
            search_active: hex(palette.search_active_bg),
            scrollbar_thumb: hex(palette.scrollbar_thumb),
            ansi: palette.ansi.map(hex).to_vec(),
            ansi_text: palette.ansi_text.map(hex).to_vec(),
            dim: palette.dim,
            contrast: "named".into(),
            minimum_contrast: palette.minimum_contrast,
        }
    }

    #[test]
    fn a_palette_is_taken_whole_or_refused() {
        assert_eq!(sent().resolve(), Ok(TerminalPalette::default()));
        type Spoil = fn(&mut NativePalette);
        let spoiled: [(&str, Spoil); 8] = [
            ("background", |sent| sent.background = "black".into()),
            ("cursorText", |sent| sent.cursor_text = "#0d0d0dff".into()),
            ("ansi", |sent| sent.ansi.truncate(15)),
            ("ansi", |sent| sent.ansi[3] = String::new()),
            ("ansiText", |sent| sent.ansi_text.push("#000000".into())),
            ("dim", |sent| sent.dim = f64::NAN),
            ("contrast", |sent| sent.contrast = "some".into()),
            ("minimumContrast", |sent| {
                sent.minimum_contrast = f64::INFINITY;
            }),
        ];
        for (name, spoil) in spoiled {
            let mut sent = sent();
            spoil(&mut sent);
            let refusal = sent.resolve().expect_err(name);
            assert!(refusal.contains(name), "{refusal}");
        }
        let far_off = NativePalette {
            dim: -2.0,
            minimum_contrast: 1e300,
            ..sent()
        };
        let held = far_off.resolve().expect("numbers are brought into range");
        assert_eq!((held.dim, held.minimum_contrast), (0.0, 21.0));
    }

    #[test]
    fn the_numbered_colors_are_those_of_xterm() {
        let numbered = TerminalPalette::default().numbered();
        assert_eq!(numbered[1], [0xe5, 0x54, 0x4b]);
        assert_eq!(numbered[16], [0, 0, 0]);
        assert_eq!(numbered[110], [135, 175, 215]);
        assert_eq!(numbered[231], [255, 255, 255]);
        assert_eq!((numbered[232], numbered[255]), ([8; 3], [238; 3]));
        assert_eq!(numbered[FOREGROUND], [0xed, 0xed, 0xee]);
        assert_eq!(numbered[BACKGROUND], [0x0d, 0x0d, 0x0d]);
        assert_eq!(numbered[CURSOR], [0x3d, 0x8e, 0xf0]);
    }
}
