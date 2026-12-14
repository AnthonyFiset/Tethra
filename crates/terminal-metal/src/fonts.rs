//! The fonts a terminal is drawn in.
//!
//! JetBrains Mono comes with the crate, in the files the web UI ships
//! (`@fontsource-variable/jetbrains-mono`), so that both engines draw the same
//! letters. The files are read from memory and registered nowhere: no other
//! part of the app, and no other app, sees them. Any other font is one of the
//! system, found by its exact name.

// This code runs under AppKit callbacks and inside frames, where a panic is a
// crash in someone's terminal. The lints keep panicking shortcuts out of it;
// test modules opt out.
#![deny(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::panic,
    clippy::unreachable
)]

use std::ptr::{self, NonNull};

use objc2_app_kit::NSFont;
use objc2_core_foundation::{
    CFArray, CFData, CFDictionary, CFIndex, CFNumber, CFRetained, CFString, CFType,
    CGAffineTransform, CGSize, Type,
};
use objc2_core_text::{
    CTFont, CTFontDescriptor, CTFontManagerCreateFontDescriptorsFromData, CTFontOrientation,
    CTFontSymbolicTraits, kCTFontCascadeListAttribute, kCTFontFamilyNameAttribute,
    kCTFontSymbolicTrait, kCTFontTraitsAttribute, kCTFontWeightTrait,
};

/// The name of the font that comes with the crate.
pub const BUNDLED: &str = "JetBrains Mono";

/// The fixed-width font of macOS itself. It is found by this name only where
/// somebody has installed it.
const SYSTEM_MONO: &str = "SF Mono";

/// The height of the bundled font above and below the baseline, as shares of
/// its size.
const ASCENT: f64 = 1.02;
const DESCENT: f64 = 0.3;

/// How far upright letters lean where a font has no italics: 14 degrees, as in
/// WebKit.
const LEAN: f64 = 0.249_328_002_843_180_7;

macro_rules! files {
    ($style:literal) => {
        [
            // Latin leads: it has the letters most text is made of.
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-latin-wght-",
                $style,
                ".woff2"
            )) as &[u8],
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-latin-ext-wght-",
                $style,
                ".woff2"
            )),
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-cyrillic-wght-",
                $style,
                ".woff2"
            )),
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-cyrillic-ext-wght-",
                $style,
                ".woff2"
            )),
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-greek-wght-",
                $style,
                ".woff2"
            )),
            include_bytes!(concat!(
                "../assets/fonts/jetbrains-mono-vietnamese-wght-",
                $style,
                ".woff2"
            )),
        ]
    };
}

/// Upright and italic. Each file has one part of the font's characters, in
/// every weight from 100 to 800.
static FILES: [[&[u8]; 6]; 2] = [files!("normal"), files!("italic")];

/// Fonts with the icons of prompt themes and file lists, in characters that are
/// free for anybody's use. The first that is installed gives them. The other
/// engine has the same list (styles.css).
const ICONS: [&str; 19] = [
    "Symbols Nerd Font Mono",
    "Symbols Nerd Font",
    "MesloLGS NF",
    "MesloLGS Nerd Font Mono",
    "MesloLGS Nerd Font",
    "JetBrainsMono Nerd Font Mono",
    "JetBrainsMono Nerd Font",
    "Hack Nerd Font Mono",
    "Hack Nerd Font",
    "FiraCode Nerd Font Mono",
    "FiraCode Nerd Font",
    "CaskaydiaCove Nerd Font Mono",
    "CaskaydiaCove Nerd Font",
    "CaskaydiaMono Nerd Font Mono",
    "SauceCodePro Nerd Font Mono",
    "SauceCodePro Nerd Font",
    "RobotoMono Nerd Font Mono",
    "UbuntuMono Nerd Font Mono",
    "DejaVuSansM Nerd Font Mono",
];

/// What a terminal's text is to be drawn in.
#[derive(Debug, Clone, PartialEq)]
pub struct FontRequest {
    pub family: String,
    /// A second family, for signs the first lacks. Empty for none.
    pub fallback: String,
    pub size_pt: f64,
    /// The height of a row as a multiple of the font's own.
    pub line_height: f64,
    /// As CSS counts them: 400 is regular, 700 is bold.
    pub weight: u16,
    pub bold_weight: u16,
}

