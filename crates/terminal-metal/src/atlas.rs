//! CoreText + CoreGraphics Retina glyph rasterizer and Metal texture atlas.
//!
//! Renders crisp monospace glyphs with automatic CoreText font-cascade fallback
//! (symbols, CJK, combining diacritics, and Apple Color Emoji) into
//! two Metal textures, beside the curves and slants of [`crate::signs`]:
//! - `mono` (`R8Unorm`, 2048×2048): grayscale coverage for tinted text
//! - `color` (`BGRA8Unorm`, 1024×1024): full-color emoji glyphs
//!
//! One that is full is emptied, and grows if what is on the screen needs more
//! than half of it.

// This code runs under AppKit callbacks and inside frames, where a panic is a
// crash in someone's terminal. The lints keep panicking shortcuts out of it;
// test modules opt out.
#![deny(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::panic,
    clippy::unreachable
)]

use std::collections::HashMap;
use std::ptr::NonNull;

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::{
    CFAttributedString, CFDictionary, CFRange, CFRetained, CFString, CGPoint, CGRect, CGSize,
    kCFBooleanTrue,
};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGContext, CGImageAlphaInfo, CGImageByteOrderInfo,
};
use objc2_core_text::{
    CTFont, CTFontSymbolicTraits, CTLine, CTRun, kCTFontAttributeName,
    kCTForegroundColorFromContextAttributeName,
};
use objc2_metal::{
    MTLDevice, MTLOrigin, MTLPixelFormat, MTLRegion, MTLSize, MTLTexture, MTLTextureDescriptor,
    MTLTextureUsage,
};

use crate::fonts::{BUNDLED, Face, FontRequest, FontSet, FontSource};
use crate::signs::{self, Signs};

const MONO_ATLAS_SIZE: u32 = 2048;
const COLOR_ATLAS_SIZE: u32 = 1024;
/// How often the side of a texture can double. Four times the side is enough
/// for a 6K screen of text with no two characters alike.
const DOUBLINGS: u32 = 2;
const GLYPH_PAD: u32 = 2;
/// How many keys are kept that there is nothing to draw for, beside those on
/// the screen. They take no room in a texture, and so nothing else would ever
/// throw them out.
const MOST_EMPTY: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum GlyphKey {
    /// What is in most cells: a character and no mark over it.
    Char {
        ch: char,
        bold: bool,
        italic: bool,
        wide: bool,
    },
    /// What is in a cell with more than that.
    Text {
        text: String,
        bold: bool,
        italic: bool,
        wide: bool,
    },
    /// What is in several cells, if the font has one colored picture for it:
    /// there is nothing to draw otherwise. The picture is two cells wide.
    Joined(String),
    /// A character that [`Signs`] has a picture of.
    Sign(char),
    /// The wave of an underline, from its top.
    Curl,
}

#[derive(Debug, Clone, Copy)]
pub struct CachedGlyph {
    /// UV rect in normalized `[0, 1]` texture coordinates: `(u0, v0, u1, v1)`.
    pub uv: [f32; 4],
    /// Physical pixel size of the rasterized glyph quad.
    pub width_px: f32,
    pub height_px: f32,
    /// Offset from the cell's top-left corner in physical pixels.
    pub offset_x: f32,
    pub offset_y: f32,
    /// True if stored in the `color` texture (Apple Color Emoji), false for `mono`.
    pub is_color: bool,
    /// True if glyph is empty (e.g. space) and needs no textured quad.
    pub empty: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct CellMetrics {
    /// Physical pixels per cell.
    pub width_px: f32,
    pub height_px: f32,
    /// Logical points per cell (`px / scale`).
    pub width_pt: f32,
    pub height_pt: f32,
    pub descent_px: f32,
    pub underline_y_px: f32,
    pub underline_thickness_px: f32,
    pub strikeout_y_px: f32,
    pub scale: f32,
}

impl CellMetrics {
    fn sign_cell(&self) -> signs::Cell {
        signs::Cell {
            width: self.width_px as u32,
            height: self.height_px as u32,
            line: self.scale.round().max(1.0) as u32,
            baseline: (self.height_px - self.descent_px).max(0.0) as u32,
        }
    }
}

struct ShelfPacker {
    size: u32,
    cursor_x: u32,
    cursor_y: u32,
    row_height: u32,
}

impl ShelfPacker {
    fn new(size: u32) -> Self {
        Self {
            size,
            cursor_x: GLYPH_PAD,
            cursor_y: GLYPH_PAD,
            row_height: 0,
        }
    }

