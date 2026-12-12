//! The app as `scripts/dev-app.mjs` starts it for tests: on data of its own,
//! with secrets in memory, driven from outside, and where nobody sees it.
//!
//! Only a debug build with the feature `dev-profile` has this module, and such
//! a build does nothing else: without a launcher and its directory it ends
//! before it opens a vault, so it never meets the data or the keychain of a
//! person. A release build has none of it (the steps `dev-profile` and
//! `release-guard` of scripts/ci-check.sh).
//!
//! The launcher and the app trust each other by a token in a file that only
//! their user can read. The page gets it from [`dev_bridge`], never from the
//! server that serves the page, which answers everybody on this computer.

#[cfg(not(target_os = "macos"))]
compile_error!("the feature dev-profile is for macOS");

use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use base64::Engine;
use serde::Serialize;
use ssh_client_core::model::SecretString;
use ssh_client_core::ssh::SessionManager;
use ssh_client_core::vault::Vault;
use tauri::ipc::{Invoke, InvokeBody};
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use terminal_metal::dev_harness;

use crate::{AppState, VaultStatusDto};

const DIRECTORY: &str = "TETHRA_DEV_PROFILE_DIR";
const LAUNCHER: &str = "TETHRA_DEV_LAUNCHER_PID";
const UI_PORT: &str = "TETHRA_DEV_UI_PORT";
const BRIDGE_PORT: &str = "TETHRA_DEV_BRIDGE_PORT";
const WINDOW: &str = "TETHRA_DEV_WINDOW";

/// What tells the directory of a profile from any other.
const MARKER: &str = ".tethra-dev-profile";
/// What stands in for the program that opens web pages, from the directory.
const OPENER: &str = "bin/open";
/// Nobody may see this app, so it must not be there for ever either.
const LIFETIME: Duration = Duration::from_secs(2 * 60 * 60);
/// `EX_CONFIG` of sysexits.h.
const NOT_FROM_THE_LAUNCHER: i32 = 78;

static PROFILE: OnceLock<DevProfile> = OnceLock::new();

#[derive(Debug)]
struct DevProfile {
    root: PathBuf,
    launcher: u32,
    ui_port: u16,
    bridge_port: u16,
    /// Whether a person is to see the window.
    visible: bool,
}

/// Ends the process unless the launcher started it. Comes before anything else
/// in the life of the app.
pub fn prepare() {
    let profile = match DevProfile::read(&|name| std::env::var_os(name), parent()) {
        Ok(profile) => PROFILE.get_or_init(|| profile),
        Err(reason) => refuse(&reason),
    };
    if !profile.visible {
        if let Err(reason) = dev_harness::stay_unseen() {
            refuse(&reason);
        }
        end_on_a_panic_of_the_main_thread();
    }
    let (launcher, started) = (profile.launcher, SystemTime::now());
    std::thread::spawn(move || {
        while parent() == launcher && within_lifetime(started, SystemTime::now()) {
            std::thread::sleep(Duration::from_millis(500));
        }
        eprintln!("dev-profile: the launcher is gone or the time is up");
        std::process::exit(0);
    });
}

fn refuse(reason: &str) -> ! {
    eprintln!("dev-profile: {reason}. This build is started by scripts/dev-app.mjs only.");
    std::process::exit(NOT_FROM_THE_LAUNCHER)
}

fn parent() -> u32 {
    std::os::unix::process::parent_id()
}

/// Wall-clock time: a sleeping Mac counts. A clock that was set back has no
/// answer, and then the time is up.
fn within_lifetime(started: SystemTime, now: SystemTime) -> bool {
    now.duration_since(started).is_ok_and(|age| age < LIFETIME)
}

/// A panic of the main thread aborts the process, because it would have to pass
/// through AppKit, and macOS shows a dialog for a process that aborts.
fn end_on_a_panic_of_the_main_thread() {
    let main = std::thread::current().id();
    let report = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        report(panic);
        if std::thread::current().id() == main {
            std::process::exit(101);
        }
    }));
}

fn profile() -> &'static DevProfile {
    PROFILE.get().expect("prepare comes first")
}

