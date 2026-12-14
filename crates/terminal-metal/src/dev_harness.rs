//! Runs the app where nobody sees it, for automated checks of the real app.
//!
//! Only debug builds with the feature `dev-harness` have this module. It is in
//! this crate because all `unsafe` AppKit code of the project is.
//!
//! [`stay_unseen`] comes before the first use of AppKit. From then on this
//! process cannot become the active application, has no Dock icon, and every
//! window it shows is fully transparent and lets clicks through, whatever the
//! rest of the app asks for. Open, save and alert panels answer "cancel" and do
//! not come up, and the general pasteboard is one that nobody else has.
//! [`keep_painting`] makes WebKit draw all the same:
//! it stops drawing a page that cannot be seen.

use std::cell::Cell;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::OnceLock;

use block2::{Block, RcBlock};
use objc2::ffi::NSInteger;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::NSString;

/// `NSApplicationActivationPolicyProhibited`: no Dock icon, no menu bar, and
/// the system does not make the process the active one.
const PROHIBITED: NSInteger = 2;
/// `NSWindowCollectionBehaviorTransient | ...IgnoresCycle`: neither Mission
/// Control nor the window cycle shows the window.
const OUT_OF_THE_WAY: usize = 1 << 3 | 1 << 6;

type Order = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);
type OrderRegardless = unsafe extern "C-unwind" fn(&AnyObject, Sel);
type OrderRelative = unsafe extern "C-unwind" fn(&AnyObject, Sel, NSInteger, NSInteger);
type SetPolicy = unsafe extern "C-unwind" fn(&AnyObject, Sel, NSInteger) -> Bool;
type SetAlpha = unsafe extern "C-unwind" fn(&AnyObject, Sel, f64);
type SetFlag = unsafe extern "C-unwind" fn(&AnyObject, Sel, Bool);
type Run = unsafe extern "C-unwind" fn(&AnyObject, Sel) -> NSInteger;
type Answer = Block<dyn Fn(NSInteger)>;
type Begin = unsafe extern "C-unwind" fn(&AnyObject, Sel, Option<&Answer>);
type BeginSheet = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject, Option<&Answer>);
type General = unsafe extern "C-unwind" fn(&AnyClass, Sel) -> *mut AnyObject;
type Named = unsafe extern "C-unwind" fn(&AnyClass, Sel, &NSString) -> *mut AnyObject;

/// `NSModalResponseCancel`.
const CANCEL: NSInteger = 0;
/// `NSPasteboardNameGeneral`: what the person who sits there has copied.
const GENERAL: &str = "Apple CFPasteboard general";

/// The methods of AppKit that are replaced, as AppKit has them.
struct Originals {
    set_policy: SetPolicy,
    set_alpha: SetAlpha,
    set_ignores_mouse: SetFlag,
    key_and_front: Order,
    front: Order,
    front_regardless: OrderRegardless,
    relative: OrderRelative,
    pasteboard: Named,
}

static ORIGINALS: OnceLock<Originals> = OnceLock::new();

fn originals() -> &'static Originals {
    ORIGINALS.get().expect("set before any method is replaced")
}

unsafe extern "C-unwind" fn set_policy(app: &AnyObject, cmd: Sel, _policy: NSInteger) -> Bool {
    // SAFETY: the method AppKit has under this selector, on the same receiver.
    unsafe { (originals().set_policy)(app, cmd, PROHIBITED) }
}

unsafe extern "C-unwind" fn activate_ignoring(_app: &AnyObject, _cmd: Sel, _ignoring: Bool) {}

unsafe extern "C-unwind" fn activate(_app: &AnyObject, _cmd: Sel) {}

unsafe extern "C-unwind" fn activate_running(_app: &AnyObject, _cmd: Sel, _options: usize) -> Bool {
    Bool::NO
}

unsafe extern "C-unwind" fn request_attention(
    _app: &AnyObject,
    _cmd: Sel,
    _kind: usize,
) -> NSInteger {
    0
}

unsafe extern "C-unwind" fn set_alpha(window: &AnyObject, cmd: Sel, _alpha: f64) {
    // SAFETY: as in `set_policy`.
    unsafe { (originals().set_alpha)(window, cmd, 0.0) }
}

unsafe extern "C-unwind" fn set_ignores_mouse(window: &AnyObject, cmd: Sel, _ignores: Bool) {
    // SAFETY: as in `set_policy`.
    unsafe { (originals().set_ignores_mouse)(window, cmd, Bool::YES) }
}