    fn alloc(&mut self, w: u32, h: u32) -> Option<(u32, u32)> {
        if w + GLYPH_PAD * 2 > self.size || h + GLYPH_PAD * 2 > self.size {
            return None;
        }
        if self.cursor_x + w + GLYPH_PAD > self.size {
            self.cursor_x = GLYPH_PAD;
            self.cursor_y += self.row_height + GLYPH_PAD;
            self.row_height = 0;
        }
        if self.cursor_y + h + GLYPH_PAD > self.size {
            return None;
        }
        let pos = (self.cursor_x, self.cursor_y);
        self.cursor_x += w + GLYPH_PAD;
        self.row_height = self.row_height.max(h);
        Some(pos)
    }
}

/// A texture with glyphs, and how much of it is in use.
pub struct Sheet {
    pub texture: Retained<ProtocolObject<dyn MTLTexture>>,
    format: MTLPixelFormat,
    packer: ShelfPacker,
    /// The side it does not grow beyond.
    pub longest_side: u32,
    /// How many glyphs are in it.
    held: usize,
    /// How many of them the frame that is being drawn has needed so far.
    used: usize,
    /// How many the frame before that needed.
    used_before: usize,
}

impl Sheet {
    fn new(
        device: &ProtocolObject<dyn MTLDevice>,
        format: MTLPixelFormat,
        side: u32,
    ) -> Result<Self, String> {
        Ok(Self {
            texture: create_atlas_texture(device, side, format)?,
            format,
            packer: ShelfPacker::new(side),
            longest_side: side << DOUBLINGS,
            held: 0,
            used: 0,
            used_before: 0,
        })
    }

    /// Whether the glyphs on the screen are what fills it. Thrown out, they
    /// would all have to be drawn again, and soon once more.
    fn is_too_small(&self) -> bool {
        self.used.max(self.used_before) * 2 > self.held
    }

    /// Goes on with an empty texture, of twice the side if it should `grow`. A
    /// frame that is still on its way to the screen keeps the old one.
    fn empty(&mut self, device: &ProtocolObject<dyn MTLDevice>, grow: bool) {
        let side = self.packer.size;
        let fresh = |side| {
            let texture = create_atlas_texture(device, side, self.format).ok()?;
            Some((texture, side))
        };
        let larger = (side * 2).min(self.longest_side);
        let got = grow.then(|| fresh(larger)).flatten();
        // With no memory for either, the old one is written over.
        if let Some((texture, side)) = got.or_else(|| fresh(side)) {
            self.texture = texture;
            self.packer.size = side;
        }
        self.packer = ShelfPacker::new(self.packer.size);
        self.held = 0;
        self.used = 0;
    }
}

struct KeptGlyph {
    glyph: CachedGlyph,
    /// The last frame it was needed for.
    frame: u64,
}

pub struct GlyphAtlas {
    device: Retained<ProtocolObject<dyn MTLDevice>>,
    pub mono: Sheet,
    pub color: Sheet,
    cache: HashMap<GlyphKey, KeptGlyph>,
    /// The number of the frame that is being drawn.
    frame: u64,
    generation: u64,
    /// How many keys in the cache have nothing to draw.
    empty: usize,
    fonts: FontSet,
    /// What is drawn without a font, for the cell as it is.
    pub signs: Signs,
    pub metrics: CellMetrics,
    request: FontRequest,
}

impl GlyphAtlas {
    pub fn new(
        device: Retained<ProtocolObject<dyn MTLDevice>>,
        request: &FontRequest,
        scale: f32,
    ) -> Result<Self, String> {
        let mono = Sheet::new(&device, MTLPixelFormat::R8Unorm, MONO_ATLAS_SIZE)?;
        let color = Sheet::new(&device, MTLPixelFormat::BGRA8Unorm, COLOR_ATLAS_SIZE)?;

        let scale = scale.max(1.0);
        let fonts = find_fonts(request, scale);
        let metrics = metrics_of(&fonts, scale);

        Ok(Self {
            device,
            mono,
            color,
            cache: HashMap::with_capacity(512),
            frame: 0,
            generation: 0,
            empty: 0,
            signs: Signs::new(metrics.sign_cell()),
            metrics,
            fonts,
            request: request.clone(),
        })
    }