impl Default for FontRequest {
    fn default() -> Self {
        Self {
            family: BUNDLED.into(),
            fallback: String::new(),
            size_pt: 12.5,
            line_height: 1.0,
            weight: 400,
            bold_weight: 700,
        }
    }
}

/// Where the letters come from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FontSource {
    Bundled,
    /// A font of the system, by its name.
    System(String),
    /// The one asked for is not installed, or is not a fixed-width font. The
    /// bundled one took its place.
    Missing(String),
}

/// One style of a font at one size.
pub struct Face {
    pub font: CFRetained<CTFont>,
    /// How far to the right its letters are drawn a second time, in pixels.
    /// Above 0 where bold is asked of a font that has none.
    pub smear_px: f64,
}

/// A font in the four styles of a terminal, and the cell it is drawn in.
pub struct FontSet {
    pub regular: Face,
    pub bold: Face,
    pub italic: Face,
    pub bold_italic: Face,
    pub source: FontSource,
    /// The cell in whole device pixels.
    pub cell_w_px: f32,
    pub cell_h_px: f32,
    /// From the bottom of the cell to the baseline.
    pub descent_px: f32,
}

impl FontSet {
    /// Finds what is asked for. There is always something to draw with: a
    /// name that cannot be used gives the bundled font.
    pub fn resolve(request: &FontRequest, scale: f32) -> Self {
        Self::resolve_with(request, scale, &ICONS)
    }

    fn resolve_with(request: &FontRequest, scale: f32, icons: &[&str]) -> Self {
        let scale = f64::from(scale.max(1.0));
        let size_pt = request.size_pt.clamp(8.0, 48.0);
        let size_px = size_pt * scale;

        let (source, families) = families(request, icons);
        let face = |weight: u16, italic: bool| families.face(weight, italic, size_px);
        let regular = face(request.weight, false);

        // The row is that of the other engine whatever the font is: the glyph
        // font that leads its list has the measures of the bundled one. They
        // are rounded to whole points first, and the height in pixels is then
        // cut off, not rounded.
        let descent_pt = (DESCENT * size_pt).round();
        let text_px = (((ASCENT * size_pt).round() + descent_pt) * scale).ceil();
        let cell_h_px = (text_px * request.line_height.clamp(0.9, 2.0))
            .floor()
            .max(8.0);
        let below = ((cell_h_px - text_px) / 2.0).floor();

        Self {
            cell_w_px: (advance(&regular.font, '0').round() as f32).max(4.0),
            cell_h_px: cell_h_px as f32,
            descent_px: (descent_pt * scale + below).round() as f32,
            regular,
            bold: face(request.bold_weight, false),
            italic: face(request.weight, true),
            bold_italic: face(request.bold_weight, true),
            source,
        }
    }
}

/// One style of a font of the system.
struct SystemFace {
    descriptor: CFRetained<CTFontDescriptor>,
    weight: u16,
    italic: bool,
    /// Neither condensed nor expanded.
    usual_width: bool,
}

/// Where each kind of character is looked for, in this order: in the font that
/// was asked for, in the one named for signs, in the bundled one, and in what
/// the system has.
struct Families {
    /// None: the bundled font is the one that was asked for.
    chosen: Option<Vec<SystemFace>>,
    fallback: Vec<SystemFace>,
    /// Behind everything else: none of its letters is ever used.
    icons: Vec<SystemFace>,
}

fn families(request: &FontRequest, icons: &[&str]) -> (FontSource, Families) {
    let name = plain_name(&request.family);
    let fallback = plain_name(&request.fallback);
    let fallback = if fallback.is_empty() || fallback == BUNDLED {
        Vec::new()
    } else {
        system_faces(fallback).unwrap_or_default()
    };
    let (source, chosen) = if name.is_empty() || name == BUNDLED {
        (FontSource::Bundled, None)
    } else {
        match system_faces(name).filter(|faces| is_fixed_width(faces)) {
            Some(faces) => (FontSource::System(name.into()), Some(faces)),
            None => (FontSource::Missing(name.into()), None),
        }
    };
    let icons = icons.iter().find_map(|name| system_faces(name));
    (
        source,
        Families {
            chosen,
            fallback,
            icons: icons.unwrap_or_default(),
        },
    )
}