/// Makes a window transparent and lets clicks through it. Called before each
/// way to put a window on the screen, so there is no moment in which it shows.
fn fade(window: &AnyObject) {
    // SAFETY: plain setters of NSWindow, called by AppKit's own caller of the
    // ordering methods, on the main thread.
    unsafe {
        let _: () = msg_send![window, setAlphaValue: 0.0f64];
        let _: () = msg_send![window, setIgnoresMouseEvents: true];
        let _: () = msg_send![window, setHasShadow: false];
        let _: () = msg_send![window, setCollectionBehavior: OUT_OF_THE_WAY];
    }
}

// The app is never active, so a window that asks to become the key window is
// only ordered to the front. It stays out of the keyboard's way.
unsafe extern "C-unwind" fn key_and_front(window: &AnyObject, cmd: Sel, sender: *mut AnyObject) {
    fade(window);
    // SAFETY: as in `set_policy`.
    unsafe { (originals().key_and_front)(window, cmd, sender) }
}

unsafe extern "C-unwind" fn front(window: &AnyObject, cmd: Sel, sender: *mut AnyObject) {
    fade(window);
    // SAFETY: as in `set_policy`.
    unsafe { (originals().front)(window, cmd, sender) }
}

unsafe extern "C-unwind" fn front_regardless(window: &AnyObject, cmd: Sel) {
    fade(window);
    // SAFETY: as in `set_policy`.
    unsafe { (originals().front_regardless)(window, cmd) }
}

unsafe extern "C-unwind" fn relative(
    window: &AnyObject,
    cmd: Sel,
    place: NSInteger,
    other: NSInteger,
) {
    fade(window);
    // SAFETY: as in `set_policy`.
    unsafe { (originals().relative)(window, cmd, place, other) }
}

// A panel is drawn by a process of the system, which knows nothing of `fade`,
// and it would wait for an answer that nobody gives.
unsafe extern "C-unwind" fn cancelled(_panel: &AnyObject, _cmd: Sel) -> NSInteger {
    CANCEL
}

unsafe extern "C-unwind" fn begin(_panel: &AnyObject, _cmd: Sel, answer: Option<&Answer>) {
    if let Some(answer) = answer {
        answer.call((CANCEL,));
    }
}

unsafe extern "C-unwind" fn begin_sheet(
    panel: &AnyObject,
    cmd: Sel,
    _window: *mut AnyObject,
    answer: Option<&Answer>,
) {
    // SAFETY: the function above, which takes any receiver.
    unsafe { begin(panel, cmd, answer) }
}

unsafe extern "C-unwind" fn named_pasteboard(
    class: &AnyClass,
    _cmd: Sel,
    name: &NSString,
) -> *mut AnyObject {
    let own;
    let name = if name.to_string() == GENERAL {
        own = NSString::from_str(&format!("app.tethra.dev-profile.{}", std::process::id()));
        &*own
    } else {
        name
    };
    // SAFETY: as in `set_policy`, on the class.
    unsafe { (originals().pasteboard)(class, sel!(pasteboardWithName:), name) }
}

unsafe extern "C-unwind" fn general_pasteboard(class: &AnyClass, cmd: Sel) -> *mut AnyObject {
    // SAFETY: the function above.
    unsafe { named_pasteboard(class, cmd, &NSString::from_str(GENERAL)) }
}

/// The implementation of a method, or the name of what is missing.
fn implementation(class: &AnyClass, selector: Sel) -> Result<Imp, String> {
    class
        .instance_method(selector)
        .map(|method| method.implementation())
        .ok_or_else(|| format!("{} has no {}", class.name().to_string_lossy(), selector))
}

/// Puts `with` in the place of a method.
///
/// # Safety
/// `with` takes and returns what the method does.
unsafe fn replace(class: &AnyClass, selector: Sel, with: Imp) -> Result<(), String> {
    let method = class
        .instance_method(selector)
        .ok_or_else(|| format!("{} has no {}", class.name().to_string_lossy(), selector))?;
    // SAFETY: the caller vouches for the signature.
    unsafe { method.set_implementation(with) };
    Ok(())
}

