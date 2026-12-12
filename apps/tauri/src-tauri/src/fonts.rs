//! The fixed-width fonts of this machine. A web view cannot list fonts, it
//! only draws in another one when a name means nothing to it.

use serde::Serialize;
use ts_rs::TS;

/// A font family in which every character is as wide as the next.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    rename_all = "camelCase",
    export_to = "../../../ui/src/lib/generated/"
)]
pub struct FontFamilyDto {
    pub family: String,
    /// The weights it has upright faces for, as CSS counts them: 400 is regular.
    pub weights: Vec<u16>,
    /// Whether it has italics of its own.
    pub italic: bool,
}

/// One face of a family as `AppKit` describes it.
#[derive(Debug, Clone, Copy)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Face {
    /// 0 to 15; 5 is regular and 9 is bold.
    weight: i64,
    italic: bool,
    fixed_width: bool,
}

/// The weight CSS has for one of `AppKit`'s.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn css_weight(weight: i64) -> u16 {
    match weight {
        i64::MIN..=1 => 100,
        2 => 200,
        3 | 4 => 300,
        5 => 400,
        6 => 500,
        7 | 8 => 600,
        9 => 700,
        10 => 800,
        _ => 900,
    }
}

/// What a family with these faces is to the picker; `None` when it is not a fixed-width one.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn describe(family: String, faces: &[Face]) -> Option<FontFamilyDto> {
    // A name that starts with a dot is a font of the system's own, which a
    // web page cannot use by name.
    if family.starts_with('.') || !faces.iter().any(|face| face.fixed_width) {
        return None;
    }
    let mut weights: Vec<u16> = faces
        .iter()
        .filter(|face| face.fixed_width && !face.italic)
        .map(|face| css_weight(face.weight))
        .collect();
    weights.sort_unstable();
    weights.dedup();
    Some(FontFamilyDto {
        family,
        weights,
        italic: faces.iter().any(|face| face.italic),
    })
}

/// Every fixed-width family, by name. Empty off the main thread, where
/// `AppKit` does not answer, and on systems this cannot ask.
#[cfg(target_os = "macos")]
fn fixed_width_fonts() -> Vec<FontFamilyDto> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSFontManager, NSFontTraitMask};
    use objc2_foundation::NSNumber;

    let Some(main_thread) = MainThreadMarker::new() else {
        return Vec::new();
    };
    let manager = NSFontManager::sharedFontManager(main_thread);
    let mut fonts: Vec<FontFamilyDto> = manager
        .availableFontFamilies()
        .iter()
        .filter_map(|family| {
            let members = manager.availableMembersOfFontFamily(&family)?;
            // Each is a list of four: the name of the face, its style, its
            // weight and its traits.
            let faces: Vec<Face> = members
                .iter()
                .filter_map(|member| {
                    let values = member.to_vec();
                    let number = |at: usize| {
                        let value = values.get(at)?.downcast_ref::<NSNumber>()?;
                        Some(value.as_i64())
                    };
                    let traits = NSFontTraitMask(usize::try_from(number(3)?).ok()?);
                    Some(Face {
                        weight: number(2)?,
                        italic: traits.contains(NSFontTraitMask::ItalicFontMask),
                        fixed_width: traits.contains(NSFontTraitMask::FixedPitchFontMask),
                    })
                })
                .collect();
            describe(family.to_string(), &faces)
        })
        .collect();
    fonts.sort_by_key(|font| font.family.to_lowercase());
    fonts
}

#[cfg(not(target_os = "macos"))]
fn fixed_width_fonts() -> Vec<FontFamilyDto> {
    Vec::new()
}

/// The fixed-width fonts that are installed. Where the system cannot be
/// asked the list is empty, and the picker tries the well-known names itself.
#[tauri::command]
pub async fn list_fixed_width_fonts(app: tauri::AppHandle) -> Vec<FontFamilyDto> {
    let (answer, asked) = tokio::sync::oneshot::channel();
    let sent = app.run_on_main_thread(move || {
        let _ = answer.send(fixed_width_fonts());
    });
    if let Err(error) = sent {
        tracing::warn!(%error, "the fonts of this machine could not be listed");
        return Vec::new();
    }
    asked.await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn face(weight: i64, italic: bool) -> Face {
        Face {
            weight,
            italic,
            fixed_width: true,
        }
    }

    #[test]
    fn a_family_has_the_weights_of_its_upright_faces_once_each() {
        let faces = [
            face(9, false),
            face(5, false),
            face(5, true),
            face(5, false),
        ];
        assert_eq!(
            describe("Menlo".into(), &faces),
            Some(FontFamilyDto {
                family: "Menlo".into(),
                weights: vec![400, 700],
                italic: true,
            })
        );
        let upright = describe("Monaco".into(), &[face(5, false)]).expect("fixed width");
        assert!(!upright.italic);
    }

    #[test]
    fn other_fonts_and_the_systems_own_are_left_out() {
        let proportional = Face {
            weight: 5,
            italic: false,
            fixed_width: false,
        };
        assert_eq!(describe("Helvetica".into(), &[proportional]), None);
        assert_eq!(describe("Empty".into(), &[]), None);
        assert_eq!(describe(".SF NS Mono".into(), &[face(5, false)]), None);
    }

    #[test]
    fn regular_and_bold_are_where_css_has_them() {
        assert_eq!([3, 5, 6, 8, 9].map(css_weight), [300, 400, 500, 600, 700]);
        assert_eq!([-1, 0, 15, 99].map(css_weight), [100, 100, 900, 900]);
    }
}