    /// Reconfigure font family / size / line-height / Retina scale if changed.
    /// Returns true if cell metrics changed.
    pub fn update_font(&mut self, request: &FontRequest, scale: f32) -> bool {
        let scale = scale.max(1.0);
        if self.request == *request && (self.metrics.scale - scale).abs() < 0.01 {
            return false;
        }
        self.fonts = find_fonts(request, scale);
        self.metrics = metrics_of(&self.fonts, scale);
        self.signs = Signs::new(self.metrics.sign_cell());
        self.request = request.clone();
        self.clear_cache();
        true
    }

    /// Throws out every glyph, between two frames.
    pub fn clear_cache(&mut self) {
        self.generation += 1;
        self.cache.clear();
        self.empty = 0;
        self.mono.empty(&self.device, false);
        self.color.empty(&self.device, false);
    }

    /// The glyphs that are asked for from here on are those of one frame.
    pub fn begin_frame(&mut self) {
        self.frame += 1;
        if self.empty > MOST_EMPTY {
            // Those of the last frame stay. A screen can have more of them, and
            // would ask the font about each again in every frame.
            let last = self.frame - 1;
            self.cache
                .retain(|_, kept| !kept.glyph.empty || kept.frame == last);
            self.empty = self.cache.values().filter(|k| k.glyph.empty).count();
        }
        for sheet in [&mut self.mono, &mut self.color] {
            sheet.used_before = std::mem::take(&mut sheet.used);
        }
    }

    /// Changes whenever glyphs were thrown out. What `get_or_rasterize` said
    /// before that no longer holds.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// How often a frame can need its glyphs looked up. A second time if a
    /// texture was full of the glyphs of other frames, and a third time if those
    /// of this one do not fit either. It gets four times the room then, and it
    /// needs less than twice what there was.
    pub const MOST_PASSES: usize = 3;

    pub fn get_or_rasterize(&mut self, key: &GlyphKey) -> CachedGlyph {
        if let Some(kept) = self.cache.get_mut(key) {
            let glyph = kept.glyph;
            let seen_in = std::mem::replace(&mut kept.frame, self.frame);
            if seen_in != self.frame && !glyph.empty {
                self.sheet(glyph.is_color).used += 1;
            }
            return glyph;
        }
        let glyph = self.rasterize(key);
        self.empty += usize::from(glyph.empty);
        let frame = self.frame;
        self.cache.insert(key.clone(), KeptGlyph { glyph, frame });
        glyph
    }

    fn sheet(&mut self, is_color: bool) -> &mut Sheet {
        if is_color {
            &mut self.color
        } else {
            &mut self.mono
        }
    }

    /// Puts the picture of a glyph into its texture and returns where it is
    /// there, as parts of the side. If it has no room the others have to go.
    fn place(&mut self, is_color: bool, w: u32, h: u32, pixels: &[u8]) -> Option<[f32; 4]> {
        let (x, y) = match self.sheet(is_color).packer.alloc(w, h) {
            Some(at) => at,
            None => {
                self.generation += 1;
                self.cache
                    .retain(|_, kept| kept.glyph.empty || kept.glyph.is_color != is_color);
                let device = self.device.clone();
                let sheet = self.sheet(is_color);
                sheet.empty(&device, sheet.is_too_small());
                sheet.packer.alloc(w, h)?
            }
        };
        let sheet = self.sheet(is_color);
        sheet.held += 1;
        sheet.used += 1;
        let bytes_per_pixel = if is_color { 4 } else { 1 };
        upload_region(&sheet.texture, x, y, w, h, w * bytes_per_pixel, pixels);
        let side = sheet.packer.size as f32;
        Some([x, y, x + w, y + h].map(|at| at as f32 / side))
    }