/// From here on nothing this process does shows on the screen or takes the
/// keyboard. Call it once, on the main thread, before anything uses AppKit.
///
/// On an error the process must not go on: some of it may be missing.
pub fn stay_unseen() -> Result<(), String> {
    let app = class!(NSApplication);
    let window = class!(NSWindow);
    // The class of the class has the methods that make an object.
    let pasteboards = class!(NSPasteboard).metaclass();
    // SAFETY: the types are those of the AppKit headers for these selectors.
    let kept = unsafe {
        Originals {
            set_policy: std::mem::transmute::<Imp, SetPolicy>(implementation(
                app,
                sel!(setActivationPolicy:),
            )?),
            set_alpha: std::mem::transmute::<Imp, SetAlpha>(implementation(
                window,
                sel!(setAlphaValue:),
            )?),
            set_ignores_mouse: std::mem::transmute::<Imp, SetFlag>(implementation(
                window,
                sel!(setIgnoresMouseEvents:),
            )?),
            key_and_front: std::mem::transmute::<Imp, Order>(implementation(
                window,
                sel!(makeKeyAndOrderFront:),
            )?),
            front: std::mem::transmute::<Imp, Order>(implementation(window, sel!(orderFront:))?),
            front_regardless: std::mem::transmute::<Imp, OrderRegardless>(implementation(
                window,
                sel!(orderFrontRegardless),
            )?),
            relative: std::mem::transmute::<Imp, OrderRelative>(implementation(
                window,
                sel!(orderWindow:relativeTo:),
            )?),
            pasteboard: std::mem::transmute::<Imp, Named>(implementation(
                pasteboards,
                sel!(pasteboardWithName:),
            )?),
        }
    };
    ORIGINALS
        .set(kept)
        .map_err(|_| "stay_unseen was called twice".to_string())?;
    // SAFETY: each function has the signature of the method it stands in for.
    unsafe {
        replace(
            app,
            sel!(setActivationPolicy:),
            std::mem::transmute::<SetPolicy, Imp>(set_policy),
        )?;
        replace(
            app,
            sel!(activateIgnoringOtherApps:),
            std::mem::transmute::<SetFlag, Imp>(activate_ignoring),
        )?;
        replace(
            app,
            sel!(activate),
            std::mem::transmute::<OrderRegardless, Imp>(activate),
        )?;
        replace(
            app,
            sel!(requestUserAttention:),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(&AnyObject, Sel, usize) -> NSInteger,
                Imp,
            >(request_attention),
        )?;
        replace(
            class!(NSRunningApplication),
            sel!(activateWithOptions:),
            std::mem::transmute::<unsafe extern "C-unwind" fn(&AnyObject, Sel, usize) -> Bool, Imp>(
                activate_running,
            ),
        )?;
        replace(
            window,
            sel!(setAlphaValue:),
            std::mem::transmute::<SetAlpha, Imp>(set_alpha),
        )?;
        replace(
            window,
            sel!(setIgnoresMouseEvents:),
            std::mem::transmute::<SetFlag, Imp>(set_ignores_mouse),
        )?;
        replace(
            window,
            sel!(makeKeyAndOrderFront:),
            std::mem::transmute::<Order, Imp>(key_and_front),
        )?;
        replace(
            window,
            sel!(orderFront:),
            std::mem::transmute::<Order, Imp>(front),
        )?;
        replace(
            window,
            sel!(orderFrontRegardless),
            std::mem::transmute::<OrderRegardless, Imp>(front_regardless),
        )?;
        replace(
            window,
            sel!(orderWindow:relativeTo:),
            std::mem::transmute::<OrderRelative, Imp>(relative),
        )?;
        replace(
            pasteboards,
            sel!(pasteboardWithName:),
            std::mem::transmute::<Named, Imp>(named_pasteboard),
        )?;
        replace(
            pasteboards,
            sel!(generalPasteboard),
            std::mem::transmute::<General, Imp>(general_pasteboard),
        )?;
        // Each class of its own: the one for files to open is a kind of the one
        // for files to save, and may have a method that the other has too.
        for panel in [class!(NSSavePanel), class!(NSOpenPanel), class!(NSAlert)] {
            replace(
                panel,
                sel!(runModal),
                std::mem::transmute::<Run, Imp>(cancelled),
            )?;
            replace(
                panel,
                sel!(beginSheetModalForWindow:completionHandler:),
                std::mem::transmute::<BeginSheet, Imp>(begin_sheet),
            )?;
        }
        for panel in [class!(NSSavePanel), class!(NSOpenPanel)] {
            replace(
                panel,
                sel!(beginWithCompletionHandler:),
                std::mem::transmute::<Begin, Imp>(begin),
            )?;
        }
    }
    Ok(())
}

