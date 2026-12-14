//! Starts a shell of this machine with the app's hook in it, and otherwise as
//! the system's own terminal would. What the shell is told to do comes from
//! the core (`local_shell_plan`); here are the parts that need this machine:
//! its environment, and a directory to put the start-up files into.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use platform::ShellSpec;
use ssh_client_core::terminal::{HookShell, LocalShellPlan, local_shell_plan};
use uuid::Uuid;

use crate::session_cmds::secret_variable;

/// The directory a shell is asked to start in, if it can: a shell whose
/// directory has gone, or lets nobody in, would not start at all.
pub fn start_directory(dir: &str) -> Option<PathBuf> {
    let path = PathBuf::from(dir);
    // Its own entry `.` is found only by who may enter it.
    let enters = path.is_absolute() && path.join(".").is_dir();
    enters.then_some(path)
}

/// Wrap a local [`ShellSpec`] so that the shell loads the app's hook.
///
/// A shell without a hook (`sh`, `fish`) is started as asked, and so is any
/// shell whose start-up files cannot be written: it then reports no commands,
/// and nothing else is missing. `prompt_row` asks the hook for an empty row
/// between a command and the next prompt.
pub fn wrap_local_shell(spec: ShellSpec, prompt_row: bool) -> ShellSpec {
    let home = platform_desktop::home_dir().ok();
    wrap(spec, prompt_row, home.as_deref(), &|name| {
        std::env::var_os(name)
    })
}

/// `inherited` is what the shell would find in its environment, were it not
/// for `spec.env`.
fn wrap(
    mut spec: ShellSpec,
    prompt_row: bool,
    home: Option<&Path>,
    inherited: &dyn Fn(&str) -> Option<OsString>,
) -> ShellSpec {
    add_to_environment(&mut spec.env, inherited);
    let Some(shell) = hook_shell(&spec.program) else {
        return spec;
    };
    match prepare(shell, &spec, home, inherited) {
        Ok(mut plan) => {
            if prompt_row {
                plan = plan.with_prompt_row();
            }
            spec.args = plan.args;
            spec.env.extend(plan.env);
        }
        Err(error) => tracing::warn!(%error, "the shell starts without its hook"),
    }
    spec
}

/// The shell `program` is, if there is a hook for it.
fn hook_shell(program: &Path) -> Option<HookShell> {
    let name = program.file_name()?.to_str()?.to_ascii_lowercase();
    if name.contains("pwsh") || name.contains("powershell") {
        Some(HookShell::PowerShell)
    } else if name.contains("zsh") {
        Some(HookShell::Zsh)
    } else if name.contains("bash") {
        Some(HookShell::Bash)
    } else {
        None
    }
}

/// Make the plan for `shell` and write its files.
fn prepare(
    shell: HookShell,
    spec: &ShellSpec,
    home: Option<&Path>,
    inherited: &dyn Fn(&str) -> Option<OsString>,
) -> io::Result<LocalShellPlan> {
    let home = home.ok_or_else(|| io::Error::other("no home directory"))?;
    let app_dir = home.join(".tethra");
    let dir = app_dir.join("shell");

    let zdotdir = variable(&spec.env, inherited, "ZDOTDIR")
        .filter(|value| !is_start_up_directory(Path::new(value), &dir))
        .map(text)
        .transpose()?;
    let login = spec.args.iter().any(|arg| arg == "-l" || arg == "--login");
    let dir_text = text(dir.clone().into_os_string())?;
    let mut plan = local_shell_plan(shell, &dir_text, zdotdir.as_deref(), login);

    private_directory(&app_dir, OpenToOthers::Close)?;
    private_directory(&dir, OpenToOthers::Refuse)?;
    for (name, content) in &plan.files {
        private_file(&dir, name, content)?;
    }
    // Only now: these files take it out of the shell's environment again.
    plan.env.extend(secret_variable(shell, &plan.files));
    Ok(plan)
}

/// Whether `path` is a directory of start-up files the app made: the one it
/// uses, or the one releases up to 0.5.1 made. Those left it in `ZDOTDIR`, so
/// an app started from one of their tabs has it from there.
fn is_start_up_directory(path: &Path, dir: &Path) -> bool {
    path == dir || path.ends_with("tethra-shell-integration/zdot")
}

/// A shell's environment is made of strings here.
fn text(value: OsString) -> io::Result<String> {
    value
        .into_string()
        .map_err(|_| io::Error::other("a path is not valid Unicode"))
}

/// What the shell will find under `name`.
fn variable(
    env: &[(String, String)],
    inherited: &dyn Fn(&str) -> Option<OsString>,
    name: &str,
) -> Option<OsString> {
    let own = env.iter().rev().find(|(key, _)| key == name);
    own.map(|(_, value)| value.into())
        .or_else(|| inherited(name))
}

