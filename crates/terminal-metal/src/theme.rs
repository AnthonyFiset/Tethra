//! Tethra terminal color theme & palette resolver.
//!
//! Matches `apps/ui/src/terminal/theme.ts` so the native Metal terminal surface
//! blends seamlessly with Tethra's sidebar, titlebar, and footer chrome.

use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

/// Linear/sRGB floating-point RGBA color in `[0.0, 1.0]`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

impl Rgba {
    pub const fn from_u8(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self {
            r: r as f32 / 255.0,
            g: g as f32 / 255.0,
            b: b as f32 / 255.0,
            a: a as f32 / 255.0,
        }
    }

    pub const fn from_rgb(r: u8, g: u8, b: u8) -> Self {
        Self::from_u8(r, g, b, 255)
    }

    pub const fn to_array(self) -> [f32; 4] {
        [self.r, self.g, self.b, self.a]
    }

    pub fn from_hex(hex: &str) -> Option<Self> {
        let s = hex.trim().strip_prefix('#')?;
        if s.len() != 6 {
            return None;
        }
        let r = u8::from_str_radix(&s[0..2], 16).ok()?;
        let g = u8::from_str_radix(&s[2..4], 16).ok()?;
        let b = u8::from_str_radix(&s[4..6], 16).ok()?;
        Some(Self::from_rgb(r, g, b))
    }

    pub fn dim(self) -> Self {
        Self {
            r: self.r * 0.66,
            g: self.g * 0.66,
            b: self.b * 0.66,
            a: self.a,
        }
    }

    pub fn to_rgb_u8(self) -> (u8, u8, u8) {
        (
            (self.r.clamp(0.0, 1.0) * 255.0).round() as u8,
            (self.g.clamp(0.0, 1.0) * 255.0).round() as u8,
            (self.b.clamp(0.0, 1.0) * 255.0).round() as u8,
        )
    }
}

/// Complete resolved color palette matching `themeFromAppTokens()`.
#[derive(Debug, Clone)]
pub struct TerminalPalette {
    pub background: Rgba,
    pub foreground: Rgba,
    pub cursor: Rgba,
    pub cursor_text: Rgba,
    pub selection_bg: Rgba,
    pub selection_inactive_bg: Rgba,
    pub search_match_bg: Rgba,
    pub search_active_bg: Rgba,
    pub scrollbar_thumb: Rgba,
    pub ansi: [Rgba; 16],
}

impl Default for TerminalPalette {
    fn default() -> Self {
        Self {
            background: Rgba::from_rgb(0x0d, 0x0d, 0x0d),
            foreground: Rgba::from_rgb(0xe8, 0xe8, 0xe8),
            cursor: Rgba::from_rgb(0x4c, 0x8d, 0xf6),
            cursor_text: Rgba::from_rgb(0x0d, 0x0d, 0x0d),
            selection_bg: Rgba::from_u8(0x2c, 0x4a, 0x75, 0xdd),
            selection_inactive_bg: Rgba::from_u8(0x1e, 0x2f, 0x4a, 0xbb),
            search_match_bg: Rgba::from_u8(0x2c, 0x4a, 0x75, 0xee),
            search_active_bg: Rgba::from_u8(0x3d, 0x8e, 0xf0, 0xff),
            scrollbar_thumb: Rgba::from_u8(0x3f, 0x40, 0x46, 0xc8),
            ansi: [
                // Normal 0..7
                Rgba::from_rgb(0x1b, 0x1b, 0x1b), // black
                Rgba::from_rgb(0xe5, 0x54, 0x4b), // red
                Rgba::from_rgb(0x3f, 0xb9, 0x50), // green
                Rgba::from_rgb(0xd2, 0x99, 0x22), // yellow
                Rgba::from_rgb(0x4c, 0x8d, 0xf6), // blue
                Rgba::from_rgb(0xc6, 0x78, 0xdd), // magenta
                Rgba::from_rgb(0x56, 0xb6, 0xc2), // cyan
                Rgba::from_rgb(0xa1, 0xa1, 0xa1), // white
                // Bright 8..15
                Rgba::from_rgb(0x6b, 0x6b, 0x6b), // bright black
                Rgba::from_rgb(0xff, 0x7b, 0x72), // bright red
                Rgba::from_rgb(0x56, 0xd3, 0x64), // bright green
                Rgba::from_rgb(0xe3, 0xb3, 0x41), // bright yellow
                Rgba::from_rgb(0x6b, 0xa0, 0xf8), // bright blue
                Rgba::from_rgb(0xd2, 0xa8, 0xff), // bright magenta
                Rgba::from_rgb(0x76, 0xe3, 0xea), // bright cyan
                Rgba::from_rgb(0xe8, 0xe8, 0xe8), // bright white
            ],
        }
    }
}

impl TerminalPalette {
    /// Resolve any `alacritty_terminal` color (Named / Indexed 0..255 / 24-bit RGB).
    pub fn resolve(&self, color: Color) -> Rgba {
        match color {
            Color::Spec(Rgb { r, g, b }) => Rgba::from_rgb(r, g, b),
            Color::Indexed(idx) => self.resolve_indexed(idx),
            Color::Named(named) => self.resolve_named(named),
        }
    }

    pub fn resolve_named(&self, named: NamedColor) -> Rgba {
        match named {
            NamedColor::Black => self.ansi[0],
            NamedColor::Red => self.ansi[1],
            NamedColor::Green => self.ansi[2],
            NamedColor::Yellow => self.ansi[3],
            NamedColor::Blue => self.ansi[4],
            NamedColor::Magenta => self.ansi[5],
            NamedColor::Cyan => self.ansi[6],
            NamedColor::White => self.ansi[7],
            NamedColor::BrightBlack => self.ansi[8],
            NamedColor::BrightRed => self.ansi[9],
            NamedColor::BrightGreen => self.ansi[10],
            NamedColor::BrightYellow => self.ansi[11],
            NamedColor::BrightBlue => self.ansi[12],
            NamedColor::BrightMagenta => self.ansi[13],
            NamedColor::BrightCyan => self.ansi[14],
            NamedColor::BrightWhite => self.ansi[15],
            NamedColor::Foreground | NamedColor::BrightForeground => self.foreground,
            NamedColor::Background => self.background,
            NamedColor::Cursor => self.cursor,
            NamedColor::DimBlack => self.ansi[0].dim(),
            NamedColor::DimRed => self.ansi[1].dim(),
            NamedColor::DimGreen => self.ansi[2].dim(),
            NamedColor::DimYellow => self.ansi[3].dim(),
            NamedColor::DimBlue => self.ansi[4].dim(),
            NamedColor::DimMagenta => self.ansi[5].dim(),
            NamedColor::DimCyan => self.ansi[6].dim(),
            NamedColor::DimWhite => self.ansi[7].dim(),
            NamedColor::DimForeground => self.foreground.dim(),
        }
    }

    pub fn resolve_indexed(&self, idx: u8) -> Rgba {
        match idx {
            0..=15 => self.ansi[idx as usize],
            16..=231 => {
                // Standard 6x6x6 xterm color cube.
                let v = idx - 16;
                let r = v / 36;
                let g = (v % 36) / 6;
                let b = v % 6;
                let to_u8 = |c: u8| if c == 0 { 0 } else { 55 + c * 40 };
                Rgba::from_rgb(to_u8(r), to_u8(g), to_u8(b))
            }
            232..=255 => {
                // 24-step grayscale ramp (8..238).
                let gray = 8 + (idx - 232) * 10;
                Rgba::from_rgb(gray, gray, gray)
            }
        }
    }
}