pub fn paths() -> Arc<platform_desktop::FixedAppPaths> {
    let root = &profile().root;
    Arc::new(platform_desktop::FixedAppPaths {
        data: root.join("data"),
        cache: root.join("cache"),
    })
}

/// In memory, and gone with the app: never the keychain.
pub fn secrets() -> Arc<dyn platform::SecretStore> {
    Arc::new(platform_desktop::MemorySecretStore::default())
}

/// Opens the profile's vault and hides the window. The last step of the app's
/// own setup; when it fails, the app ends.
pub fn start(app: &tauri::App, vault: &Vault, manager: &SessionManager) -> Result<(), String> {
    let profile = profile();
    let config = app.config();
    let page = config.build.dev_url.as_ref().map(tauri::Url::as_str);
    if !is_our_page(page, profile.ui_port) {
        return Err(format!("the page is {page:?}, not the launcher's own"));
    }
    // WebKit keeps the data of every page below the home directory.
    let home = dev_harness::home_directory();
    if !home
        .canonicalize()
        .is_ok_and(|home| home.starts_with(&profile.root))
    {
        return Err(format!(
            "the page would keep its data in {}",
            home.display()
        ));
    }
    let password = profile.secret("vault-password")?;
    tauri::async_runtime::block_on(vault.create(&password, false))
        .map_err(|error| error.to_string())?;
    manager.set_locked(false);
    // A check may take longer than a person would look away.
    vault.set_idle_timeout_secs(0);
    if profile.visible {
        return Ok(());
    }
    replace_plugins(app.handle()).map_err(|error| error.to_string())?;
    let window = app.get_webview_window("main").ok_or("no main window")?;
    window
        .with_webview(draw_unseen)
        .map_err(|error| error.to_string())?;
    // `stay_unseen` is for every window there will be. This is for each one.
    let later = tauri::plugin::Builder::<tauri::Wry, Option<serde_json::Value>>::new("dev-windows")
        .on_webview_ready(|webview| {
            if let Err(error) = webview.with_webview(draw_unseen) {
                refuse(&error.to_string());
            }
        })
        .build();
    app.handle()
        .plugin(later)
        .map_err(|error| error.to_string())
}

fn draw_unseen(webview: PlatformWebview) {
    let hidden = dev_harness::keep_painting(webview.inner() as usize, webview.ns_window() as usize);
    if let Err(reason) = hidden {
        refuse(&reason);
    }
    give_back(&webview);
}

/// What `with_webview` hands out is retained for whoever asks. Without this the
/// page of a window that is closed would run on.
fn give_back(webview: &PlatformWebview) {
    for object in [webview.inner(), webview.controller(), webview.ns_window()] {
        dev_harness::release(object as usize);
    }
}

/// `localhost` would be answered by whoever listens on `[::1]`, and the page
/// commands the whole app.
fn is_our_page(url: Option<&str>, port: u16) -> bool {
    url.is_some_and(|url| url == format!("http://127.0.0.1:{port}/"))
}

impl DevProfile {
    /// What the launcher said, if it was the launcher that said it.
    fn read(variable: &dyn Fn(&str) -> Option<OsString>, parent: u32) -> Result<Self, String> {
        let text = |name: &str| {
            variable(name)
                .and_then(|value| value.into_string().ok())
                .ok_or_else(|| format!("{name} is not set"))
        };
        let number = |name: &str| {
            let value = text(name)?;
            value
                .parse::<u32>()
                .map_err(|_| format!("{name} is no number"))
        };
        let port = |name: &str| {
            u16::try_from(number(name)?)
                .ok()
                .filter(|port| *port >= 1024)
                .ok_or_else(|| format!("{name} is no port"))
        };
        let root = PathBuf::from(text(DIRECTORY)?);
        check_directory(&root)?;
        for name in ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "TMUX_TMPDIR"] {
            let path = PathBuf::from(text(name)?);
            let climbs = path.components().any(|part| part == Component::ParentDir);
            if climbs || !path.starts_with(&root) {
                return Err(format!("{name} is outside of the profile"));
            }
        }
        // The app opens a web page by the name of a program. The first one of
        // that name has to be the launcher's.
        let opener = root.join(OPENER);
        let first = text("PATH")?.split(':').next().map(PathBuf::from);
        if first.as_deref() != opener.parent() || !opener.is_file() {
            return Err("a web page would open in the browser".into());
        }
        let launcher = number(LAUNCHER)?;
        if launcher != parent {
            return Err("the parent is not the launcher".into());
        }
        let visible = match text(WINDOW)?.as_str() {
            "visible" => true,
            "unseen" => false,
            other => return Err(format!("{WINDOW} is {other:?}")),
        };
        Ok(Self {
            launcher,
            ui_port: port(UI_PORT)?,
            bridge_port: port(BRIDGE_PORT)?,
            visible,
            root,
        })
    }

    fn secret(&self, name: &str) -> Result<SecretString, String> {
        let text = fs::read_to_string(self.root.join(name)).map_err(|error| error.to_string())?;
        Ok(SecretString::new(text))
    }
}