/// The name a font goes by: variable and static files of one have different
/// ones.
fn plain_name(name: &str) -> &str {
    let name = name.trim().trim_matches('"').trim();
    let name = name.strip_suffix(" Variable").unwrap_or(name).trim_end();
    if name.eq_ignore_ascii_case(BUNDLED) {
        BUNDLED
    } else {
        name
    }
}

impl Families {
    fn face(&self, weight: u16, italic: bool, size_px: f64) -> Face {
        let mut behind = Vec::new();
        if let Some(face) = best(&self.fallback, weight, italic) {
            behind.push(face.descriptor.clone());
        }
        let mut own = bundled(weight, italic);
        let chosen = self.chosen.as_deref();
        let lead = match chosen.and_then(|faces| best(faces, weight, italic)) {
            Some(face) => {
                behind.append(&mut own);
                Some((face.descriptor.clone(), face.weight, face.italic))
            }
            None if own.is_empty() => None,
            None => {
                let lead = own.remove(0);
                // The rest of the bundled font is still that font.
                own.append(&mut behind);
                behind = own;
                Some((lead, weight, italic))
            }
        };
        let system = NSFont::monospacedSystemFontOfSize_weight(size_px, system_weight(weight));
        let system: &CTFont = as_ct_font(&system);
        behind.push(unsafe { system.font_descriptor() });
        behind.push(descriptor(&[(
            unsafe { kCTFontFamilyNameAttribute },
            &*CFString::from_str("Menlo"),
        )]));
        if let Some(face) = best(&self.icons, 400, false) {
            behind.push(face.descriptor.clone());
        }

        // Only a macOS that does not read the bundled files has none to lead.
        let (lead, has_weight, has_italic) =
            lead.unwrap_or_else(|| (unsafe { system.font_descriptor() }, weight, false));
        let cascade = CFArray::from_retained_objects(&behind);
        let lead = unsafe {
            lead.copy_with_attributes(
                attributes(&[(kCTFontCascadeListAttribute, &*cascade)]).as_opaque(),
            )
        };
        let lean = CGAffineTransform {
            a: 1.0,
            b: 0.0,
            c: LEAN,
            d: 1.0,
            tx: 0.0,
            ty: 0.0,
        };
        let matrix = if italic && !has_italic {
            ptr::from_ref(&lean)
        } else {
            ptr::null()
        };
        Face {
            font: unsafe { CTFont::with_font_descriptor(&lead, size_px, matrix) },
            smear_px: if weight >= 600 && has_weight < 600 {
                size_px / 24.0
            } else {
                0.0
            },
        }
    }
}

thread_local! {
    /// The descriptors of the bundled files, upright and italic. Read once:
    /// the fonts are only used on the thread that draws.
    static READ: [Vec<CFRetained<CTFontDescriptor>>; 2] = FILES.map(|style| {
        style
            .iter()
            .filter_map(|file| {
                let data = CFData::from_bytes(file);
                let faces = unsafe { CTFontManagerCreateFontDescriptorsFromData(&data) };
                // The weights of one variable font. Any will do: the weight is
                // set when one is used.
                descriptors(&faces).into_iter().next()
            })
            .collect()
    });
}

/// The bundled font at a weight, one descriptor for each of its files and the
/// Latin one first. Empty if this macOS does not read them.
fn bundled(weight: u16, italic: bool) -> Vec<CFRetained<CTFontDescriptor>> {
    /// The axis of the weight: "wght".
    const WEIGHT_AXIS: i32 = i32::from_be_bytes(*b"wght");
    READ.with(|read| {
        let files = &read[usize::from(italic)];
        if files.len() != FILES[0].len() {
            return Vec::new();
        }
        let axis = CFNumber::new_i32(WEIGHT_AXIS);
        let weight = f64::from(weight.clamp(100, 800));
        files
            .iter()
            .map(|file| unsafe { file.copy_with_variation(&axis, weight) })
            .collect()
    })
}