    fn face_for(&self, bold: bool, italic: bool) -> &Face {
        match (bold, italic) {
            (false, false) => &self.fonts.regular,
            (true, false) => &self.fonts.bold,
            (false, true) => &self.fonts.italic,
            (true, true) => &self.fonts.bold_italic,
        }
    }

    fn rasterize(&mut self, key: &GlyphKey) -> CachedGlyph {
        match key {
            GlyphKey::Char {
                ch,
                bold,
                italic,
                wide,
            } => {
                let mut text = [0; 4];
                self.rasterize_text(ch.encode_utf8(&mut text), (*bold, *italic), *wide, false)
            }
            GlyphKey::Text {
                text,
                bold,
                italic,
                wide,
            } => self.rasterize_text(text, (*bold, *italic), *wide, false),
            GlyphKey::Joined(text) => self.rasterize_text(text, (false, false), true, true),
            GlyphKey::Sign(ch) => {
                let picture = self.signs.picture(*ch);
                self.place_exactly(self.metrics.height_px as u32, &picture)
            }
            GlyphKey::Curl => {
                let line = self.metrics.underline_thickness_px as u32;
                let picture = signs::curl(self.metrics.width_px as u32, line);
                self.place_exactly(signs::curl_height(line), &picture)
            }
        }
    }

    /// A picture as wide as a cell, with nothing around it.
    fn place_exactly(&mut self, height: u32, picture: &[u8]) -> CachedGlyph {
        let width = self.metrics.width_px as u32;
        let Some(uv) = self.place(false, width, height, picture) else {
            return empty_glyph();
        };
        CachedGlyph {
            uv,
            width_px: width as f32,
            height_px: height as f32,
            offset_x: 0.0,
            offset_y: 0.0,
            is_color: false,
            empty: false,
        }
    }

    fn rasterize_text(
        &mut self,
        text: &str,
        (bold, italic): (bool, bool),
        wide: bool,
        joined: bool,
    ) -> CachedGlyph {
        if text.is_empty() || text.chars().all(|c| c == ' ' || c == '\0') {
            return empty_glyph();
        }

        let face = self.face_for(bold, italic);
        let smear_px = face.smear_px;
        let cf_str = CFString::from_str(text);
        let Some(attr_str) = make_attributed_string(&cf_str, &face.font) else {
            return empty_glyph();
        };
        let line = unsafe { CTLine::with_attributed_string(&attr_str) };
        let found = look_at(&line);
        if joined && !found.one_color_picture {
            return empty_glyph();
        }

        let mut cell_w = self.metrics.width_px * if wide { 2.0 } else { 1.0 };
        if found.has_color {
            // A picture in a single cell is wider than that and stays whole.
            // Marks can make it as long as a program likes, so there is an end.
            let widest = self.metrics.width_px * 2.0;
            cell_w = cell_w.max((found.width as f32).min(widest));
        }
        let cell_h = self.metrics.height_px;
        // Generous horizontal padding so italic overhangs & wide symbols never clip.
        let pad_x = (self.metrics.width_px * 0.35).ceil();
        let pad_y = (self.metrics.height_px * 0.15).ceil();
        let bmp_w = (cell_w + pad_x * 2.0).ceil().clamp(1.0, 256.0) as u32;
        let bmp_h = (cell_h + pad_y * 2.0).ceil().clamp(1.0, 256.0) as u32;

        // Baseline in CoreGraphics (origin at bottom-left of bitmap).
        let draw_x = pad_x as f64;
        let draw_y = (pad_y + self.metrics.descent_px) as f64;

        let mut pixels = vec![0u8; (bmp_w * bmp_h * 4) as usize];
        let drawn = if found.has_color {
            rasterize_bgra(&line, bmp_w, bmp_h, draw_x, draw_y, &mut pixels)
        } else {
            rasterize_mono(&line, bmp_w, bmp_h, draw_x, draw_y, smear_px, &mut pixels)
        };
        if !drawn {
            return empty_glyph();
        }
        // A font of colored pictures also has signs without any color, such as
        // the letters of flags. They come in the white that was asked for, and
        // are text.
        let is_color = found.has_color
            && pixels
                .as_chunks::<4>()
                .0
                .iter()
                .any(|px| px.iter().any(|channel| *channel != px[0]));
        if joined && !is_color {
            return empty_glyph();
        }
        if !is_color {
            // Crisp coverage for the R8Unorm texture: white on transparent
            // black, so the largest channel has the full smoothed coverage.
            pixels = pixels
                .as_chunks::<4>()
                .0
                .iter()
                .map(|px| px.iter().copied().max().unwrap_or(0))
                .collect();
            if pixels.iter().all(|&covered| covered == 0) {
                return empty_glyph();
            }
        }
        let Some(uv) = self.place(is_color, bmp_w, bmp_h, &pixels) else {
            return empty_glyph();
        };
        CachedGlyph {
            uv,
            width_px: bmp_w as f32,
            height_px: bmp_h as f32,
            offset_x: -pad_x,
            offset_y: -pad_y,
            is_color,
            empty: false,
        }
    }
}

fn empty_glyph() -> CachedGlyph {
    CachedGlyph {
        uv: [0.0; 4],
        width_px: 0.0,
        height_px: 0.0,
        offset_x: 0.0,
        offset_y: 0.0,
        is_color: false,
        empty: true,
    }
}

fn create_atlas_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    size: u32,
    pixel_format: MTLPixelFormat,
) -> Result<Retained<ProtocolObject<dyn MTLTexture>>, String> {
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            pixel_format,
            size as usize,
            size as usize,
            false,
        )
    };
    desc.setUsage(MTLTextureUsage::ShaderRead);
    let tex = device
        .newTextureWithDescriptor(&desc)
        .ok_or_else(|| "failed to allocate Metal glyph atlas texture".to_string())?;
    let bpp = if pixel_format == MTLPixelFormat::R8Unorm {
        1
    } else {
        4
    };
    let zeros = vec![0u8; (size * size * bpp) as usize];
    upload_region(&tex, 0, 0, size, size, size * bpp, &zeros);
    Ok(tex)
}