/// Whether `root` is the directory of a profile, and of this user alone.
fn check_directory(root: &Path) -> Result<(), String> {
    let of = |error: std::io::Error| format!("{}: {error}", root.display());
    if !root.is_absolute() {
        return Err(format!("{DIRECTORY} is not absolute"));
    }
    // The path itself, not what a link leads to.
    let directory = fs::symlink_metadata(root).map_err(of)?;
    if !directory.is_dir() {
        return Err(format!("{DIRECTORY} is no directory"));
    }
    if directory.permissions().mode() & 0o777 != 0o700 {
        return Err(format!("{DIRECTORY} is open to others"));
    }
    // A file of this process tells who runs it. It also keeps a second app out.
    let path = root.join("app.pid");
    let mut own = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(of)?;
    write!(own, "{}", std::process::id()).map_err(of)?;
    let user = own.metadata().map_err(of)?.uid();
    if directory.uid() != user {
        return Err(format!("{DIRECTORY} is another user's"));
    }
    for name in [MARKER, "vault-password", "bridge-token"] {
        let file = fs::symlink_metadata(root.join(name)).map_err(|error| {
            format!(
                "{DIRECTORY} has no {name}, or it cannot be read ({})",
                error.kind()
            )
        })?;
        let private = file.permissions().mode() & 0o777 == 0o600;
        if !file.is_file() || !private || file.uid() != user {
            return Err(format!("{name} is not a file of this user alone"));
        }
    }
    Ok(())
}

/// What reaches out of the window is taken away while nobody sees it: a notice
/// or a dialog would be on the screen all the same, and the clipboard is that
/// of the person who sits there.
fn replace_plugins(app: &AppHandle) -> tauri::Result<()> {
    // A plugin takes the place of the one that has its name.
    type Config = Option<serde_json::Value>;
    for name in ["notification", "dialog", "updater", "process"] {
        app.plugin(
            tauri::plugin::Builder::<tauri::Wry, Config>::new(name)
                .invoke_handler(|invoke| {
                    let command = invoke.message.command().to_string();
                    // What the page asks to know whether it may send a notice.
                    if command == "is_permission_granted" {
                        invoke.resolver.resolve(false);
                    } else {
                        invoke
                            .resolver
                            .reject(format!("{command}: not in the dev profile"));
                    }
                    true
                })
                .build(),
        )?;
    }
    let text = Mutex::new(String::new());
    app.plugin(
        tauri::plugin::Builder::<tauri::Wry, Config>::new("clipboard-manager")
            .invoke_handler(move |invoke| clipboard(&text, invoke))
            .build(),
    )
}

/// A clipboard that nobody else has.
fn clipboard(text: &Mutex<String>, invoke: Invoke<tauri::Wry>) -> bool {
    let Invoke {
        message, resolver, ..
    } = invoke;
    let mut text = text.lock().unwrap_or_else(|broken| broken.into_inner());
    match (message.command(), message.payload()) {
        ("read_text", _) => resolver.resolve(text.clone()),
        ("write_text", InvokeBody::Json(arguments)) => {
            *text = arguments["text"].as_str().unwrap_or_default().to_string();
            resolver.resolve(());
        }
        (command, _) => resolver.reject(format!("{command}: not in the dev profile")),
    }
    true
}