/// The styles of a family of the system, by its exact name. None when there is
/// no such family: asked for a font by name alone, CoreText gives another one
/// without a word.
fn system_faces(name: &str) -> Option<Vec<SystemFace>> {
    let family = CFString::from_str(name);
    let wanted = descriptor(&[(unsafe { kCTFontFamilyNameAttribute }, &*family)]);
    let found = unsafe { wanted.matching_font_descriptors(None) }
        .map(|found| descriptors(&found))
        .unwrap_or_default();
    let mut faces: Vec<SystemFace> = found
        .into_iter()
        .filter(|found| {
            let family = unsafe { found.attribute(kCTFontFamilyNameAttribute) };
            family
                .and_then(|family| family.downcast::<CFString>().ok())
                .is_some_and(|family| family.to_string().eq_ignore_ascii_case(name))
        })
        .filter_map(describe)
        .collect();
    // A condensed face is not what the name of a family stands for, unless the
    // family is condensed throughout.
    if faces.iter().any(|face| face.usual_width) {
        faces.retain(|face| face.usual_width);
    }
    if faces.is_empty() && name.eq_ignore_ascii_case(SYSTEM_MONO) {
        faces = [300, 400, 500, 600, 700, 800]
            .map(|weight| {
                let font = NSFont::monospacedSystemFontOfSize_weight(12.0, system_weight(weight));
                SystemFace {
                    descriptor: unsafe { as_ct_font(&font).font_descriptor() },
                    weight,
                    italic: false,
                    usual_width: true,
                }
            })
            .into();
        // Its italics are there too, and not listed.
        let italics = faces.iter().filter_map(|face| {
            let italic = CTFontSymbolicTraits::TraitItalic;
            let descriptor = unsafe { face.descriptor.copy_with_symbolic_traits(italic, italic) }?;
            Some(SystemFace {
                descriptor,
                weight: face.weight,
                italic: true,
                usual_width: true,
            })
        });
        let italics: Vec<_> = italics.collect();
        faces.extend(italics);
    }
    (!faces.is_empty()).then_some(faces)
}

/// The weight, the slant and the width of a face.
fn describe(descriptor: CFRetained<CTFontDescriptor>) -> Option<SystemFace> {
    let traits = unsafe { descriptor.attribute(kCTFontTraitsAttribute) }?;
    let traits = traits.downcast::<CFDictionary>().ok()?;
    let number = |key: &CFString| -> Option<f64> {
        let value = unsafe { traits.value(ptr::from_ref(key).cast()) }.cast::<CFNumber>();
        unsafe { value.as_ref() }?.as_f64()
    };
    let symbolic = number(unsafe { kCTFontSymbolicTrait })? as i64 as u32;
    let has = |wanted: CTFontSymbolicTraits| symbolic & wanted.0 != 0;
    let weight = number(unsafe { kCTFontWeightTrait }).unwrap_or(0.0);
    Some(SystemFace {
        descriptor,
        weight: css_weight(weight),
        italic: has(CTFontSymbolicTraits::TraitItalic),
        usual_width: !has(CTFontSymbolicTraits::TraitCondensed)
            && !has(CTFontSymbolicTraits::TraitExpanded),
    })
}

/// The weights of CSS and what macOS calls them.
const WEIGHTS: [(u16, f64); 9] = [
    (100, -0.8),
    (200, -0.6),
    (300, -0.4),
    (400, 0.0),
    (500, 0.23),
    (600, 0.3),
    (700, 0.4),
    (800, 0.56),
    (900, 0.62),
];

fn css_weight(system: f64) -> u16 {
    let off = |(_, weight): &(u16, f64)| (weight - system).abs();
    WEIGHTS
        .iter()
        .min_by(|a, b| off(a).total_cmp(&off(b)))
        .map_or(400, |&(weight, _)| weight)
}

fn system_weight(css: u16) -> f64 {
    WEIGHTS
        .iter()
        .find(|&&(weight, _)| weight >= css)
        .map_or(0.0, |&(_, weight)| weight)
}