fn upload_region(
    texture: &ProtocolObject<dyn MTLTexture>,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    bytes_per_row: u32,
    data: &[u8],
) {
    let region = MTLRegion {
        origin: MTLOrigin {
            x: x as usize,
            y: y as usize,
            z: 0,
        },
        size: MTLSize {
            width: w as usize,
            height: h as usize,
            depth: 1,
        },
    };
    let ptr = NonNull::from(data).cast::<std::ffi::c_void>();
    unsafe {
        texture.replaceRegion_mipmapLevel_withBytes_bytesPerRow(
            region,
            0,
            ptr,
            bytes_per_row as usize,
        );
    }
}

fn find_fonts(request: &FontRequest, scale: f32) -> FontSet {
    let fonts = FontSet::resolve(request, scale);
    if let FontSource::Missing(name) = &fonts.source {
        tracing::warn!("{name:?} is no fixed-width font of this computer; {BUNDLED} is used");
    }
    fonts
}

/// The cell of `fonts` and where its lines go.
fn metrics_of(fonts: &FontSet, scale: f32) -> CellMetrics {
    let (cell_w_px, cell_h_px) = (fonts.cell_w_px, fonts.cell_h_px);
    let regular = &fonts.regular.font;
    let ascent_px = cell_h_px - fonts.descent_px;
    let underline_thickness_px = (unsafe { regular.underline_thickness() as f32 })
        .max(scale)
        .round();
    let underline_pos = unsafe { regular.underline_position() as f32 };
    let lowest = (cell_h_px - underline_thickness_px).max(0.0);
    CellMetrics {
        width_px: cell_w_px,
        height_px: cell_h_px,
        width_pt: cell_w_px / scale,
        height_pt: cell_h_px / scale,
        descent_px: fonts.descent_px,
        underline_y_px: (ascent_px - underline_pos).max(ascent_px).min(lowest),
        underline_thickness_px,
        strikeout_y_px: (ascent_px * 0.62).round(),
        scale,
    }
}