/// Makes WebKit draw a page in a window that nobody can see, and puts that
/// window on the screen. Main thread only; the arguments are what Tauri's
/// `with_webview` hands out.
///
/// Fails on a WebKit that has not the switches this needs. Without them the
/// page stands still and every check of it would be wrong.
pub fn keep_painting(wk_webview: usize, ns_window: usize) -> Result<(), String> {
    if ORIGINALS.get().is_none() {
        return Err("stay_unseen comes first".into());
    }
    let web = wk_webview as *mut AnyObject;
    let window = ns_window as *mut AnyObject;
    // SAFETY: both are null or the live objects of a Tauri window, and this is
    // the main thread.
    let (Some(web), Some(window)) = (unsafe { web.as_ref() }, unsafe { window.as_ref() }) else {
        return Err("no web view".into());
    };
    // SAFETY: WKWebView has a configuration, and that has preferences. The
    // three setters take a BOOL, and each is asked for first.
    unsafe {
        let configuration: *mut AnyObject = msg_send![web, configuration];
        let preferences: *mut AnyObject = msg_send![configuration, preferences];
        let preferences = preferences.as_ref().ok_or("no WebKit preferences")?;
        let timers = sel!(_setHiddenPageDOMTimerThrottlingEnabled:);
        let process = sel!(_setPageVisibilityBasedProcessSuppressionEnabled:);
        let occlusion = sel!(_setWindowOcclusionDetectionEnabled:);
        for (target, selector) in [
            (preferences, timers),
            (preferences, process),
            (web, occlusion),
        ] {
            let known: Bool = msg_send![target, respondsToSelector: selector];
            if !known.as_bool() {
                return Err(format!("this WebKit has no {selector}"));
            }
        }
        let _: () = msg_send![preferences, _setHiddenPageDOMTimerThrottlingEnabled: false];
        let _: () = msg_send![preferences, _setPageVisibilityBasedProcessSuppressionEnabled: false];
        let _: () = msg_send![web, _setWindowOcclusionDetectionEnabled: false];
        let _: () = msg_send![window, orderFrontRegardless];
        // WebKit reads the switches again when the view comes into sight.
        let _: () = msg_send![web, setHidden: true];
        let _: () = msg_send![web, setHidden: false];
    }
    Ok(())
}

/// Gives back an object that Tauri's `with_webview` has handed out, once. Main
/// thread only.
pub fn release(object: usize) {
    // SAFETY: Tauri 2.11 gives each of them away with `Retained::into_raw`.
    drop(unsafe { objc2::rc::Retained::from_raw(object as *mut AnyObject) });
}

/// Where macOS has this process keep what belongs to a user.
pub fn home_directory() -> PathBuf {
    PathBuf::from(objc2_foundation::NSHomeDirectory().to_string())
}

/// What of this process could be seen, as AppKit has it.
#[derive(Debug, Clone, PartialEq)]
pub struct Presence {
    /// `NSApplicationActivationPolicy`: 0 has a Dock icon, 2 cannot be active.
    pub activation_policy: isize,
    /// Whether the keyboard goes to this process.
    pub active: bool,
    /// Every window that is ordered in.
    pub windows: Vec<WindowPresence>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowPresence {
    pub alpha: f64,
    pub ignores_mouse: bool,
    pub key: bool,
}

/// Main thread only, and only once the application object is there.
pub fn presence() -> Presence {
    // SAFETY: plain getters of NSApplication and NSWindow on the main thread.
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let activation_policy: NSInteger = msg_send![app, activationPolicy];
        let active: bool = msg_send![app, isActive];
        let all: *mut AnyObject = msg_send![app, windows];
        let count: usize = msg_send![all, count];
        let windows = (0..count)
            .filter_map(|index| {
                let window: *mut AnyObject = msg_send![all, objectAtIndex: index];
                let visible: bool = msg_send![window, isVisible];
                visible.then(|| WindowPresence {
                    alpha: msg_send![window, alphaValue],
                    ignores_mouse: msg_send![window, ignoresMouseEvents],
                    key: msg_send![window, isKeyWindow],
                })
            })
            .collect();
        Presence {
            activation_policy,
            active,
            windows,
        }
    }
}