/// What every shell is told, with a hook or without.
fn add_to_environment(
    env: &mut Vec<(String, String)>,
    inherited: &dyn Fn(&str) -> Option<OsString>,
) {
    if !env.iter().any(|(key, _)| key == "COLORTERM") {
        env.push(("COLORTERM".into(), "truecolor".into()));
    }
    // An app that was started from another terminal inherits that one's name,
    // and start-up files act on it: macOS has some for Terminal.app alone.
    env.push(("TERM_PROGRAM".into(), "Tethra".into()));
    env.push((
        "TERM_PROGRAM_VERSION".into(),
        env!("CARGO_PKG_VERSION").into(),
    ));
    // An app started from the Dock inherits no locale, and without one a
    // program takes every letter outside ASCII for a byte it cannot print.
    let has_locale = ["LC_ALL", "LC_CTYPE", "LANG"]
        .iter()
        .any(|name| variable(env, inherited, name).is_some_and(|value| !value.is_empty()));
    if cfg!(unix) && !has_locale {
        let locale = if cfg!(target_os = "macos") {
            "en_US.UTF-8"
        } else {
            "C.UTF-8"
        };
        env.push(("LANG".into(), locale.into()));
    }
    // Its PATH is minimal as well: prepend Homebrew, so that detect/install
    // helpers and child shells see the same tools as in Terminal.app.
    prepend_common_path(env, inherited);
}

fn prepend_common_path(
    env: &mut Vec<(String, String)>,
    inherited: &dyn Fn(&str) -> Option<OsString>,
) {
    let extras = [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/local/sbin",
    ];
    let current = variable(env, inherited, "PATH").unwrap_or_default();
    let mut parts: Vec<String> = extras
        .iter()
        .filter(|p| PathBuf::from(p).is_dir())
        .map(|p| (*p).to_string())
        .collect();
    for part in std::env::split_paths(&current) {
        let s = part.to_string_lossy().into_owned();
        if !s.is_empty() && !parts.iter().any(|p| p == &s) {
            parts.push(s);
        }
    }
    // With the system's separator, which on Windows is not a colon.
    let joined = std::env::join_paths(parts)
        .ok()
        .and_then(|path| path.into_string().ok());
    let Some(joined) = joined else {
        return;
    };
    if let Some((_, value)) = env.iter_mut().find(|(k, _)| k == "PATH") {
        *value = joined;
    } else {
        env.push(("PATH".into(), joined));
    }
}

/// What to do about a directory that others can write to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenToOthers {
    /// Take that right from them. Scripts of the app make this directory too,
    /// with the permissions the user's umask gives.
    Close,
    /// Do not use it. Only this module makes it, and never like that.
    Refuse,
}

/// Make sure that `path` is a directory of the user's that nobody else can
/// write to. Shells execute what is in there: whoever can add a file to it,
/// or put another directory in its place, can act as the user.
#[cfg(unix)]
fn private_directory(path: &Path, open_to_others: OpenToOthers) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    match fs::DirBuilder::new().mode(0o700).create(path) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    // The user may keep the app's directory elsewhere and link to it. The one
    // inside is this module's own, and a link in its place is somebody else's.
    let found = match open_to_others {
        OpenToOthers::Close => fs::metadata(path)?,
        OpenToOthers::Refuse => fs::symlink_metadata(path)?,
    };
    if !found.is_dir() || found.uid() != current_user()? {
        return Err(io::Error::other("not a directory of the user's"));
    }
    let mode = found.mode() & 0o7777;
    if mode & 0o022 != 0 {
        if open_to_others == OpenToOthers::Refuse {
            return Err(io::Error::other("others can write to the directory"));
        }
        fs::set_permissions(path, fs::Permissions::from_mode(mode & !0o022))?;
    }
    Ok(())
}

/// Elsewhere a directory in the user's profile is the user's alone.
#[cfg(not(unix))]
fn private_directory(path: &Path, _open_to_others: OpenToOthers) -> io::Result<()> {
    fs::create_dir_all(path)
}

/// The user this process acts as: the owner of a pipe it has just made. The
/// standard library has no call that says it.
#[cfg(unix)]
fn current_user() -> io::Result<u32> {
    use std::os::{fd::OwnedFd, unix::fs::MetadataExt};

    let (reader, _writer) = io::pipe()?;
    Ok(fs::File::from(OwnedFd::from(reader)).metadata()?.uid())
}

/// Make sure that the file `name` of `dir` holds `content` and that nobody but
/// the user can change it. One that is right stays. Any other is replaced in
/// one step: a shell that starts meanwhile reads the old one or the new one,
/// never half of one.
fn private_file(dir: &Path, name: &str, content: &str) -> io::Result<()> {
    let path = dir.join(name);
    if is_the_users_alone(&path).unwrap_or(false)
        && fs::read(&path).is_ok_and(|now| now == content.as_bytes())
    {
        return Ok(());
    }
    let new = dir.join(format!(".new-{}", Uuid::now_v7()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options
        .open(&new)
        .and_then(|mut file| file.write_all(content.as_bytes()))
        .and_then(|()| fs::rename(&new, &path));
    if written.is_err() {
        let _ = fs::remove_file(&new);
    }
    written
}

/// Whether `path` is a file, no link to one, that only the user can write to.
#[cfg(unix)]
fn is_the_users_alone(path: &Path) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;

    let found = fs::symlink_metadata(path)?;
    Ok(found.is_file() && found.uid() == current_user()? && found.mode() & 0o022 == 0)
}

#[cfg(not(unix))]
fn is_the_users_alone(_path: &Path) -> io::Result<bool> {
    Ok(true)
}

#[cfg(all(test, unix))]
mod tests;