/// Where the launcher waits for the page, and the token by which they know
/// each other.
#[derive(Serialize)]
pub struct Bridge {
    port: u16,
    token: String,
}

#[tauri::command]
pub fn dev_bridge() -> Result<Bridge, String> {
    let profile = profile();
    let token = fs::read_to_string(profile.root.join("bridge-token"));
    Ok(Bridge {
        port: profile.bridge_port,
        token: token.map_err(|error| error.to_string())?,
    })
}

/// Unlocks the vault with the password that the launcher made up. The page
/// never has it.
#[tauri::command]
pub async fn dev_unlock(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<VaultStatusDto, String> {
    let password = profile().secret("vault-password")?;
    crate::vault_unlock(app, state, password.expose().to_string()).await
}

/// A picture of the page: a PNG in base64.
#[tauri::command]
pub async fn dev_picture(window: WebviewWindow) -> Result<String, String> {
    let (done, picture) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            dev_harness::snapshot_png(webview.inner() as usize, move |png| {
                let _ = done.send(png);
            });
            give_back(&webview);
        })
        .map_err(|error| error.to_string())?;
    let png = picture.await.map_err(|error| error.to_string())??;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// What could be seen of the app, as the system has it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    /// Whether the launcher was asked for a window that shows.
    visible: bool,
    dock_icon: bool,
    active: bool,
    /// The windows on the screen that are not fully transparent or that take
    /// clicks.
    windows_in_the_way: usize,
}