fn make_attributed_string(
    text: &CFString,
    font: &CTFont,
) -> Option<CFRetained<CFAttributedString>> {
    unsafe {
        let keys: [*const std::ffi::c_void; 2] = [
            kCTFontAttributeName as *const _ as *const std::ffi::c_void,
            kCTForegroundColorFromContextAttributeName as *const _ as *const std::ffi::c_void,
        ];
        let true_val = kCFBooleanTrue?;
        let values: [*const std::ffi::c_void; 2] = [
            font as *const CTFont as *const std::ffi::c_void,
            true_val as *const _ as *const std::ffi::c_void,
        ];
        let dict = CFDictionary::new(
            None,
            keys.as_ptr() as *mut *const std::ffi::c_void,
            values.as_ptr() as *mut *const std::ffi::c_void,
            2,
            &objc2_core_foundation::kCFTypeDictionaryKeyCallBacks,
            &objc2_core_foundation::kCFTypeDictionaryValueCallBacks,
        )?;
        CFAttributedString::new(None, Some(text), Some(dict.as_opaque()))
    }
}

/// What the fonts make of a text.
struct Found {
    /// Some of it is in a font of colored pictures.
    has_color: bool,
    /// All of it is, and it is one picture.
    one_color_picture: bool,
    width: f64,
}

fn look_at(line: &CTLine) -> Found {
    let mut has_color = false;
    let mut only_color = true;
    let mut pictures = 0;
    let mut width = 0.0;
    unsafe {
        let runs = line.glyph_runs();
        for i in 0..runs.count() {
            let run_ptr = runs.value_at_index(i) as *const CTRun;
            if run_ptr.is_null() {
                continue;
            }
            let run = &*run_ptr;
            let attrs = run.attributes();
            let font_ptr = attrs.value(kCTFontAttributeName as *const _ as *const std::ffi::c_void)
                as *const CTFont;
            let in_color = !font_ptr.is_null()
                && (&*font_ptr).symbolic_traits().0 & CTFontSymbolicTraits::TraitColorGlyphs.0 != 0;
            has_color |= in_color;
            only_color &= in_color;
            let count = usize::try_from(run.glyph_count()).unwrap_or(0);
            let mut advances = vec![CGSize::ZERO; count];
            if let Some(first) = NonNull::new(advances.as_mut_ptr()) {
                run.advances(CFRange::new(0, 0), first);
            }
            width += advances.iter().map(|advance| advance.width).sum::<f64>();
            // Two people can be two glyphs, the first of which takes no room.
            pictures += advances
                .iter()
                .filter(|advance| advance.width > 0.0)
                .count();
        }
    }
    Found {
        has_color,
        one_color_picture: only_color && pictures == 1,
        width,
    }
}

fn rasterize_mono(
    line: &CTLine,
    width: u32,
    height: u32,
    draw_x: f64,
    draw_y: f64,
    smear_px: f64,
    out_bgra: &mut [u8],
) -> bool {
    unsafe {
        let Some(cs) = CGColorSpace::new_device_rgb() else {
            return false;
        };
        let bitmap_info =
            CGImageAlphaInfo::PremultipliedFirst.0 | CGImageByteOrderInfo::Order32Little.0;
        let Some(ctx) = CGBitmapContextCreate(
            out_bgra.as_mut_ptr() as *mut std::ffi::c_void,
            width as usize,
            height as usize,
            8,
            (width * 4) as usize,
            Some(&cs),
            bitmap_info,
        ) else {
            return false;
        };
        CGContext::clear_rect(
            Some(&ctx),
            CGRect::new(
                CGPoint::new(0.0, 0.0),
                CGSize::new(width as f64, height as f64),
            ),
        );
        CGContext::set_allows_antialiasing(Some(&ctx), true);
        CGContext::set_should_antialias(Some(&ctx), true);
        CGContext::set_allows_font_smoothing(Some(&ctx), false);
        CGContext::set_should_smooth_fonts(Some(&ctx), false);
        CGContext::set_allows_font_subpixel_positioning(Some(&ctx), true);
        CGContext::set_should_subpixel_position_fonts(Some(&ctx), true);
        CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
        CGContext::set_text_position(Some(&ctx), draw_x, draw_y);
        line.draw(&ctx);
        if smear_px > 0.0 {
            CGContext::set_text_position(Some(&ctx), draw_x + smear_px, draw_y);
            line.draw(&ctx);
        }
        true
    }
}

