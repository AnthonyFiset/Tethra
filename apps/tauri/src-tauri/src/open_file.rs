//! Opens a file that a program has named in a terminal of this computer, as
//! text in an editor, or shows it in the Finder.
//!
//! Whoever ran in the terminal chose the path, and may have made the file. So
//! nothing here hands a file to the program that is registered for its type:
//! that would run a script or an app, and a web page would call home. A file
//! is opened as text by an editor that is named here, and everything that is
//! no text, folders included, is only shown: an app is a folder too, and
//! opening it would start it. Paths are arguments of a program, never a part
//! of a command that a shell reads.
//!
//! On macOS alone. The other systems have no opener of which this can be said
//! without knowing what is installed, so paths are no links there.

use std::{
    ffi::OsString,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

use serde::Serialize;
use tauri::State;
use ts_rs::TS;

use crate::{AppState, session_cmds::refuse_locked};

/// What is looked up at once at most. The page asks for the line under the
/// pointer, or, for the keyboard, for the lines on the screen.
const MOST: usize = 512;

/// The longest path that macOS takes.
const LONGEST: usize = 1024;

/// How many questions wait for a disk at once. One whose server has gone
/// answers none of them, and every one holds a thread that all of the app
/// takes its threads from.
const WAITING: usize = 8;

/// How much of a file is read to tell whether it is text.
const LOOK: u64 = 8 * 1024;

/// A file or a folder that is there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    rename_all = "camelCase",
    export_to = "../../../ui/src/lib/generated/"
)]
pub struct FoundFileDto {
    /// Its real path: absolute, with every link on the way followed. This is
    /// what is shown, and what is opened.
    pub path: String,
    pub folder: bool,
    /// The text editor of macOS would show what its text describes, so there
    /// it is shown in the Finder.
    pub formatted: bool,
}

/// A program that can be chosen for files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Editor {
    /// The one that macOS has for plain text.
    Text,
    Vscode,
    Cursor,
    Zed,
    /// Nothing is opened: the file is shown in its folder.
    Finder,
}

impl Editor {
    const ALL: [Self; 5] = [
        Self::Text,
        Self::Vscode,
        Self::Cursor,
        Self::Zed,
        Self::Finder,
    ];

    /// As the preference of the page names it (lib/prefs.ts).
    fn id(self) -> &'static str {
        match self {
            Self::Text => "textEditor",
            Self::Vscode => "vscode",
            Self::Cursor => "cursor",
            Self::Zed => "zed",
            Self::Finder => "finder",
        }
    }

    /// The program in its bundle that opens a file at a line, from the folder
    /// the app is in.
    fn program(self) -> Option<&'static str> {
        match self {
            Self::Text | Self::Finder => None,
            Self::Vscode => Some("Visual Studio Code.app/Contents/Resources/app/bin/code"),
            Self::Cursor => Some("Cursor.app/Contents/Resources/app/bin/cursor"),
            Self::Zed => Some("Zed.app/Contents/MacOS/cli"),
        }
    }

    /// Where that program is, if the app is installed.
    fn installed(self, folders: &[PathBuf]) -> Option<PathBuf> {
        let program = self.program()?;
        folders
            .iter()
            .map(|folder| folder.join(program))
            .find(|program| program.is_file())
    }
}

/// The folders apps are installed in. The copy of the app that tests run has
/// its own home, and sees the apps in there alone: none of its tests may open
/// a program on the screen of whoever sits there.
fn app_folders() -> Vec<PathBuf> {
    let mut folders = Vec::new();
    if !cfg!(feature = "dev-profile") {
        folders.push(PathBuf::from("/Applications"));
    }
    folders.extend(home().map(|home| home.join("Applications")));
    folders
}

fn home() -> Option<PathBuf> {
    platform_desktop::home_dir().ok()
}

/// What a file can be opened with, in the order to offer it; nothing where
/// paths are no links.
#[tauri::command]
pub fn file_editors() -> Vec<&'static str> {
    if !cfg!(target_os = "macos") {
        return Vec::new();
    }
    offered(&app_folders())
}

fn offered(folders: &[PathBuf]) -> Vec<&'static str> {
    Editor::ALL
        .into_iter()
        .filter(|editor| editor.program().is_none() || editor.installed(folders).is_some())
        .map(Editor::id)
        .collect()
}