/// A picture of the page as WebKit draws it, as a PNG. It takes no screenshot,
/// so it needs no permission for one. Main thread only; `done` is called there.
pub fn snapshot_png(wk_webview: usize, done: impl FnOnce(Result<Vec<u8>, String>) + 'static) {
    let web = wk_webview as *mut AnyObject;
    if web.is_null() {
        done(Err("no web view".into()));
        return;
    }
    // WebKit calls the handler once; a block has to be callable more often.
    let done = Cell::new(Some(done));
    let handler = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
        let Some(done) = done.take() else { return };
        if image.is_null() {
            done(Err("WebKit returned no picture".into()));
            return;
        }
        // SAFETY: `image` is the NSImage of the completion handler. What the
        // calls return is null or an autoreleased object that outlives this
        // block; a message to null returns null.
        let bytes = unsafe {
            let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
            let rep: *mut AnyObject = msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
            let none: *mut AnyObject = msg_send![class!(NSDictionary), dictionary];
            // 4 is NSBitmapImageFileTypePNG.
            let png: *mut AnyObject =
                msg_send![rep, representationUsingType: 4usize, properties: none];
            if png.is_null() {
                None
            } else {
                let length: usize = msg_send![png, length];
                let start: *const c_void = msg_send![png, bytes];
                Some(std::slice::from_raw_parts(start.cast::<u8>(), length).to_vec())
            }
        };
        done(bytes.ok_or_else(|| "the picture could not be written as PNG".into()));
    });
    // SAFETY: a method of WKWebView on the main thread; no configuration means
    // the whole view.
    unsafe {
        let whole: *mut AnyObject = std::ptr::null_mut();
        let _: () =
            msg_send![web, takeSnapshotWithConfiguration: whole, completionHandler: &*handler];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The class and all that are made from it, as far as they are loaded.
    fn family(of: &AnyClass) -> Vec<&'static AnyClass> {
        AnyClass::classes()
            .iter()
            .copied()
            .filter(|class| {
                std::iter::successors(Some(*class), |class| class.superclass())
                    .any(|class| class == of)
            })
            .collect()
    }

    fn pasteboard_name(board: *mut AnyObject) -> String {
        // SAFETY: a pasteboard that AppKit returned has a name.
        unsafe {
            let name: *mut NSString = msg_send![board, name];
            (*name).to_string()
        }
    }

    // One test: what it calls changes the whole process and works only once.
    #[test]
    fn no_panel_comes_up_and_the_pasteboard_is_nobody_elses() {
        let run = sel!(runModal);
        let begin = sel!(beginWithCompletionHandler:);
        let begin_sheet = sel!(beginSheetModalForWindow:completionHandler:);
        let panels = [
            (class!(NSSavePanel), vec![run, begin, begin_sheet]),
            (class!(NSAlert), vec![run, begin_sheet]),
        ];
        let mut before = Vec::new();
        for (panel, selectors) in &panels {
            for class in family(panel) {
                for selector in selectors {
                    let method = implementation(class, *selector).unwrap() as usize;
                    before.push((class, *selector, method));
                }
            }
        }
        assert!(before.len() >= 8, "{before:?}");

        stay_unseen().unwrap();

        for (class, selector, method) in before {
            let now = implementation(class, selector).unwrap() as usize;
            assert_ne!(
                now,
                method,
                "{} still has {selector}",
                class.name().to_string_lossy()
            );
        }
        // SAFETY: class methods of NSPasteboard; nothing is read or written.
        let [general, by_name, other] = unsafe {
            let class = class!(NSPasteboard);
            let general = NSString::from_str("Apple CFPasteboard general");
            let find = NSString::from_str("Apple CFPasteboard find");
            [
                msg_send![class, generalPasteboard],
                msg_send![class, pasteboardWithName: &*general],
                msg_send![class, pasteboardWithName: &*find],
            ]
        };
        let own = pasteboard_name(general);
        assert_ne!(own, "Apple CFPasteboard general");
        assert_eq!(pasteboard_name(by_name), own);
        assert_eq!(pasteboard_name(other), "Apple CFPasteboard find");
    }

    #[test]
    fn who_asks_a_panel_is_told_at_once_that_it_was_cancelled() {
        let answers = std::rc::Rc::new(Cell::new(Vec::new()));
        let heard = std::rc::Rc::clone(&answers);
        let answer = RcBlock::new(move |response: NSInteger| {
            let mut all = heard.take();
            all.push(response);
            heard.set(all);
        });
        // SAFETY: the stand-ins use neither the panel nor the window.
        unsafe {
            let panel: objc2::rc::Retained<AnyObject> = msg_send![class!(NSObject), new];
            let none = std::ptr::null_mut();
            assert_eq!(cancelled(&panel, sel!(runModal)), 0);
            begin(&panel, sel!(beginWithCompletionHandler:), Some(&answer));
            let selector = sel!(beginSheetModalForWindow:completionHandler:);
            begin_sheet(&panel, selector, none, Some(&answer));
            begin_sheet(&panel, selector, none, None);
        }
        assert_eq!(answers.take(), [0, 0]);
    }
}