fn rasterize_bgra(
    line: &CTLine,
    width: u32,
    height: u32,
    draw_x: f64,
    draw_y: f64,
    out_bgra: &mut [u8],
) -> bool {
    unsafe {
        let Some(cs) = CGColorSpace::new_device_rgb() else {
            return false;
        };
        let bitmap_info =
            CGImageAlphaInfo::PremultipliedFirst.0 | CGImageByteOrderInfo::Order32Little.0;
        let Some(ctx) = CGBitmapContextCreate(
            out_bgra.as_mut_ptr() as *mut std::ffi::c_void,
            width as usize,
            height as usize,
            8,
            (width * 4) as usize,
            Some(&cs),
            bitmap_info,
        ) else {
            return false;
        };
        CGContext::clear_rect(
            Some(&ctx),
            CGRect::new(
                CGPoint::new(0.0, 0.0),
                CGSize::new(width as f64, height as f64),
            ),
        );
        CGContext::set_allows_antialiasing(Some(&ctx), true);
        CGContext::set_should_antialias(Some(&ctx), true);
        CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
        CGContext::set_text_position(Some(&ctx), draw_x, draw_y);
        line.draw(&ctx);
        true
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use objc2_metal::MTLCreateSystemDefaultDevice;

    fn key(c: char) -> GlyphKey {
        GlyphKey::Text {
            text: c.into(),
            bold: false,
            italic: false,
            wide: true,
        }
    }

    /// The two textures fill up on their own, and what is in the one that has
    /// room stays.
    #[test]
    fn a_texture_that_is_full_leaves_the_other_alone() {
        let Some(device) = MTLCreateSystemDefaultDevice() else {
            eprintln!("skipped: no Metal device");
            return;
        };
        let mut atlas = GlyphAtlas::new(device.clone(), &FontRequest::default(), 2.0).unwrap();
        // Room for a few emoji only.
        atlas.color = Sheet::new(&device, MTLPixelFormat::BGRA8Unorm, 128).unwrap();
        let text: Vec<GlyphKey> = ('一'..='丐').map(key).collect();
        let mut emoji = ('🍇'..='🍓').map(key);
        atlas.begin_frame();
        let places: Vec<_> = text.iter().map(|k| atlas.get_or_rasterize(k).uv).collect();
        while atlas.generation() == 0 {
            atlas.get_or_rasterize(&emoji.next().expect("an emoji that finds no room"));
        }
        // One frame alone filled it, so it grew. Only the last emoji is in it.
        assert_eq!((atlas.color.packer.size, atlas.color.held), (256, 1));
        assert_eq!(atlas.color.used, 1);
        assert_eq!(
            (atlas.mono.packer.size, atlas.mono.held),
            (2048, text.len())
        );
        let same: Vec<_> = text.iter().map(|k| atlas.get_or_rasterize(k).uv).collect();
        assert_eq!(same, places);
        assert_eq!(atlas.mono.held, text.len());
        assert_eq!(atlas.mono.used, text.len(), "counted once per frame");
        atlas.begin_frame();
        atlas.get_or_rasterize(&text[0]);
        assert_eq!((atlas.mono.used, atlas.mono.used_before), (1, text.len()));
    }

    /// A screen can be full of emoji that a program joined at random. The font
    /// is asked about each of them once, and not again in every frame.
    #[test]
    fn what_has_no_picture_is_kept_while_it_is_on_the_screen() {
        let Some(device) = MTLCreateSystemDefaultDevice() else {
            eprintln!("skipped: no Metal device");
            return;
        };
        let mut atlas = GlyphAtlas::new(device, &FontRequest::default(), 2.0).unwrap();
        let blank = |n: usize| GlyphKey::Joined(" ".repeat(n));
        let mut kept = Vec::new();
        for lengths in [1..MOST_EMPTY + 10, 1..MOST_EMPTY + 10, 1..2, 1..2] {
            atlas.begin_frame();
            kept.push((atlas.cache.len(), atlas.empty));
            for n in lengths {
                assert!(atlas.get_or_rasterize(&blank(n)).empty);
            }
        }
        let all = MOST_EMPTY + 9;
        assert_eq!(kept, [(0, 0), (all, all), (all, all), (1, 1)]);
    }
}
