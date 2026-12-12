//! CoreText + CoreGraphics Retina glyph rasterizer and Metal texture atlas.
//!
//! Renders crisp monospace glyphs with automatic CoreText font-cascade fallback
//! (Symbols, Powerline, CJK, combining diacritics, and Apple Color Emoji) into
//! two Metal textures:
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
use std::ptr::{self, NonNull};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::NSFont;
use objc2_core_foundation::{
    CFAttributedString, CFDictionary, CFIndex, CFRetained, CFString, CGPoint, CGRect, CGSize,
    kCFBooleanTrue,
};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGContext, CGImageAlphaInfo, CGImageByteOrderInfo,
};
use objc2_core_text::{
    CTFont, CTFontDescriptor, CTFontOrientation, CTFontSymbolicTraits, CTLine, CTRun,
    kCTFontAttributeName, kCTForegroundColorFromContextAttributeName,
};
use objc2_metal::{
    MTLDevice, MTLOrigin, MTLPixelFormat, MTLRegion, MTLSize, MTLTexture, MTLTextureDescriptor,
    MTLTextureUsage,
};

const MONO_ATLAS_SIZE: u32 = 2048;
const COLOR_ATLAS_SIZE: u32 = 1024;
/// How often the side of a texture can double. Four times the side is enough
/// for a 6K screen of text with no two characters alike.
const DOUBLINGS: u32 = 2;
const GLYPH_PAD: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GlyphKey {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub wide: bool,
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
    font_regular: CFRetained<CTFont>,
    font_bold: CFRetained<CTFont>,
    font_italic: CFRetained<CTFont>,
    font_bold_italic: CFRetained<CTFont>,
    pub metrics: CellMetrics,
    font_family: String,
    font_size_pt: f64,
    line_height: f64,
}

impl GlyphAtlas {
    pub fn new(
        device: Retained<ProtocolObject<dyn MTLDevice>>,
        font_family: &str,
        font_size_pt: f64,
        line_height: f64,
        scale: f32,
    ) -> Result<Self, String> {
        let mono = Sheet::new(&device, MTLPixelFormat::R8Unorm, MONO_ATLAS_SIZE)?;
        let color = Sheet::new(&device, MTLPixelFormat::BGRA8Unorm, COLOR_ATLAS_SIZE)?;

        let (font_regular, font_bold, font_italic, font_bold_italic, metrics) =
            build_fonts(font_family, font_size_pt, line_height, scale);

        Ok(Self {
            device,
            mono,
            color,
            cache: HashMap::with_capacity(512),
            frame: 0,
            generation: 0,
            font_regular,
            font_bold,
            font_italic,
            font_bold_italic,
            metrics,
            font_family: font_family.to_string(),
            font_size_pt,
            line_height,
        })
    }

    /// Reconfigure font family / size / line-height / Retina scale if changed.
    /// Returns true if cell metrics changed.
    pub fn update_font(
        &mut self,
        font_family: &str,
        font_size_pt: f64,
        line_height: f64,
        scale: f32,
    ) -> bool {
        let scale = scale.max(1.0);
        if self.font_family == font_family
            && (self.font_size_pt - font_size_pt).abs() < 0.01
            && (self.line_height - line_height).abs() < 0.005
            && (self.metrics.scale - scale).abs() < 0.01
        {
            return false;
        }
        let (reg, bold, ital, bi, metrics) =
            build_fonts(font_family, font_size_pt, line_height, scale);
        self.font_regular = reg;
        self.font_bold = bold;
        self.font_italic = ital;
        self.font_bold_italic = bi;
        self.metrics = metrics;
        self.font_family = font_family.to_string();
        self.font_size_pt = font_size_pt;
        self.line_height = line_height;
        self.clear_cache();
        true
    }

    /// Throws out every glyph, between two frames.
    pub fn clear_cache(&mut self) {
        self.generation += 1;
        self.cache.clear();
        self.mono.empty(&self.device, false);
        self.color.empty(&self.device, false);
    }