/// Which of `paths` are there, each as it stands in the output. A relative one
/// is looked up in `folder`, where the command ran, and then at the top of the
/// repository around it, from where git and compilers count.
#[tauri::command]
pub async fn find_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
    folder: Option<String>,
) -> Result<Vec<Option<FoundFileDto>>, String> {
    refuse_locked(&state.manager)?;
    let none = vec![None; paths.len()];
    if !cfg!(target_os = "macos") {
        return Ok(none);
    }
    static QUESTIONS: AtomicUsize = AtomicUsize::new(0);
    let Some(place) = Waiting::among(&QUESTIONS) else {
        return Ok(none);
    };
    // A disk that is slow to answer holds up nothing else.
    let found = tauri::async_runtime::spawn_blocking(move || {
        let _place = place;
        let home = home();
        find(&paths, folder.as_deref().map(Path::new), home.as_deref())
    });
    Ok(found.await.unwrap_or(none))
}

/// The place of a question among those that wait, until it is dropped.
struct Waiting(&'static AtomicUsize);

impl Waiting {
    /// None when there are enough already.
    fn among(all: &'static AtomicUsize) -> Option<Self> {
        let place = Self(all);
        (all.fetch_add(1, Ordering::Relaxed) < WAITING).then_some(place)
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn find(paths: &[String], folder: Option<&Path>, home: Option<&Path>) -> Vec<Option<FoundFileDto>> {
    let folder = folder.filter(|folder| is_ours(folder));
    let mut top: Option<Option<&Path>> = None;
    paths
        .iter()
        .enumerate()
        .map(|(index, written)| {
            if index >= MOST
                || written.is_empty()
                || written.len() > LONGEST
                || written.chars().any(char::is_control)
            {
                return None;
            }
            if let Some(below) = written.strip_prefix("~/") {
                return look(&home?.join(below.trim_start_matches('/')));
            }
            let path = Path::new(written);
            if path.is_absolute() {
                return look(path);
            }
            let folder = folder?;
            look(&folder.join(path)).or_else(|| {
                let top = top.get_or_insert_with(|| {
                    folder
                        .ancestors()
                        .find(|folder| folder.join(".git").exists())
                });
                top.filter(|top| *top != folder)
                    .and_then(|top| look(&top.join(path)))
            })
        })
        .collect()
}

/// Whether a path can be asked for without more than this computer's disks. A
/// name below these can have macOS connect to the server that it names.
fn is_ours(path: &Path) -> bool {
    /// Where the disk with everything of the user is mounted besides.
    const DATA: [&str; 3] = ["system", "volumes", "data"];
    let parts: Vec<String> = path
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .map(|part| part.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    let Some(("/", below)) = parts
        .split_first()
        .map(|(root, below)| (root.as_str(), below))
    else {
        return false;
    };
    let below =
        if below.len() >= DATA.len() && below.iter().zip(DATA).all(|(part, data)| part == data) {
            &below[DATA.len()..]
        } else {
            below
        };
    // What begins with a dot there is the system's: `/.nofollow/home` and
    // `/.resolve/1/home` are other names of `/home`, and `/.vol` has a number
    // for every folder.
    !below.first().is_some_and(|first| {
        first.starts_with('.') || ["net", "network", "home"].contains(&first.as_str())
    })
}

/// `path` without the links in it. Each is followed here and not by the
/// system, which would go on to a place that is not ours before saying so.
fn real_path(path: &Path) -> Option<PathBuf> {
    /// As many links as macOS follows.
    const LINKS: usize = 32;
    let parts = |path: &Path| -> Vec<OsString> {
        let parts = path.components().rev();
        parts.map(|part| part.as_os_str().to_owned()).collect()
    };
    let mut left = parts(path);
    let mut real = PathBuf::new();
    let mut links = 0;
    while let Some(part) = left.pop() {
        if part == ".." {
            real.pop();
            continue;
        }
        let next = real.join(&part);
        if !is_ours(&next) {
            return None;
        }
        if next.symlink_metadata().ok()?.is_symlink() {
            links += 1;
            if links > LINKS {
                return None;
            }
            left.extend(parts(&next.read_link().ok()?));
        } else {
            real = next;
        }
    }
    // For the names as they are on the disk, upper and lower case included.
    real.canonicalize().ok().filter(|real| is_ours(real))
}

fn look(path: &Path) -> Option<FoundFileDto> {
    let real = is_ours(path).then(|| real_path(path))??;
    let found = real.metadata().ok()?;
    // No pipes, sockets and devices: to read one can do something or wait for ever.
    if !found.is_file() && !found.is_dir() {
        return None;
    }
    let path = real.to_str()?;
    // A link can lead to a name that would be two lines, shown or copied.
    if path.chars().any(char::is_control) {
        return None;
    }
    Some(FoundFileDto {
        path: path.to_owned(),
        folder: found.is_dir(),
        formatted: found.is_file() && has_extension(&real, &FORMATTED),
    })
}

/// Opens a file that `find_files` has found, at a line if one is given, or
/// shows it in the Finder: a folder, what is no text, and everything if that
/// is what `editor` says. An editor that is gone gives way to the one of macOS.
#[tauri::command]
pub async fn open_file(
    state: State<'_, AppState>,
    path: String,
    line: Option<u32>,
    column: Option<u32>,
    editor: String,
) -> Result<(), String> {
    refuse_locked(&state.manager)?;
    if !cfg!(target_os = "macos") {
        return Err("files are opened on macOS only".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let editor = Editor::ALL
            .into_iter()
            .find(|each| each.id() == editor)
            .unwrap_or(Editor::Text);
        let place = line.map(|line| (line, column));
        let (program, arguments) = opener(Path::new(&path), place, editor, &app_folders())?;
        let mut child = Command::new(program)
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| error.to_string())?;
        // Until somebody waits for it, what is left of it stays in the process table.
        std::thread::spawn(move || child.wait());
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// The program that opens or shows the file at `path`, and its arguments.
fn opener(
    path: &Path,
    place: Option<(u32, Option<u32>)>,
    editor: Editor,
    folders: &[PathBuf],
) -> Result<(PathBuf, Vec<OsString>), String> {
    let found = look(path).ok_or("the file is not there any more")?;
    // The user has seen a path and clicked it. Something else may stand there now.
    if Path::new(&found.path) != path {
        return Err("another file has taken its place".into());
    }
    // `open` is found as every program is: the copy of the app that tests run
    // has one of its own ahead of the system's.
    let mac = |option: &str| ("open".into(), vec![option.into(), path.into()]);
    if found.folder || editor == Editor::Finder || !is_text(path) {
        return Ok(mac("-R"));
    }
    let installed = editor.installed(folders);
    // A workspace file is not shown by these editors but acted on.
    let Some(program) = installed.filter(|_| !has_extension(path, &["code-workspace"])) else {
        return Ok(mac(if found.formatted { "-R" } else { "-t" }));
    };
    // With a line, these editors take every number between colons out of the
    // name: `x.code-workspace:1` would be opened as a workspace, and `folder:1`
    // as a folder.
    let plain = !found.path.contains(':');
    let Some((line, column)) = place.filter(|_| plain) else {
        return Ok((program, vec![path.into()]));
    };
    let mut at = OsString::from(path);
    at.push(format!(":{line}"));
    if let Some(column) = column {
        at.push(format!(":{column}"));
    }
    let arguments = match editor {
        Editor::Vscode | Editor::Cursor => vec!["--goto".into(), at],
        _ => vec![at],
    };
    Ok((program, arguments))
}

/// What TextEdit opens as a document and not as text, with the pictures that
/// it names fetched from wherever they are.
const FORMATTED: [&str; 21] = [
    "html",
    "htm",
    "shtml",
    "shtm",
    "xhtml",
    "xhtm",
    "xht",
    "webarchive",
    "rtf",
    "rtfd",
    "doc",
    "docx",
    "docm",
    "odt",
    "ott",
    "sxw",
    "sdw",
    "stw",
    "dot",
    "wordml",
    "svg",
];

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension().is_some_and(|own| {
        extensions
            .iter()
            .any(|extension| own.eq_ignore_ascii_case(extension))
    })
}

/// Whether a file looks like text: no text has a zero byte near its start.
fn is_text(path: &Path) -> bool {
    let mut start = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(LOOK).read_to_end(&mut start))
        .is_ok_and(|_| !start.contains(&0))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::os::unix::{ffi::OsStrExt, fs::symlink};

    /// A folder of its own, gone with the test.
    struct Lab(PathBuf);

    impl Lab {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("tethra-files-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            Self(root.canonicalize().unwrap())
        }

        fn file(&self, name: &str, contents: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, contents).unwrap();
            path
        }

        /// What is found of `paths` from the folder `from`, below the root.
        fn find(&self, from: &str, paths: &[&str]) -> Vec<Option<String>> {
            let paths: Vec<String> = paths.iter().map(ToString::to_string).collect();
            find(&paths, Some(&self.0.join(from)), Some(&self.0.join("home")))
                .into_iter()
                .map(|found| {
                    found.map(|found| {
                        let mark = if found.folder { "/" } else { "" };
                        let below = found.path.strip_prefix(self.0.to_str().unwrap());
                        format!("{}{mark}", below.unwrap_or(&found.path))
                    })
                })
                .collect()
        }
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn some(path: &str) -> Option<String> {
        Some(path.into())
    }

    #[test]
    fn paths_are_looked_up_where_the_command_ran() {
        let lab = Lab::new();
        for name in [
            "w/src/app.ts",
            "w/a b.txt",
            "w/-rf",
            "home/notes.md",
            "w/ü.txt",
        ] {
            lab.file(name, b"text");
        }
        let absolute = format!("{}/w/src/../src/app.ts", lab.0.display());
        assert_eq!(
            lab.find(
                "w",
                &[
                    "src/app.ts",
                    "./src/app.ts",
                    &absolute,
                    "src",
                    "a b.txt",
                    "-rf",
                    "ü.txt",
                    "~/notes.md",
                    "../home",
                    "no.ts",
                    "",
                    "~",
                    "~root/x",
                    "src/app.ts\n",
                    "a\0b",
                    "\u{1b}[0m",
                    "src/app.ts/",
                ],
            ),
            [
                some("/w/src/app.ts"),
                some("/w/src/app.ts"),
                some("/w/src/app.ts"),
                some("/w/src/"),
                some("/w/a b.txt"),
                some("/w/-rf"),
                some("/w/ü.txt"),
                some("/home/notes.md"),
                some("/home/"),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                some("/w/src/app.ts"),
            ]
        );
        // One whose name would be two lines in what is shown about it.
        lab.file("w/two\nlines.txt", b"text");
        assert_eq!(
            lab.find("w", &["two\nlines.txt", "lines.txt"]),
            [None, None]
        );
        // Without a folder that the shell has vouched for, only what needs none.
        let all = ["src/app.ts".to_owned(), absolute];
        for folder in [
            None,
            Some(Path::new("w")),
            Some(Path::new("/net/evil.test")),
        ] {
            let found = find(&all, folder, None);
            assert!(found[0].is_none() && found[1].is_some(), "{folder:?}");
        }
    }

    #[test]
    fn git_and_compilers_count_from_the_top_of_the_repository() {
        let lab = Lab::new();
        lab.file("w/.git", b"gitdir: elsewhere");
        lab.file("w/src/main.rs", b"fn main() {}");
        lab.file("w/crates/one/src/lib.rs", b"");
        lab.file("outside.rs", b"");
        assert_eq!(
            lab.find(
                "w/crates/one",
                &[
                    "src/main.rs",
                    "src/lib.rs",
                    "crates/one/src/lib.rs",
                    "outside.rs"
                ],
            ),
            [
                some("/w/src/main.rs"),
                some("/w/crates/one/src/lib.rs"),
                some("/w/crates/one/src/lib.rs"),
                None,
            ]
        );
    }

    #[test]
    fn a_link_is_followed_before_anything_is_shown() {
        let lab = Lab::new();
        lab.file("elsewhere/secret.txt", b"text");
        lab.file("w/real.txt", b"text");
        std::fs::create_dir_all(lab.0.join("w")).unwrap();
        symlink("../elsewhere/secret.txt", lab.0.join("w/readme.txt")).unwrap();
        symlink("/net/evil.test/share", lab.0.join("w/share")).unwrap();
        symlink("nowhere", lab.0.join("w/broken")).unwrap();
        assert_eq!(
            lab.find("w", &["readme.txt", "share", "broken"]),
            [some("/elsewhere/secret.txt"), None, None]
        );
        // Nor does one lead to a name that would be shown or copied as two lines.
        lab.file("w/two\nlines.txt", b"text");
        symlink("two\nlines.txt", lab.0.join("w/one.txt")).unwrap();
        assert_eq!(lab.find("w", &["one.txt"]), [None]);
        symlink("round", lab.0.join("w/round")).unwrap();
        symlink("/", lab.0.join("w/top")).unwrap();
        symlink("./../w/top/etc", lab.0.join("w/etc")).unwrap();
        assert_eq!(
            lab.find("w", &["round", "etc/hosts", "top/../etc/hosts"]),
            [None, some("/private/etc/hosts"), some("/private/etc/hosts")]
        );
        // Only the path that was shown is opened.
        let none = &[][..];
        let link = lab.0.join("w/readme.txt");
        assert!(opener(&link, None, Editor::Text, none).is_err());
        // Nor what takes the place of a file between the look and the click.
        let real = lab.0.join("w/real.txt");
        assert!(opener(&real, None, Editor::Text, none).is_ok());
        std::fs::remove_file(&real).unwrap();
        symlink("../elsewhere/secret.txt", &real).unwrap();
        assert!(opener(&real, None, Editor::Text, none).is_err());
        std::fs::remove_file(&real).unwrap();
        assert!(opener(&real, None, Editor::Text, none).is_err());
    }

    #[test]
    fn nothing_that_needs_a_server_or_that_waits_is_asked_for() {
        for path in [
            "/net/h/x",
            "/Net/h",
            "/network/Servers/h",
            "/home/h",
            "/../net/h",
            "/.nofollow/home/h",
            "/.nofollow/System/Volumes/Data/home/h",
            "/.resolve/1/home/h",
            "/.vol/1/2/h",
            "w/x",
            "",
        ] {
            assert!(!is_ours(Path::new(path)), "{path}");
        }
        for path in [
            "/",
            "/Users/x",
            "/./Users",
            "/private/net/x",
            "/etc/hosts",
            "/System/Volumes/Data",
            "/System/Net",
            "/System/Volumes/Data/Users/x",
        ] {
            assert!(is_ours(Path::new(path)), "{path}");
        }
        assert_eq!(look(Path::new("/dev/null")), None);
        assert_eq!(look(Path::new("/dev/zero")), None);
        let many = vec!["/etc".to_owned(); MOST + 1];
        let found = find(&many, None, None);
        assert!(found[MOST - 1].is_some() && found[MOST].is_none());
        assert_eq!(find(&["/".repeat(LONGEST + 1)], None, None), [None]);
    }

    #[test]
    fn a_disk_that_does_not_answer_holds_a_few_questions_and_no_more() {
        static ALL: AtomicUsize = AtomicUsize::new(0);
        let mut waiting: Vec<_> = (0..WAITING).map(|_| Waiting::among(&ALL)).collect();
        assert!(waiting.iter().all(Option::is_some));
        assert!(Waiting::among(&ALL).is_none() && Waiting::among(&ALL).is_none());
        waiting.pop();
        assert!(Waiting::among(&ALL).is_some());
        drop(waiting);
        assert_eq!(ALL.load(Ordering::Relaxed), 0);
    }

    /// The program and its arguments, the root of the lab cut off.
    fn opened(lab: &Lab, name: &str, place: Option<(u32, Option<u32>)>, editor: Editor) -> String {
        let path = lab.0.join(name);
        let (program, arguments) = opener(&path, place, editor, &[lab.0.join("Apps")]).unwrap();
        let mut words = vec![program.display().to_string()];
        words.extend(
            arguments
                .iter()
                .map(|word| word.to_string_lossy().into_owned()),
        );
        // The path is one argument, and starts as a path does.
        assert!(
            arguments
                .last()
                .unwrap()
                .as_bytes()
                .starts_with(path.as_os_str().as_bytes())
        );
        words.join(" | ").replace(lab.0.to_str().unwrap(), "")
    }

    fn install(lab: &Lab) {
        for editor in Editor::ALL {
            if let Some(program) = editor.program() {
                lab.file(&format!("Apps/{program}"), b"");
            }
        }
    }

    #[test]
    fn files_are_opened_as_text_and_never_as_what_they_are() {
        let lab = Lab::new();
        // What would run, or call home, if it were opened as what it is.
        for name in [
            "x.command",
            "x.terminal",
            "x.webloc",
            "x.sh",
            "x.py",
            "x.inetloc",
            "x.url",
        ] {
            lab.file(name, b"#!/bin/sh\ntouch ran\n");
            assert_eq!(
                opened(&lab, name, None, Editor::Text),
                format!("open | -t | /{name}")
            );
        }
        for name in [
            "x.html",
            "x.HTM",
            "x.shtm",
            "x.xhtm",
            "x.rtf",
            "x.webarchive",
            "x.svg",
        ] {
            lab.file(name, b"<img src=http://example.com/x>");
            assert!(look(&lab.0.join(name)).unwrap().formatted, "{name}");
            assert_eq!(
                opened(&lab, name, None, Editor::Text),
                format!("open | -R | /{name}")
            );
        }
        for name in ["X.app", "x.workflow", "folder"] {
            std::fs::create_dir_all(lab.0.join(name).join("Contents/MacOS")).unwrap();
            install(&lab);
            for editor in Editor::ALL {
                assert_eq!(
                    opened(&lab, name, Some((3, None)), editor),
                    format!("open | -R | /{name}")
                );
            }
        }
        lab.file("x.png", b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR");
        assert_eq!(
            opened(&lab, "x.png", None, Editor::Vscode),
            "open | -R | /x.png"
        );
        lab.file("notes.txt", b"");
        assert_eq!(
            opened(&lab, "notes.txt", None, Editor::Finder),
            "open | -R | /notes.txt"
        );
    }

    #[test]
    fn an_editor_gets_the_line_where_it_takes_one() {
        let lab = Lab::new();
        let name = "-a b;$(x)`y`&'z'.ts";
        lab.file(name, b"text");
        let code = "/Apps/Visual Studio Code.app/Contents/Resources/app/bin/code";
        // Not installed: the one of macOS, which takes no line.
        let at = Some((12, Some(5)));
        assert_eq!(
            opened(&lab, name, at, Editor::Vscode),
            format!("open | -t | /{name}")
        );
        assert_eq!(offered(&[lab.0.join("Apps")]), ["textEditor", "finder"]);
        install(&lab);
        assert_eq!(
            offered(&[lab.0.join("None"), lab.0.join("Apps")]),
            ["textEditor", "vscode", "cursor", "zed", "finder"]
        );
        assert_eq!(
            opened(&lab, name, at, Editor::Text),
            format!("open | -t | /{name}")
        );
        assert_eq!(
            opened(&lab, name, at, Editor::Vscode),
            format!("{code} | --goto | /{name}:12:5")
        );
        assert_eq!(
            opened(&lab, name, None, Editor::Vscode),
            format!("{code} | /{name}")
        );
        assert_eq!(
            opened(&lab, name, Some((12, None)), Editor::Cursor),
            format!("/Apps/Cursor.app/Contents/Resources/app/bin/cursor | --goto | /{name}:12")
        );
        assert_eq!(
            opened(&lab, name, at, Editor::Zed),
            format!("/Apps/Zed.app/Contents/MacOS/cli | /{name}:12:5")
        );
        // A name with a number of its own: no line is given, so that nothing
        // of the name is taken for one.
        for name in [
            "x.code-workspace:1",
            "folder:7",
            "a:5:b.ts",
            "x.code-workspace:",
        ] {
            lab.file(name, b"text");
            for editor in [Editor::Vscode, Editor::Cursor, Editor::Zed] {
                let opened = opened(&lab, name, at, editor);
                assert!(opened.ends_with(&format!(" | /{name}")), "{opened}");
                assert!(!opened.contains("--goto"), "{opened}");
            }
        }
        // Its text is wanted, not the folders it lists.
        lab.file("x.code-workspace", b"{}");
        assert_eq!(
            opened(&lab, "x.code-workspace", None, Editor::Vscode),
            "open | -t | /x.code-workspace"
        );
        lab.file("page.html", b"<p>");
        assert_eq!(
            opened(&lab, "page.html", None, Editor::Vscode),
            format!("{code} | /page.html")
        );
    }
}