/// The face CSS would take: one that leans as asked if there is any, and of
/// those the one of the nearest weight. Between two, text asks for the one on
/// its own side of regular.
fn best(faces: &[SystemFace], weight: u16, italic: bool) -> Option<&SystemFace> {
    let leans = faces.iter().any(|face| face.italic == italic);
    faces
        .iter()
        .filter(|face| !leans || face.italic == italic)
        .min_by_key(|face| {
            let has = face.weight;
            let on_its_side = match weight {
                ..400 => has <= weight,
                400..=500 => (weight..=500).contains(&has),
                _ => has >= weight,
            };
            // For 400 and 500 the lighter ones come before the heavier ones.
            let further = (400..=500).contains(&weight) && has > 500;
            (!on_its_side, further, has.abs_diff(weight))
        })
}

/// Whether the cells of a terminal hold its letters.
fn is_fixed_width(faces: &[SystemFace]) -> bool {
    let Some(face) = best(faces, 400, false) else {
        return false;
    };
    let font = unsafe { CTFont::with_font_descriptor(&face.descriptor, 100.0, ptr::null()) };
    let width = advance(&font, 'i');
    ['l', '.', 'W', 'm', '0', '@']
        .into_iter()
        .all(|c| (advance(&font, c) - width).abs() < 0.1)
}

/// How far `ch` takes the text in `font`.
fn advance(font: &CTFont, ch: char) -> f64 {
    let mut utf16 = [0_u16; 2];
    let count = ch.encode_utf16(&mut utf16).len() as CFIndex;
    let mut glyphs = [0_u16; 2];
    let found = unsafe {
        font.glyphs_for_characters(
            NonNull::from(&mut utf16).cast(),
            NonNull::from(&mut glyphs).cast(),
            count,
        )
    };
    if !found || glyphs[0] == 0 {
        return unsafe { font.size() } * 0.6;
    }
    let mut size = CGSize::new(0.0, 0.0);
    unsafe {
        font.advances_for_glyphs(
            CTFontOrientation::Horizontal,
            NonNull::from(&glyphs).cast(),
            &mut size,
            1,
        );
    }
    size.width
}

/// `NSFont` is `CTFont` under another name.
fn as_ct_font(font: &NSFont) -> &CTFont {
    unsafe { &*ptr::from_ref(font).cast::<CTFont>() }
}

fn attributes<T: ?Sized + AsRef<CFType>>(
    values: &[(&CFString, &T)],
) -> CFRetained<CFDictionary<CFString, CFType>> {
    let (keys, values): (Vec<&CFString>, Vec<&CFType>) = values
        .iter()
        .map(|&(key, value)| (key, value.as_ref()))
        .unzip();
    CFDictionary::from_slices(&keys, &values)
}

fn descriptor<T: ?Sized + AsRef<CFType>>(
    values: &[(&CFString, &T)],
) -> CFRetained<CTFontDescriptor> {
    unsafe { CTFontDescriptor::with_attributes(attributes(values).as_opaque()) }
}