#[tauri::command]
pub async fn dev_presence(app: AppHandle) -> Result<Presence, String> {
    let (done, answer) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = done.send(dev_harness::presence());
    })
    .map_err(|error| error.to_string())?;
    let presence = answer.await.map_err(|error| error.to_string())?;
    Ok(Presence {
        visible: profile().visible,
        dock_icon: presence.activation_policy == 0,
        active: presence.active,
        windows_in_the_way: presence
            .windows
            .iter()
            .filter(|window| window.alpha > 0.0 || !window.ignores_mouse)
            .count(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// A profile as the launcher makes it, and what it tells the app.
    struct Launched {
        root: PathBuf,
        variables: HashMap<&'static str, String>,
    }

    impl Launched {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("tethra-dev-profile-test-{}", uuid::Uuid::now_v7()));
            let this = Self {
                variables: HashMap::from([
                    (DIRECTORY, root.display().to_string()),
                    (LAUNCHER, "42".into()),
                    (UI_PORT, "15210".into()),
                    (BRIDGE_PORT, "17210".into()),
                    (WINDOW, "unseen".into()),
                    ("HOME", root.join("home").display().to_string()),
                    ("CFFIXED_USER_HOME", root.join("home").display().to_string()),
                    ("TMPDIR", root.join("tmp").display().to_string()),
                    ("TMUX_TMPDIR", root.join("tmux").display().to_string()),
                    ("PATH", format!("{}/bin:/usr/bin:/bin", root.display())),
                ]),
                root,
            };
            fs::create_dir_all(this.root.join("bin")).unwrap();
            this.mode("", 0o700);
            for name in [MARKER, "vault-password", "bridge-token", OPENER] {
                fs::write(this.root.join(name), "x").unwrap();
                this.mode(name, 0o600);
            }
            this
        }

        fn mode(&self, name: &str, mode: u32) {
            fs::set_permissions(self.root.join(name), fs::Permissions::from_mode(mode)).unwrap();
        }

        fn read(&self) -> Result<DevProfile, String> {
            let _ = fs::remove_file(self.root.join("app.pid"));
            DevProfile::read(&|name| self.variables.get(name).map(OsString::from), 42)
        }

        /// The reason why the app does not start after `change`.
        fn refused(change: impl FnOnce(&mut Self)) -> String {
            let mut launched = Self::new();
            change(&mut launched);
            launched.read().unwrap_err()
        }
    }

    impl Drop for Launched {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700));
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn what_the_launcher_made_is_taken() {
        let launched = Launched::new();
        let profile = launched.read().unwrap();
        assert_eq!(profile.root, launched.root);
        assert_eq!((profile.ui_port, profile.bridge_port), (15210, 17210));
        assert!(!profile.visible);
    }

    #[test]
    fn without_the_launcher_the_app_does_not_start() {
        for name in [
            DIRECTORY,
            LAUNCHER,
            UI_PORT,
            BRIDGE_PORT,
            WINDOW,
            "HOME",
            "CFFIXED_USER_HOME",
            "TMPDIR",
            "TMUX_TMPDIR",
            "PATH",
        ] {
            let reason = Launched::refused(|launched| {
                launched.variables.remove(name);
            });
            assert_eq!(reason, format!("{name} is not set"));
        }
        let reason = Launched::refused(|launched| {
            launched.variables.insert(LAUNCHER, "43".into());
        });
        assert_eq!(reason, "the parent is not the launcher");
    }

    #[test]
    fn a_directory_that_others_can_reach_is_refused() {
        let reason = Launched::refused(|launched| launched.mode("", 0o750));
        assert!(reason.contains("open to others"), "{reason}");
        for name in [MARKER, "vault-password", "bridge-token"] {
            let reason = Launched::refused(|launched| launched.mode(name, 0o640));
            assert!(reason.contains(name), "{reason}");
            let reason = Launched::refused(|launched| {
                fs::remove_file(launched.root.join(name)).unwrap();
            });
            assert!(reason.contains(name), "{reason}");
            let reason = Launched::refused(|launched| {
                let file = launched.root.join(name);
                fs::rename(&file, launched.root.join("elsewhere")).unwrap();
                std::os::unix::fs::symlink(launched.root.join("elsewhere"), file).unwrap();
            });
            assert!(reason.contains(name), "{reason}");
        }
    }

    #[test]
    fn a_link_or_a_relative_path_is_no_profile() {
        let launched = Launched::new();
        let link = launched.root.join("link");
        std::os::unix::fs::symlink(&launched.root, &link).unwrap();
        assert!(check_directory(&link).unwrap_err().contains("no directory"));
        assert!(
            check_directory(Path::new("profile"))
                .unwrap_err()
                .contains("not absolute")
        );
    }

    #[test]
    fn a_second_app_is_refused() {
        let launched = Launched::new();
        launched.read().unwrap();
        assert!(check_directory(&launched.root).is_err());
    }

    #[test]
    fn nothing_of_the_person_is_within_reach() {
        for name in ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "TMUX_TMPDIR"] {
            let reason = Launched::refused(|launched| {
                // The name of the profile alone does not make it one of its.
                let outside = format!("{}-other", launched.root.display());
                launched.variables.insert(name, outside);
            });
            assert_eq!(reason, format!("{name} is outside of the profile"));
            let reason = Launched::refused(|launched| {
                let above = format!("{}/home/../..", launched.root.display());
                launched.variables.insert(name, above);
            });
            assert_eq!(reason, format!("{name} is outside of the profile"));
        }
        let reason = Launched::refused(|launched| {
            let path = format!("/usr/bin:{}/bin", launched.root.display());
            launched.variables.insert("PATH", path);
        });
        assert_eq!(reason, "a web page would open in the browser");
        let reason = Launched::refused(|launched| {
            fs::remove_file(launched.root.join(OPENER)).unwrap();
        });
        assert_eq!(reason, "a web page would open in the browser");
    }

    #[test]
    fn only_the_literal_address_is_our_page() {
        assert!(is_our_page(Some("http://127.0.0.1:15210/"), 15210));
        for other in [
            "http://localhost:15210/",
            "http://[::1]:15210/",
            "http://127.0.0.1:15211/",
            "https://127.0.0.1:15210/",
            "http://127.0.0.1:15210/other",
            "http://127.0.0.1:15210@example.com/",
        ] {
            assert!(!is_our_page(Some(other), 15210), "{other}");
        }
        assert!(!is_our_page(None, 15210));
    }

    #[test]
    fn the_time_is_up_after_two_hours() {
        let started = SystemTime::now();
        let after = |seconds| started + Duration::from_secs(seconds);
        assert!(within_lifetime(started, after(7199)));
        assert!(!within_lifetime(started, after(7200)));
        assert!(!within_lifetime(after(1), started));
    }
}