    /// The glyphs that are asked for from here on are those of one frame.
    pub fn begin_frame(&mut self) {
        self.frame += 1;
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

    fn font_for(&self, bold: bool, italic: bool) -> &CTFont {
        match (bold, italic) {
            (false, false) => &self.font_regular,
            (true, false) => &self.font_bold,
            (false, true) => &self.font_italic,
            (true, true) => &self.font_bold_italic,
        }
    }

    fn rasterize(&mut self, key: &GlyphKey) -> CachedGlyph {
        if key.text.is_empty() || key.text.chars().all(|c| c == ' ' || c == '\0') {
            return empty_glyph();
        }

        let font = self.font_for(key.bold, key.italic);
        let cf_str = CFString::from_str(&key.text);
        let Some(attr_str) = make_attributed_string(&cf_str, font) else {
            return empty_glyph();
        };
        let line = unsafe { CTLine::with_attributed_string(&attr_str) };
        let is_color = line_has_color_glyphs(&line) || looks_like_color_emoji(&key.text);

        let cell_w = self.metrics.width_px * if key.wide { 2.0 } else { 1.0 };
        let cell_h = self.metrics.height_px;
        // Generous horizontal padding so italic overhangs & wide symbols never clip.
        let pad_x = (self.metrics.width_px * 0.35).ceil();
        let pad_y = (self.metrics.height_px * 0.15).ceil();
        let bmp_w = (cell_w + pad_x * 2.0).ceil().clamp(1.0, 256.0) as u32;
        let bmp_h = (cell_h + pad_y * 2.0).ceil().clamp(1.0, 256.0) as u32;

        // Baseline in CoreGraphics (origin at bottom-left of bitmap).
        let draw_x = pad_x as f64;
        let draw_y = (pad_y + self.metrics.descent_px) as f64;

        let pixels = if is_color {
            let mut pixels = vec![0u8; (bmp_w * bmp_h * 4) as usize];
            let rendered = rasterize_bgra(&line, bmp_w, bmp_h, draw_x, draw_y, &mut pixels);
            if !rendered {
                return empty_glyph();
            }
            pixels
        } else {
            let mut rgba = vec![0u8; (bmp_w * bmp_h * 4) as usize];
            let rendered = rasterize_mono(&line, bmp_w, bmp_h, draw_x, draw_y, &mut rgba);
            if !rendered {
                return empty_glyph();
            }
            // Extract crisp luminance/alpha coverage into R8Unorm.
            let mut alpha = vec![0u8; (bmp_w * bmp_h) as usize];
            let mut any_ink = false;
            for i in 0..(bmp_w * bmp_h) as usize {
                // White glyph drawn onto transparent black in BGRA premultiplied:
                // max(r, g, b, a) preserves full subpixel-smoothed coverage cleanly.
                let b = rgba[i * 4];
                let g = rgba[i * 4 + 1];
                let r = rgba[i * 4 + 2];
                let a = rgba[i * 4 + 3];
                let cov = r.max(g).max(b).max(a);
                if cov > 0 {
                    any_ink = true;
                }
                alpha[i] = cov;
            }
            if !any_ink {
                return empty_glyph();
            }
            alpha
        };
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

fn build_fonts(
    font_family: &str,
    font_size_pt: f64,
    line_height: f64,
    scale: f32,
) -> (
    CFRetained<CTFont>,
    CFRetained<CTFont>,
    CFRetained<CTFont>,
    CFRetained<CTFont>,
    CellMetrics,
) {
    let scale = scale.max(1.0);
    let size_px = (font_size_pt.clamp(8.0, 48.0)) * (scale as f64);
    let line_height = line_height.clamp(0.9, 2.0);

    // Resolve requested family, falling back through crisp macOS monospace fonts.
    let candidates = [
        font_family.trim(),
        "JetBrains Mono",
        "SF Mono",
        "Menlo",
        "Monaco",
        "Courier",
    ];
    let regular = candidates
        .iter()
        .filter(|name| !name.is_empty())
        .find_map(|name| load_ct_font(name, size_px))
        .unwrap_or_else(|| unsafe {
            let fallback = CFString::from_str("Menlo");
            CTFont::with_name(&fallback, size_px, ptr::null())
        });

    let bold = derive_trait_font(&regular, size_px, CTFontSymbolicTraits::TraitBold);
    let italic = derive_trait_font(&regular, size_px, CTFontSymbolicTraits::TraitItalic);
    let bold_italic = derive_trait_font(
        &regular,
        size_px,
        CTFontSymbolicTraits(
            CTFontSymbolicTraits::TraitBold.0 | CTFontSymbolicTraits::TraitItalic.0,
        ),
    );

    let ascent_px = unsafe { regular.ascent() as f32 };
    let descent_px = unsafe { regular.descent() as f32 };
    let leading_px = unsafe { regular.leading() as f32 };

    // Measure monospace advance using '0' (matches xterm / Alacritty / Warp).
    let cell_w_px = measure_char_advance(&regular, '0').ceil().max(4.0);
    let raw_h = (ascent_px + descent_px + leading_px.max(0.0)) * (line_height as f32);
    let cell_h_px = raw_h.ceil().max(8.0);
    // Distribute any extra line-height padding evenly around ascent/descent.
    let extra_h = (cell_h_px - (ascent_px + descent_px)).max(0.0);
    let effective_descent = (descent_px + extra_h * 0.5).floor();
    let effective_ascent = cell_h_px - effective_descent;

    let underline_thickness_px = (unsafe { regular.underline_thickness() as f32 })
        .max(scale)
        .round();
    let underline_pos = unsafe { regular.underline_position() as f32 };
    let underline_y_px = (effective_ascent - underline_pos)
        .clamp(effective_ascent, cell_h_px - underline_thickness_px);
    let strikeout_y_px = (effective_ascent * 0.62).round();

    let metrics = CellMetrics {
        width_px: cell_w_px,
        height_px: cell_h_px,
        width_pt: cell_w_px / scale,
        height_pt: cell_h_px / scale,
        descent_px: effective_descent,
        underline_y_px,
        underline_thickness_px,
        strikeout_y_px,
        scale,
    };

    (regular, bold, italic, bold_italic, metrics)
}

fn load_ct_font(name: &str, size_px: f64) -> Option<CFRetained<CTFont>> {
    // `SF Mono` does not resolve through `CTFontDescriptor::with_name_and_size`
    // on macOS; AppKit's monospacedSystemFontOfSize returns the real SF Mono face.
    if name.eq_ignore_ascii_case("SF Mono") {
        let ns_font = NSFont::monospacedSystemFontOfSize_weight(size_px, 0.0);
        let raw = objc2::rc::Retained::as_ptr(&ns_font) as *const CTFont;
        return Some(unsafe { CFRetained::retain(NonNull::new(raw as *mut CTFont)?) });
    }
    let cf_name = CFString::from_str(name);
    let desc = unsafe { CTFontDescriptor::with_name_and_size(&cf_name, size_px) };
    let font = unsafe { CTFont::with_font_descriptor(&desc, size_px, ptr::null()) };
    // Verify CoreText actually resolved the requested family (CTFont falls back
    // silently to Helvetica when a font name is not installed).
    let actual = unsafe { font.family_name() }.to_string();
    if actual.eq_ignore_ascii_case(name)
        || actual.to_lowercase().contains(&name.to_lowercase())
        || name.eq_ignore_ascii_case("Menlo")
    {
        Some(font)
    } else {
        None
    }
}

fn derive_trait_font(
    base: &CTFont,
    size_px: f64,
    traits: CTFontSymbolicTraits,
) -> CFRetained<CTFont> {
    unsafe {
        base.copy_with_symbolic_traits(size_px, ptr::null(), traits, traits)
            .unwrap_or_else(|| base.copy_with_attributes(size_px, ptr::null(), None))
    }
}

fn measure_char_advance(font: &CTFont, ch: char) -> f32 {
    let mut utf16 = [0u16; 2];
    let encoded = ch.encode_utf16(&mut utf16);
    let count = encoded.len() as CFIndex;
    let mut glyphs = [0u16; 2];
    let ok = unsafe {
        font.glyphs_for_characters(
            NonNull::from(encoded).cast::<u16>(),
            NonNull::from(&mut glyphs).cast::<u16>(),
            count,
        )
    };
    if !ok || glyphs[0] == 0 {
        return (unsafe { font.size() } * 0.6) as f32;
    }
    let mut advance = CGSize::new(0.0, 0.0);
    let total = unsafe {
        font.advances_for_glyphs(
            CTFontOrientation::Horizontal,
            NonNull::from(&glyphs).cast::<u16>(),
            &mut advance,
            1,
        )
    };
    (if total > 0.0 { total } else { advance.width }) as f32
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

fn line_has_color_glyphs(line: &CTLine) -> bool {
    unsafe {
        let runs = line.glyph_runs();
        let count = runs.count();
        for i in 0..count {
            let run_ptr = runs.value_at_index(i) as *const CTRun;
            if run_ptr.is_null() {
                continue;
            }
            let run = &*run_ptr;
            let attrs = run.attributes();
            let font_ptr = attrs.value(kCTFontAttributeName as *const _ as *const std::ffi::c_void)
                as *const CTFont;
            if font_ptr.is_null() {
                continue;
            }
            let traits = (&*font_ptr).symbolic_traits();
            if traits.0 & CTFontSymbolicTraits::TraitColorGlyphs.0 != 0 {
                return true;
            }
        }
    }
    false
}

fn looks_like_color_emoji(text: &str) -> bool {
    text.chars().any(|c| {
        let cp = c as u32;
        matches!(
            cp,
            0x1F300..=0x1FAFF | 0x1F000..=0x1F02F | 0x1F1E6..=0x1F1FF | 0xFE0F
        )
    })
}

fn rasterize_mono(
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
        CGContext::set_allows_font_smoothing(Some(&ctx), false);
        CGContext::set_should_smooth_fonts(Some(&ctx), false);
        CGContext::set_allows_font_subpixel_positioning(Some(&ctx), true);
        CGContext::set_should_subpixel_position_fonts(Some(&ctx), true);
        CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
        CGContext::set_text_position(Some(&ctx), draw_x, draw_y);
        line.draw(&ctx);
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
        GlyphKey {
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
        let mut atlas = GlyphAtlas::new(device.clone(), "Menlo", 12.5, 1.0, 2.0).unwrap();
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
}