fn descriptors(array: &CFArray) -> Vec<CFRetained<CTFontDescriptor>> {
    (0..array.count())
        .filter_map(|at| {
            let item = unsafe { array.value_at_index(at) }.cast::<CTFontDescriptor>();
            unsafe { item.as_ref() }.map(Type::retain)
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use objc2_core_foundation::CFAttributedString;
    use objc2_core_text::{CTLine, CTRun, kCTFontAttributeName, kCTFontNameAttribute};

    fn request(family: &str) -> FontRequest {
        FontRequest {
            family: family.into(),
            ..FontRequest::default()
        }
    }

    /// The families `text` is set in, one for each run of letters.
    fn set_in(face: &Face, text: &str) -> Vec<String> {
        let attributes = attributes(&[(unsafe { kCTFontAttributeName }, &*face.font)]);
        let text = CFString::from_str(text);
        let text =
            unsafe { CFAttributedString::new(None, Some(&text), Some(attributes.as_opaque())) };
        let line = unsafe { CTLine::with_attributed_string(&text.expect("a text")) };
        let runs = unsafe { line.glyph_runs() };
        (0..runs.count())
            .map(|at| {
                let run = unsafe { &*runs.value_at_index(at).cast::<CTRun>() };
                let attributes = unsafe { run.attributes() };
                let key: *const CFString = unsafe { kCTFontAttributeName };
                let font = unsafe { &*attributes.value(key.cast()).cast::<CTFont>() };
                unsafe { font.family_name() }.to_string()
            })
            .collect()
    }

    fn traits(face: &Face) -> CTFontSymbolicTraits {
        unsafe { face.font.symbolic_traits() }
    }

    #[test]
    fn the_bundled_font_is_drawn_in_every_style_and_script() {
        for name in [BUNDLED, "JetBrains Mono Variable", "\"jetbrains mono\"", ""] {
            let fonts = FontSet::resolve(&request(name), 2.0);
            assert_eq!(fonts.source, FontSource::Bundled, "{name:?}");
            let FontSet {
                regular,
                bold,
                italic,
                bold_italic,
                ..
            } = &fonts;
            for face in [regular, bold, italic, bold_italic] {
                for text in ["A", "ł", "Ж", "Ө", "α", "ễ"] {
                    let families = set_in(face, text);
                    assert!(
                        families.iter().all(|family| family.starts_with(BUNDLED)),
                        "{text}: {families:?}"
                    );
                }
                // 600 of 1000 at 12.5 points and two pixels each.
                assert!((advance(&face.font, 'W') - 15.0).abs() < 0.01);
                assert_eq!(face.smear_px, 0.0);
            }
            assert!(traits(italic).contains(CTFontSymbolicTraits::TraitItalic));
            assert!(!traits(regular).contains(CTFontSymbolicTraits::TraitItalic));
        }
    }

    /// The numbers are those of the other engine, read from xterm.js in WebKit
    /// on a Retina display.
    #[test]
    fn rows_and_columns_are_those_of_the_other_engine() {
        for (size_pt, line_height, width, height) in [
            (10.0, 1.0, 12.0, 26.0),
            (11.0, 1.0, 13.2, 28.0),
            (12.0, 1.0, 14.4, 32.0),
            (12.5, 1.0, 15.0, 34.0),
            (13.0, 1.0, 15.6, 34.0),
            (14.0, 1.0, 16.8, 36.0),
            (15.0, 1.0, 18.0, 40.0),
            (16.0, 1.0, 19.2, 42.0),
            (18.0, 1.0, 21.6, 46.0),
            (20.0, 1.0, 24.0, 52.0),
            (12.5, 1.2, 15.0, 40.0),
            (13.0, 1.35, 15.6, 45.0),
            (14.0, 1.1, 16.8, 39.0),
            (12.5, 1.5, 15.0, 51.0),
        ] {
            for family in [BUNDLED, "Menlo"] {
                let fonts = FontSet::resolve(
                    &FontRequest {
                        size_pt,
                        line_height,
                        ..request(family)
                    },
                    2.0,
                );
                assert_eq!(
                    fonts.cell_h_px, height,
                    "{family} {size_pt} x {line_height}"
                );
                assert!(
                    (fonts.cell_w_px - width).abs() <= 0.5,
                    "{family} {size_pt}: {} for {width}",
                    fonts.cell_w_px
                );
            }
        }
    }

    #[test]
    fn a_font_of_the_system_is_taken_by_its_exact_name() {
        let source = |name: &str| FontSet::resolve(&request(name), 2.0).source;
        let system = |name: &str| FontSource::System(name.into());
        let missing = |name: &str| FontSource::Missing(name.into());
        assert_eq!(source("Menlo"), system("Menlo"));
        assert_eq!(source("SF Mono"), system("SF Mono"));
        assert_eq!(source("Men"), missing("Men"));
        assert_eq!(source("No Such Mono"), missing("No Such Mono"));
        // There, and no font for a grid.
        assert_eq!(source("Helvetica"), missing("Helvetica"));

        let menlo = FontSet::resolve(&request("Menlo"), 2.0);
        assert_eq!(set_in(&menlo.regular, "A"), ["Menlo"]);
        assert!(!traits(&menlo.regular).contains(CTFontSymbolicTraits::TraitBold));
        assert!(traits(&menlo.bold).contains(CTFontSymbolicTraits::TraitBold));
        let both = CTFontSymbolicTraits::TraitBold | CTFontSymbolicTraits::TraitItalic;
        assert!(traits(&menlo.bold_italic).contains(both));
        let missing = FontSet::resolve(&request("No Such Mono"), 2.0);
        assert_eq!(set_in(&missing.regular, "A"), [BUNDLED]);
    }

    /// "Input Mono Condensed" is a family of its own and has no other width.
    #[test]
    fn a_family_that_is_condensed_throughout_is_found() {
        let condensed = system_faces("DIN Condensed").expect("a font of macOS");
        let font = unsafe {
            CTFont::with_font_descriptor(&condensed[0].descriptor, 12.0, ptr::null()).family_name()
        };
        assert_eq!(font.to_string(), "DIN Condensed");
        // One that has both is drawn in its usual width.
        let both = system_faces("Helvetica Neue").expect("a font of macOS");
        for face in &both {
            let name = unsafe { face.descriptor.attribute(kCTFontNameAttribute) };
            let name = name.and_then(|name| name.downcast::<CFString>().ok());
            let name = name.expect("a name").to_string();
            assert!(!name.contains("Condensed"), "{name}");
        }
    }

    #[test]
    fn a_style_the_font_lacks_is_made() {
        // Monaco has one weight and no italics.
        let monaco = FontSet::resolve(&request("Monaco"), 2.0);
        let leans = |face: &Face| unsafe { face.font.matrix() }.c > 0.0;
        assert_eq!(monaco.regular.smear_px, 0.0);
        assert!(monaco.bold.smear_px > 0.5);
        assert!(!leans(&monaco.bold) && leans(&monaco.italic) && leans(&monaco.bold_italic));
    }

    #[test]
    fn weights_are_the_ones_asked_for() {
        let weight = |face: &Face| {
            let variation = unsafe { face.font.variation() }.expect("a variable font");
            let axis = CFNumber::new_i32(i32::from_be_bytes(*b"wght"));
            let value = unsafe { variation.value(ptr::from_ref(&*axis).cast()) };
            unsafe { value.cast::<CFNumber>().as_ref() }.and_then(CFNumber::as_f64)
        };
        let light = FontRequest {
            weight: 300,
            bold_weight: 800,
            ..FontRequest::default()
        };
        let fonts = FontSet::resolve(&light, 2.0);
        assert_eq!(weight(&fonts.regular), Some(300.0));
        assert_eq!(weight(&fonts.bold), Some(800.0));
        assert_eq!(weight(&fonts.bold_italic), Some(800.0));
    }

    #[test]
    fn signs_come_from_the_font_named_for_them() {
        let with = |fallback: &str| {
            let request = FontRequest {
                fallback: fallback.into(),
                ..FontRequest::default()
            };
            set_in(&FontSet::resolve(&request, 2.0).regular, "A→")
        };
        assert_eq!(with("Courier New"), [BUNDLED, "Courier New"]);
        assert_eq!(with("No Such Mono"), with(""));
        assert_ne!(with(""), with("Courier New"));
    }

    #[test]
    fn icons_come_from_the_first_font_for_them_that_is_installed() {
        // Wingdings comes with macOS and has its signs where icons are.
        let with = |icons: &[&str], text: &str| {
            let set = FontSet::resolve_with(&FontRequest::default(), 2.0, icons);
            (set_in(&set.regular, text), set.cell_w_px, set.cell_h_px)
        };
        let installed = ["No Such Icons", "Wingdings", "Webdings"];
        let (fonts, ..) = with(&installed, "A\u{f04a}");
        assert_eq!(fonts, [BUNDLED, "Wingdings"]);
        let (without, ..) = with(&["No Such Icons"], "A\u{f04a}");
        assert_eq!(without[0], BUNDLED);
        assert_ne!(without[1], "Wingdings");
        // Neither the letters nor the cell change.
        let text = "Aq09→é";
        assert_eq!(with(&installed, text), with(&[], text));
    }
}
