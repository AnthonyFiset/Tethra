//! Files that a project's shell reads once: the agent's keys, and the text
//! that starts the agent.
//!
//! Each is made on the machine where that shell runs, `0600` from the start.
//! What is in it arrives there as the input of a command, never as one of its
//! arguments, which every user of a host can read. Whoever reads the file
//! removes it. Where nobody does, because the tab was closed in between or the
//! connection ended, it is gone a minute later.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use uuid::Uuid;

use crate::model::ProjectLocation;
use crate::ssh::SessionManager;
use crate::terminal::stage0_encode;
use crate::vault::VaultRepository;
use crate::{Error, Result};

/// The shell takes its files within a second or two of the typed line.
const UNREAD_AFTER: Duration = Duration::from_secs(60);

/// Largest text that starts an agent, in bytes. The app's own has some 4 KB.
const LAUNCH_SCRIPT_MAX: usize = 64 * 1024;

/// How long a host gets to take or remove a file. A terminal waits for it, and
/// there is another way to start the agent.
const HOST_LIMIT: Duration = Duration::from_secs(10);

/// What a file is for. Its name starts with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Purpose {
    /// Keys, for a script that removes the file itself.
    Keys,
    /// A script. Its first line removes the file it is in.
    Launch,
}

impl Purpose {
    fn name(self) -> &'static str {
        match self {
            Self::Keys => "tethra-byok",
            Self::Launch => "tethra-launch",
        }
    }
}

/// A script in a file of its own, to be read by the shell of a project's tab.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchFile {
    /// Absolute path on the machine where the shell runs.
    pub path: String,
    /// Whether that is a host and not this machine.
    pub on_host: bool,
    /// Name of the login shell of the user on the host (`zsh`), if it said.
    pub shell: Option<String>,
}

/// The files made and perhaps not read yet, with the host each is on. Only
/// these are ever removed on request: the request names a path.
static MADE: Mutex<Vec<(String, Option<Uuid>)>> = Mutex::new(Vec::new());

fn made() -> std::sync::MutexGuard<'static, Vec<(String, Option<Uuid>)>> {
    MADE.lock().unwrap_or_else(|broken| broken.into_inner())
}

/// Takes `path` off the list. `None` when it is not on it.
fn take_made(path: &str) -> Option<Option<Uuid>> {
    let mut made = made();
    let at = made.iter().position(|(one, _)| one == path)?;
    Some(made.swap_remove(at).1)
}

/// Puts `text` into a file that only the user can read, on the machine of
/// `location`.
pub(super) async fn write_private_file(
    sessions: &SessionManager,
    location: &ProjectLocation,
    purpose: Purpose,
    text: &str,
) -> Result<LaunchFile> {
    let (file, host) = match location {
        ProjectLocation::Local { .. } => {
            let path = write_here(&std::env::temp_dir(), purpose, text)?;
            let path = path
                .into_os_string()
                .into_string()
                .map_err(|_| Error::Other("the temporary directory is not UTF-8".into()))?;
            (
                LaunchFile {
                    path,
                    on_host: false,
                    shell: None,
                },
                None,
            )
        }
        ProjectLocation::Remote { host_id, .. } => {
            let command = stage0_encode(&host_script(purpose, UNREAD_AFTER.as_secs()));
            let result = sessions
                .exec_with_input(*host_id, &command, text.as_bytes())
                .await?;
            if result.exit_code != 0 {
                let err = String::from_utf8_lossy(&result.stderr);
                return Err(Error::Other(format!(
                    "{} file not written on the host (exit {}): {err}",
                    purpose.name(),
                    result.exit_code
                )));
            }
            let said = String::from_utf8_lossy(&result.stdout);
            (read_answer(&said)?, Some(*host_id))
        }
    };
    made().push((file.path.clone(), host));
    let left = file.path.clone();
    tokio::spawn(async move {
        tokio::time::sleep(UNREAD_AFTER).await;
        // A host removes its own.
        if take_made(&left) == Some(None) {
            let _ = fs::remove_file(left);
        }
    });
    Ok(file)
}

fn write_here(dir: &Path, purpose: Purpose, text: &str) -> Result<PathBuf> {
    let failed = |err: std::io::Error| Error::Other(format!("{} file: {err}", purpose.name()));
    let path = dir.join(format!("{}-{}", purpose.name(), Uuid::now_v7()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&path).map_err(failed)?;
    let head = match purpose {
        Purpose::Keys => String::new(),
        Purpose::Launch => format!("command rm -f {}\n", quoted(&path.to_string_lossy())),
    };
    let written = file
        .write_all(head.as_bytes())
        .and_then(|()| file.write_all(text.as_bytes()))
        .and_then(|()| file.sync_all());
    if let Err(err) = written {
        // A full disk leaves a part of it.
        let _ = fs::remove_file(&path);
        return Err(failed(err));
    }
    Ok(path)
}

/// `text` as one word for a POSIX shell.
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The `sh` script that makes such a file on a host from its input, and says
/// where it is and which login shell the user has there. It leaves a process
/// behind that removes the file after `unread_after` seconds: by then the host
/// may be out of reach, or the vault locked.
fn host_script(purpose: Purpose, unread_after: u64) -> String {
    let head = match purpose {
        Purpose::Keys => "",
        Purpose::Launch => {
            r#"printf "command rm -f '%s'\n" "$(printf %s "$f" | sed "s/'/'\\\\''/g")" && "#
        }
    };
    format!(
        r#"umask 077
f=$(mktemp "${{TMPDIR:-/tmp}}/{name}.XXXXXX") || exit 1
{{ {head}cat; }} > "$f" && chmod 600 "$f" || {{ rm -f "$f"; exit 1; }}
(trap '' HUP; sleep {unread_after}; rm -f "$f") </dev/null >/dev/null 2>&1 &
printf '\n%s\n%s' "$f" "${{SHELL##*/}}"
"#,
        name = purpose.name(),
    )
}

/// What [`host_script`] printed, on the last two lines: a start-up file of the
/// account may have printed something before it.
fn read_answer(said: &str) -> Result<LaunchFile> {
    let (path, shell) = said.rsplit_once('\n').unwrap_or((said, ""));
    let path = path.rsplit('\n').next().unwrap_or(path);
    if !path.starts_with('/') || path.chars().any(char::is_control) {
        return Err(Error::Other(
            "the host did not say where the file is".into(),
        ));
    }
    let shell = shell.trim();
    Ok(LaunchFile {
        path: path.into(),
        on_host: true,
        shell: (!shell.is_empty()).then(|| shell.into()),
    })
}

/// Puts the text that starts a project's agent into a file on the machine of
/// the project. The file removes itself when a shell reads it.
///
/// `script` must hold no secret. Fails while the vault is locked, and where
/// the host has no room for a file or runs no command beside the terminal: the
/// caller then types the text.
pub async fn write_launch_script(
    repo: &VaultRepository,
    sessions: &SessionManager,
    project_id: Uuid,
    script: &str,
) -> Result<LaunchFile> {
    if script.len() > LAUNCH_SCRIPT_MAX {
        return Err(Error::InvalidArgument("launch script is too long".into()));
    }
    let project = repo.get_project(project_id).await?;
    let written = write_private_file(sessions, &project.location, Purpose::Launch, script);
    tokio::time::timeout(HOST_LIMIT, written)
        .await
        .map_err(|_| Error::Other("the host took too long to take a file".into()))?
}

/// Removes files of a launch that does not happen, so that no keys stay behind.
/// Works while the vault is locked for files on this machine. One on a host is
/// removed if the host can still be asked, and otherwise by the host itself a
/// little later. A path that is not of a file this app has made is left alone.
pub async fn discard_launch_files(sessions: &SessionManager, paths: &[String]) {
    for path in paths {
        match take_made(path) {
            None => {}
            Some(None) => {
                let _ = fs::remove_file(path);
            }
            Some(Some(host_id)) => {
                let command = stage0_encode(&format!("rm -f {}", quoted(path)));
                let _ = sessions.exec_within(host_id, &command, HOST_LIMIT).await;
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};
    use std::sync::Arc;
    use std::time::Instant;

    use platform_desktop::{FixedAppPaths, MemorySecretStore};

    use super::*;
    use crate::model::SecretString;
    use crate::ssh::test_server::TestServer;
    use crate::vault::{CreateProjectRequest, Vault};

    /// A directory whose name every shell has to have quoted.
    fn awkward_directory() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("it's a $HOME `dir` %s \\n");
        fs::create_dir(&dir).unwrap();
        (root, dir)
    }

    fn files_in(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }

    fn shells(names: &[&str]) -> Vec<PathBuf> {
        ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
            .iter()
            .flat_map(|dir| names.iter().map(move |name| Path::new(dir).join(name)))
            .filter(|path| path.exists())
            .collect()
    }

    const POSIX: &[&str] = &["sh", "bash", "zsh", "dash", "ksh"];

    /// Reads a script file the way the app's line does; what it printed.
    fn sourced(shell: &Path, file: &Path) -> String {
        let line = format!(" . {}\necho after\n", quoted(file.to_str().unwrap()));
        let out = Command::new(shell)
            .arg("-c")
            .arg(line)
            .env("SEEN", file.parent().unwrap())
            .output()
            .unwrap();
        assert!(out.status.success(), "{shell:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// Prints the names of the files that are left in `$SEEN`, its own first of
    /// all, and takes a shell more than one read.
    fn script() -> String {
        format!(
            "ls \"$SEEN\"\n{}printf 'ran %s\\n' \"déjà\"\n",
            "# filling\n".repeat(2000)
        )
    }

    #[test]
    fn a_script_on_this_machine_is_private_and_removes_itself() {
        let (_root, dir) = awkward_directory();
        for shell in shells(POSIX) {
            let path = write_here(&dir, Purpose::Launch, &script()).unwrap();
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            assert_eq!(sourced(&shell, &path), "ran déjà\nafter\n", "{shell:?}");
            assert_eq!(files_in(&dir), Vec::<PathBuf>::new(), "{shell:?}");
        }
    }

    /// Runs what the app sends as the login shell of a host would. Returns
    /// what it printed, when its output had ended.
    fn on_a_host(shell: &Path, dir: &Path, purpose: Purpose, seconds: u64, text: &str) -> String {
        let mut child = Command::new(shell)
            .arg("-c")
            .arg(stage0_encode(&host_script(purpose, seconds)))
            .env("TMPDIR", dir)
            .env("SHELL", "/opt/some/zsh")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        input.write_all(text.as_bytes()).unwrap();
        drop(input);
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{shell:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn every_login_shell_of_a_host_makes_the_same_files() {
        let (_root, dir) = awkward_directory();
        for login in shells(&[POSIX, &["csh", "tcsh", "fish"]].concat()) {
            let keys = "export K='a'\\''b %s \\n'\n";
            let started = Instant::now();
            let said = on_a_host(&login, &dir, Purpose::Keys, 30, keys);
            // The process that waits holds nothing the connection waits for.
            assert!(started.elapsed() < Duration::from_secs(20), "{login:?}");
            let file = read_answer(&said).unwrap();
            assert_eq!(file.shell.as_deref(), Some("zsh"), "{login:?}");
            assert_eq!(files_in(&dir), [PathBuf::from(&file.path)], "{login:?}");
            assert_eq!(fs::read_to_string(&file.path).unwrap(), keys, "{login:?}");
            let mode = fs::metadata(&file.path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{login:?}");
            fs::remove_file(&file.path).unwrap();

            let said = on_a_host(&login, &dir, Purpose::Launch, 30, &script());
            let file = PathBuf::from(read_answer(&said).unwrap().path);
            // Both ways to make the file give the same one.
            let here = write_here(&dir, Purpose::Launch, &script()).unwrap();
            let body = |path: &Path| {
                let name = path.file_name().unwrap().to_str().unwrap();
                fs::read_to_string(path).unwrap().replace(name, "NAME")
            };
            assert_eq!(body(&file), body(&here), "{login:?}");
            fs::remove_file(here).unwrap();
            assert_eq!(sourced(Path::new("/bin/sh"), &file), "ran déjà\nafter\n");
            assert_eq!(files_in(&dir), Vec::<PathBuf>::new(), "{login:?}");
        }
    }

    #[test]
    fn a_host_removes_a_file_that_nobody_reads() {
        let (_root, dir) = awkward_directory();
        on_a_host(Path::new("/bin/sh"), &dir, Purpose::Keys, 1, "secret");
        assert_eq!(files_in(&dir).len(), 1);
        let started = Instant::now();
        while !files_in(&dir).is_empty() {
            assert!(started.elapsed() < Duration::from_secs(20));
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_directory_that_takes_no_file_is_an_error() {
        let (_root, dir) = awkward_directory();
        let gone = dir.join("none");
        assert!(write_here(&gone, Purpose::Keys, "x").is_err());
        let script = stage0_encode(&host_script(Purpose::Launch, 1));
        let run = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("TMPDIR", &gone)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(!run.status.success());
        assert!(run.stdout.is_empty());
    }

    #[test]
    fn an_answer_that_is_no_path_is_refused() {
        for said in [
            "",
            "\nzsh",
            "tmp/x\nzsh",
            "/tmp/a\nb\nzsh",
            "/tmp/\u{1b}[2J\nzsh",
        ] {
            assert!(read_answer(said).is_err(), "{said:?}");
        }
        let file = read_answer("\n/tmp/x\n").unwrap();
        assert_eq!((file.path.as_str(), file.shell), ("/tmp/x", None));
    }

    #[test]
    fn keys_reach_a_host_on_no_command_line() {
        let command = stage0_encode(&host_script(Purpose::Keys, 60));
        assert!(command.len() < 2000, "{}", command.len());
        // The whole command is made of constants; what is written is its input.
        assert!(host_script(Purpose::Keys, 60).contains("{ cat; } > \"$f\""));
    }

    fn here() -> ProjectLocation {
        ProjectLocation::Local { path: "/".into() }
    }

    fn there(host_id: Uuid) -> ProjectLocation {
        ProjectLocation::Remote {
            host_id,
            path: "/".into(),
        }
    }

    #[tokio::test]
    async fn files_of_a_launch_that_does_not_happen_are_removed() {
        let server = TestServer::start().await;
        let (manager, host_id) = server.client().await;
        for location in [here(), there(host_id)] {
            let mut paths = Vec::new();
            for purpose in [Purpose::Keys, Purpose::Launch] {
                let file = write_private_file(&manager, &location, purpose, "key=1\n").await;
                paths.push(file.unwrap().path);
            }
            assert!(fs::read_to_string(&paths[0]).unwrap() == "key=1\n");
            assert!(fs::read_to_string(&paths[1]).unwrap().ends_with("key=1\n"));
            discard_launch_files(&manager, &paths).await;
            for path in &paths {
                assert!(!Path::new(path).exists(), "{path}");
            }
        }
        // What was written is in no command the host was given.
        let commands = server.seen().commands().await.join("\n");
        assert!(!commands.contains("key=1"), "{commands}");
    }

    /// The rest of the app works on a host whose `.bashrc` prints something, so
    /// an agent gets its key there as well.
    #[tokio::test]
    async fn a_host_that_greets_takes_files() {
        for greeting in ["Welcome to /srv!\\n\\nLast login: never\\n", "no line end"] {
            let server = TestServer::start().await;
            let (manager, host_id) = server.client().await;
            let command = stage0_encode(&host_script(Purpose::Keys, 60));
            let greets = format!("printf '{greeting}'; {command}");
            server.stand_in("umask 077", &greets).await;
            let file =
                write_private_file(&manager, &there(host_id), Purpose::Keys, "key=1\n").await;
            let file = file.unwrap();
            assert_eq!(fs::read_to_string(&file.path).unwrap(), "key=1\n");
            discard_launch_files(&manager, std::slice::from_ref(&file.path)).await;
            assert!(!Path::new(&file.path).exists());
        }
    }

    #[tokio::test]
    async fn only_the_files_the_app_made_are_removed() {
        let (_root, dir) = awkward_directory();
        let theirs = dir.join("theirs");
        fs::write(&theirs, "x").unwrap();
        let server = TestServer::start().await;
        let (manager, _) = server.client().await;
        discard_launch_files(&manager, &[theirs.to_str().unwrap().into()]).await;
        assert!(theirs.exists());
    }

    #[tokio::test]
    async fn a_locked_vault_writes_no_script_and_still_lets_one_go() {
        let (_root, dir) = awkward_directory();
        let paths = Arc::new(FixedAppPaths {
            data: dir.join("data"),
            cache: dir.join("cache"),
        });
        let vault = Vault::open_with_idle(
            paths,
            Arc::new(MemorySecretStore::default()),
            Duration::from_secs(3600),
        );
        let vault = Arc::new(vault.unwrap());
        vault.create(&SecretString::new("pw"), true).await.unwrap();
        let repo = VaultRepository::new(Arc::clone(&vault));
        let request = CreateProjectRequest {
            name: "app".into(),
            location: here(),
            default_agent: None,
            assist_key_id: None,
        };
        let project = repo.create_project(request).await.unwrap().id;
        let server = TestServer::start().await;
        let (manager, _) = server.client().await;

        let long = "x".repeat(LAUNCH_SCRIPT_MAX + 1);
        let refused = write_launch_script(&repo, &manager, project, &long).await;
        assert!(
            matches!(refused, Err(Error::InvalidArgument(_))),
            "{refused:?}"
        );
        let file = write_launch_script(&repo, &manager, project, "echo\n").await;
        let file = file.unwrap();
        assert!(Path::new(&file.path).exists());

        vault.lock().await.unwrap();
        let refused = write_launch_script(&repo, &manager, project, "echo\n").await;
        assert!(matches!(refused, Err(Error::VaultLocked)), "{refused:?}");
        discard_launch_files(&manager, std::slice::from_ref(&file.path)).await;
        assert!(!Path::new(&file.path).exists());
    }
}
