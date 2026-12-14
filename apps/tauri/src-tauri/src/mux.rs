//! Detect / install multiplexers and probe host tools (tmux, agent CLIs).

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use serde::Serialize;
use ssh_client_core::ssh::{Action, MuxClient, PARENT_OF, PATH_PRELUDE};
use ssh_client_core::terminal::{SessionSecret, TMUX_INTEGRATION_VERSION};
use tauri::State;
use ts_rs::TS;

use crate::{AppState, parse_uuid, redacted_error};

#[cfg(test)]
#[path = "mux_script_tests.rs"]
mod script_tests;

use crate::session_cmds::{SessionProbe, for_login_shell, host_error, run_on_host};

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct MuxEnsureResultDto {
    platform: String,
    available: bool,
    kind: Option<String>,
    path: Option<String>,
    installed: bool,
    title: Option<String>,
    body: Option<String>,
    install_command: Option<String>,
    can_auto_install: bool,
    message: Option<String>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct MissingToolDto {
    /// Stable id: `tmux`, `claude`, …
    id: String,
    /// Human label.
    label: String,
    /// Why it matters.
    reason: String,
    /// Exact install command for the probed OS (no multi-OS mashup).
    install_command: String,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct ToolsProbeDto {
    /// `macos` | `linux` | `windows` | `unknown`
    platform: String,
    /// Raw `uname -s` when available.
    uname: Option<String>,
    has_tmux: bool,
    has_zellij: bool,
    has_brew: bool,
    /// Tools that are missing and worth installing.
    missing: Vec<MissingToolDto>,
}

fn host_platform() -> String {
    if cfg!(target_os = "macos") {
        "macos".into()
    } else if cfg!(target_os = "linux") {
        "linux".into()
    } else if cfg!(target_os = "windows") {
        "windows".into()
    } else {
        std::env::consts::OS.into()
    }
}

fn look_up(program: &str) -> Option<PathBuf> {
    let file_name = if cfg!(windows) {
        format!("{program}.exe")
    } else {
        program.to_string()
    };

    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join(&file_name));
            candidates.push(dir.join(program));
        }
    }
    for dir in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/local/sbin",
    ] {
        candidates.push(PathBuf::from(dir).join(&file_name));
        candidates.push(PathBuf::from(dir).join(program));
    }

    candidates.into_iter().find(|candidate| candidate.is_file())
}

fn find_mux() -> Option<(String, PathBuf)> {
    if let Some(path) = look_up("tmux") {
        return Some(("tmux".into(), path));
    }
    if let Some(path) = look_up("zellij") {
        return Some(("zellij".into(), path));
    }
    None
}

fn passwordless_sudo() -> bool {
    Command::new("sudo")
        .args(["-n", "true"])
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn linux_tmux_install(has_brew: bool) -> (String, bool) {
    if has_brew {
        return ("brew install tmux".into(), true);
    }
    if look_up("apt-get").is_some() || look_up("apt").is_some() {
        return ("sudo apt-get install -y tmux".into(), passwordless_sudo());
    }
    if look_up("dnf").is_some() {
        return ("sudo dnf install -y tmux".into(), passwordless_sudo());
    }
    if look_up("pacman").is_some() {
        return (
            "sudo pacman -S --noconfirm tmux".into(),
            passwordless_sudo(),
        );
    }
    ("sudo apt install tmux".into(), false)
}

fn platform_from_uname(uname: &str) -> String {
    let u = uname.trim().to_ascii_lowercase();
    if u.contains("darwin") {
        "macos".into()
    } else if u.contains("linux") {
        "linux".into()
    } else if u.contains("mingw") || u.contains("msys") || u.contains("cygwin") {
        "windows".into()
    } else if u.is_empty() {
        "unknown".into()
    } else {
        u
    }
}

fn install_for(tool: &str, platform: &str, has_brew: bool) -> Option<(String, String, String)> {
    // (id, label, command)
    match (tool, platform) {
        ("tmux", "macos") => Some(("tmux".into(), "tmux".into(), "brew install tmux".into())),
        ("tmux", "linux") => {
            let (cmd, _) = linux_tmux_install(has_brew);
            Some(("tmux".into(), "tmux".into(), cmd))
        }
        ("tmux", "windows") => Some((
            "tmux".into(),
            "tmux (WSL)".into(),
            "wsl -- sudo apt-get install -y tmux".into(),
        )),
        ("zellij", "macos") => Some((
            "zellij".into(),
            "zellij".into(),
            "brew install zellij".into(),
        )),
        ("zellij", "linux") if has_brew => Some((
            "zellij".into(),
            "zellij".into(),
            "brew install zellij".into(),
        )),
        _ => {
            let preset = ssh_client_core::agents::agent_preset_by_command(tool)
                .ok()
                .flatten()?;
            let cmd = match (platform, has_brew) {
                ("macos", false)
                    if preset
                        .install
                        .macos
                        .as_deref()
                        .is_some_and(|c| c.contains("brew")) =>
                {
                    preset
                        .install
                        .default
                        .as_deref()
                        .or(preset.install.macos.as_deref())
                }
                _ => preset.install.for_platform(platform),
            }?;
            Some((
                preset.command.clone(),
                preset.display_name.clone(),
                cmd.to_string(),
            ))
        }
    }
}

fn node_install_command(platform: &str, has_brew: bool) -> String {
    match platform {
        "macos" if has_brew => "brew install node".into(),
        "macos" => {
            "curl -fsSL https://fnm.vercel.app/install | bash && fnm install --lts".into()
        }
        "windows" => {
            "winget install OpenJS.NodeJS.LTS".into()
        }
        _ => {
            "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs".into()
        }
    }
}

fn reason_for(tool: &str) -> String {
    match tool {
        "tmux" => "Keeps project sessions alive across disconnects and quitting Tethra.".into(),
        "zellij" => "Alternative multiplexer when tmux is unavailable.".into(),
        other => {
            if let Ok(Some(preset)) = ssh_client_core::agents::agent_preset_by_command(other) {
                format!(
                    "Required to launch the {} agent for this project.",
                    preset.display_name
                )
            } else {
                "Required for this project’s default agent.".into()
            }
        }
    }
}

fn probe_script(extra_commands: &[String]) -> String {
    let mut extras = String::new();
    for cmd in extra_commands {
        let key = cmd.replace(|c: char| !c.is_ascii_alphanumeric(), "_");
        extras.push_str(&format!(
            "if command -v {cmd} >/dev/null 2>&1; then echo cmd_{key}=1; else echo cmd_{key}=0; fi\n"
        ));
    }
    format!(
        r#"{PATH_PRELUDE}# The PATH of a login, where it can be had (Homebrew's shellenv lives in
# zprofile). Each file is read by the shell it was written for.
_login_path() {{
  [ -f "$HOME/$2" ] && command -v "$1" >/dev/null 2>&1 || return 0
  _p=$("$1" -c '. "$1" >/dev/null 2>&1; printf "\nTETHRA_PATH=%s\n" "$PATH"' "$1" "$HOME/$2" 2>/dev/null </dev/null | sed -n 's/^TETHRA_PATH=//p')
  [ -z "$_p" ] || PATH=$_p
}}
_login_path zsh .zprofile
_login_path bash .bash_profile
export PATH
echo TETHRA_PROBE_BEGIN
echo uname=$(uname -s 2>/dev/null || echo unknown)
if command -v tmux >/dev/null 2>&1; then echo tmux=1; else echo tmux=0; fi
if command -v zellij >/dev/null 2>&1; then echo zellij=1; else echo zellij=0; fi
if command -v brew >/dev/null 2>&1; then echo brew=1; else echo brew=0; fi
if command -v node >/dev/null 2>&1; then echo node=1; else echo node=0; fi
if command -v npm >/dev/null 2>&1; then echo npm=1; else echo npm=0; fi
{extras}
echo TETHRA_PROBE_END
"#
    )
}

/// Read the answer of [`probe_script`]. `None`: that was not a whole answer,
/// and it must not pass for a machine that has none of these tools.
fn parse_probe(stdout: &str, want_tools: &[String]) -> Option<ToolsProbeDto> {
    let mut uname = String::new();
    let mut has_tmux = false;
    let mut has_zellij = false;
    let mut has_brew = false;
    let mut has_node = false;
    let mut has_npm = false;
    let mut cmd_hits: std::collections::HashMap<String, bool> = std::collections::HashMap::new();

    let mut in_block = false;
    let mut whole = false;
    for line in stdout.lines() {
        let line = line.trim();
        if line == "TETHRA_PROBE_BEGIN" {
            in_block = true;
            continue;
        }
        if line == "TETHRA_PROBE_END" {
            whole = in_block;
            break;
        }
        if !in_block {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            match k {
                "uname" => uname = v.to_string(),
                "tmux" => has_tmux = v == "1",
                "zellij" => has_zellij = v == "1",
                "brew" => has_brew = v == "1",
                "node" => has_node = v == "1",
                "npm" => has_npm = v == "1",
                other if other.starts_with("cmd_") => {
                    cmd_hits.insert(other[4..].to_string(), v == "1");
                }
                _ => {}
            }
        }
    }

    if !whole {
        return None;
    }

    let platform = if uname.is_empty() {
        host_platform()
    } else {
        platform_from_uname(&uname)
    };

    let mut missing = Vec::new();

    // Persistence: need tmux or zellij.
    if !has_tmux
        && !has_zellij
        && let Some((id, label, cmd)) = install_for("tmux", &platform, has_brew)
    {
        missing.push(MissingToolDto {
            id,
            label,
            reason: reason_for("tmux"),
            install_command: cmd,
        });
    }

    for tool in want_tools {
        if tool.is_empty() || tool == "tmux" || tool == "zellij" {
            continue;
        }
        let key = tool.replace(|c: char| !c.is_ascii_alphanumeric(), "_");
        let present = cmd_hits.get(&key).copied().unwrap_or(false);
        if present {
            continue;
        }
        if let Some((id, label, cmd)) = install_for(tool, &platform, has_brew) {
            // npm-based installs need Node first when the host has neither.
            let needs_npm = cmd.contains("npm install");
            if needs_npm && !has_npm && !has_node && !missing.iter().any(|m| m.id == "node") {
                missing.push(MissingToolDto {
                    id: "node".into(),
                    label: "Node.js".into(),
                    reason: format!(
                        "Required before installing {label} (npm is missing on this host)."
                    ),
                    install_command: node_install_command(&platform, has_brew),
                });
            }
            missing.push(MissingToolDto {
                id,
                label,
                reason: reason_for(tool),
                install_command: cmd,
            });
        } else {
            missing.push(MissingToolDto {
                id: tool.clone(),
                label: tool.clone(),
                reason: reason_for(tool),
                install_command: format!(
                    "# install `{tool}` for this host, then reopen the project"
                ),
            });
        }
    }

    Some(ToolsProbeDto {
        platform,
        uname: if uname.is_empty() { None } else { Some(uname) },
        has_tmux,
        has_zellij,
        has_brew,
        missing,
    })
}

/// The login shell of whoever uses this machine, to be given one command line.
/// It sets up their `PATH`, which an app that no terminal has started lacks.
fn login_shell() -> Command {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    // csh and tcsh take `-l` only by itself. Their start-up file is read anyway.
    let flags = if shell.ends_with("csh") { "-c" } else { "-lc" };
    let mut command = Command::new(shell);
    command.arg(flags);
    command
}

fn run_local_probe(script: &str) -> Result<String, String> {
    let output = login_shell()
        .arg(for_login_shell(script))
        .output()
        .map_err(|error| format!("local probe failed: {error}"))?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// How long a host may take to say which tools it has. It reads the user's
/// start-up files first, and some of those take their time.
const TOOLS_PROBE_LIMIT: Duration = Duration::from_secs(30);

/// How long a host may take to answer a question about its tmux sessions, or
/// to end one, including the login if there is no connection to it.
const MUX_LIMIT: Duration = Duration::from_secs(15);

/// Probe local or remote host for tmux / agent CLIs. Only reports what is missing.
/// `commands` are extra binaries to require (e.g. `claude`, `codex`); empty entries skipped.
#[tauri::command]
pub async fn probe_host_tools(
    state: State<'_, AppState>,
    host_id: Option<String>,
    commands: Vec<String>,
) -> Result<ToolsProbeDto, String> {
    let want: Vec<String> = commands
        .into_iter()
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .collect();
    let script = probe_script(&want);

    let (stdout, whose) = if let Some(id) = host_id {
        let host_id = parse_uuid(&id, "host")?;
        let stdout = run_on_host(
            &state,
            host_id,
            "probe_host_tools",
            &script,
            TOOLS_PROBE_LIMIT,
        )
        .await?;
        (stdout, "the host")
    } else {
        let stdout = tokio::task::spawn_blocking(move || run_local_probe(&script))
            .await
            .map_err(|error| error.to_string())??;
        (stdout, "this computer")
    };

    parse_probe(&stdout, &want).ok_or_else(|| format!("{whose} did not say which tools it has"))
}

fn missing_hint(platform: &str) -> MuxEnsureResultDto {
    let (title, body, install_command, can_auto_install) = match platform {
        "macos" => {
            let has_brew = look_up("brew").is_some();
            (
                Some("Install tmux for full session persistence".into()),
                Some(
                    "Projects already resume when you close a tab and reopen them. \
                     Install tmux so sessions also survive quitting Tethra."
                        .into(),
                ),
                Some("brew install tmux".into()),
                has_brew,
            )
        }
        "linux" => {
            let (cmd, auto) = linux_tmux_install(look_up("brew").is_some());
            (
                Some("Install tmux for full session persistence".into()),
                Some(
                    "Projects already resume when you close a tab and reopen them. \
                     Install tmux so sessions also survive quitting Tethra."
                        .into(),
                ),
                Some(cmd),
                auto,
            )
        }
        "windows" => (
            Some("tmux is optional on Windows".into()),
            Some(
                "Local projects already resume while Tethra is running. For sessions \
                 that survive quitting the app, use a remote Unix host with tmux."
                    .into(),
            ),
            Some("wsl -- sudo apt-get install -y tmux".into()),
            false,
        ),
        _ => (
            Some("Install tmux for full session persistence".into()),
            Some("Install tmux so project sessions survive quitting Tethra.".into()),
            Some("Install tmux via your system package manager".into()),
            false,
        ),
    };

    MuxEnsureResultDto {
        platform: platform.into(),
        available: false,
        kind: None,
        path: None,
        installed: false,
        title,
        body: body.clone(),
        install_command,
        can_auto_install,
        message: body,
    }
}

fn available_status(kind: String, path: PathBuf, installed: bool) -> MuxEnsureResultDto {
    MuxEnsureResultDto {
        platform: host_platform(),
        available: true,
        kind: Some(kind),
        path: Some(path.display().to_string()),
        installed,
        title: None,
        body: None,
        install_command: None,
        can_auto_install: false,
        message: if installed {
            Some("Installed tmux — project sessions can now survive quitting Tethra.".into())
        } else {
            None
        },
    }
}

fn run_install(command: &str, args: &[&str]) -> Result<(), String> {
    let status = Command::new(command)
        .args(args)
        .status()
        .map_err(|error| format!("failed to run {command}: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "{command} {} exited with {}",
            args.join(" "),
            status
        ))
    }
}

#[tauri::command]
pub async fn detect_local_mux() -> Result<MuxEnsureResultDto, String> {
    let platform = host_platform();
    if let Some((kind, path)) = find_mux() {
        return Ok(available_status(kind, path, false));
    }
    Ok(missing_hint(&platform))
}

#[tauri::command]
pub async fn install_local_mux(state: State<'_, AppState>) -> Result<MuxEnsureResultDto, String> {
    if let Some((kind, path)) = find_mux() {
        return Ok(available_status(kind, path, false));
    }

    let platform = host_platform();
    let hint = missing_hint(&platform);
    if !hint.can_auto_install {
        return Ok(hint);
    }

    let command = hint
        .install_command
        .clone()
        .ok_or_else(|| "no install command for this platform".to_string())?;

    state
        .approval_gate
        .approve(&Action::LocalExec {
            command: command.clone(),
        })
        .await
        .map_err(redacted_error)?;

    if command.starts_with("brew ") {
        run_install("brew", &["install", "tmux"])?;
    } else if command.contains("apt-get") {
        run_install("sudo", &["-n", "apt-get", "install", "-y", "tmux"])?;
    } else if command.contains("dnf") {
        run_install("sudo", &["-n", "dnf", "install", "-y", "tmux"])?;
    } else if command.contains("pacman") {
        run_install("sudo", &["-n", "pacman", "-S", "--noconfirm", "tmux"])?;
    } else {
        return Err(format!(
            "refusing to auto-run unrecognized install: {command}"
        ));
    }

    if let Some((kind, path)) = find_mux() {
        return Ok(available_status(kind, path, true));
    }

    Err("install finished but tmux was not found on PATH — open a new terminal and retry".into())
}

#[tauri::command]
pub async fn ensure_local_mux() -> Result<MuxEnsureResultDto, String> {
    detect_local_mux().await
}

#[tauri::command]
pub async fn terminal_session_alive(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    let id = parse_uuid(&session_id, "session")?;
    if let Some(handle) = state.local_sessions.lock().await.get(&id) {
        return Ok(handle.is_open());
    }
    let sessions = state.sessions.lock().await;
    Ok(sessions.get(&id).is_some_and(|handle| handle.is_open()))
}

/// Kill a tmux/zellij session by name on a remote host (or locally when `host_id` is None).
#[tauri::command]
pub async fn kill_mux_session(
    state: State<'_, AppState>,
    host_id: Option<String>,
    mux_session: String,
) -> Result<(), String> {
    let name = mux_name(&mux_session)?;
    let script = mux_kill_script(name);
    let said = if let Some(id) = host_id {
        let host_id = parse_uuid(&id, "host")?;
        let what = format!("kill_mux:{name}");
        run_on_host(&state, host_id, &what, &script, MUX_LIMIT).await?
    } else {
        run_local_script(&script).await?
    };
    mux_killed(&said)
}

/// Ends the session of a tab that was closed at its prompt, if there is still
/// nothing in it but that prompt. `false`: it goes on.
///
/// A tab shows one pane. What runs in another window of the session, or what
/// somebody has started since from another computer, only the host knows.
#[tauri::command]
pub async fn end_idle_mux_session(
    state: State<'_, AppState>,
    host_id: String,
    mux_session: String,
) -> Result<bool, String> {
    let host_id = parse_uuid(&host_id, "host")?;
    let name = mux_name(&mux_session)?;
    let look = mux_pane_state_script(name)?;
    let seen = run_on_host(&state, host_id, "mux_pane_state", &look, MUX_LIMIT).await?;
    match parse_pane_state(&seen).state {
        PaneState::Gone | PaneState::NoTmux => return Ok(true),
        PaneState::Prompt => {}
        PaneState::Running | PaneState::Tui | PaneState::Unknown => return Ok(false),
    }
    let what = format!("kill_mux:{name}");
    let script = mux_kill_single_script(name);
    let said = run_on_host(&state, host_id, &what, &script, MUX_LIMIT).await?;
    mux_killed(&said).map(|()| !said.lines().any(|line| line == MUX_KEPT))
}

/// What tmux says when there is nothing it could have done something to. Every
/// other complaint means that it did not do it: after an update, for one, it
/// cannot talk to the sessions that were started before.
const NOTHING_THERE: &str = r#"*"no server running"*|*"No such file or directory"*|*"Connection refused"*|*"can't find session"*"#;

const MUX_KILL_FAILED: &str = "TETHRA_KILL_FAILED ";
const MUX_KILL_DONE: &str = "TETHRA_KILL_DONE";
const MUX_KEPT: &str = "TETHRA_KEPT";

/// Read what [`mux_kill_script`] or [`mux_kill_single_script`] printed. Either
/// says so when it has done what it can: a host that has run nothing has ended
/// nothing.
fn mux_killed(stdout: &str) -> Result<(), String> {
    let mut lines = stdout.lines();
    if let Some(why) = stdout
        .lines()
        .find_map(|line| line.strip_prefix(MUX_KILL_FAILED))
    {
        Err(format!("tmux: {}", clip(why, 200)))
    } else if lines.any(|line| line == MUX_KILL_DONE || line == MUX_KEPT) {
        Ok(())
    } else {
        Err("the host did not say that it has ended".into())
    }
}

/// A script that ends the session `name` and no other.
///
/// `=` makes tmux go by the whole name. Without it a name that is not there
/// stands for a session whose name starts with it.
fn mux_kill_script(name: &str) -> String {
    format!(
        r#"{PATH_PRELUDE}if command -v tmux >/dev/null 2>&1; then
  _e=$(LC_ALL=C tmux -L tethra kill-session -t '={name}' 2>&1) || case "$_e" in
    {NOTHING_THERE}) ;;
    *) echo "{MUX_KILL_FAILED}$_e" ;;
  esac
fi
if command -v zellij >/dev/null 2>&1; then
  zellij kill-session '{name}' 2>/dev/null || zellij delete-session -f '{name}' 2>/dev/null || true
fi
echo {MUX_KILL_DONE}
"#
    )
}

/// The same, but a session with more than one pane, in whichever window, is
/// left alone and the script says so.
fn mux_kill_single_script(name: &str) -> String {
    let kill = mux_kill_script(name);
    let kill = kill.strip_prefix(PATH_PRELUDE).unwrap_or(&kill);
    format!(
        r#"{PATH_PRELUDE}_n=$(tmux -L tethra list-panes -s -t '={name}' -F x 2>/dev/null | wc -l)
if [ "$((_n))" -gt 1 ]; then
  echo {MUX_KEPT}
  exit 0
fi
{kill}"#
    )
}

/// A script that says whether the host has a session of that name. `=`: see
/// [`mux_kill_script`].
fn mux_alive_script(name: &str) -> String {
    format!(
        r#"{PATH_PRELUDE}echo TETHRA_MUX_BEGIN
if command -v tmux >/dev/null 2>&1 && tmux -L tethra has-session -t '={name}' 2>/dev/null; then
  echo alive=1
elif command -v zellij >/dev/null 2>&1 && zellij list-sessions 2>/dev/null | grep -F '{name}' >/dev/null; then
  echo alive=1
else
  echo alive=0
fi
echo TETHRA_MUX_END
"#
    )
}

/// Read the answer of [`mux_alive_script`]. `None`: that was no answer, and
/// nothing may be concluded from it.
fn parse_mux_alive(stdout: &str) -> Option<bool> {
    let mut lines = stdout.lines().map(str::trim);
    lines.find(|line| *line == "TETHRA_MUX_BEGIN")?;
    match lines.next()? {
        "alive=1" => Some(true),
        "alive=0" => Some(false),
        _ => None,
    }
}

/// One of the sessions that go on at a host, whoever has them open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct MuxSessionDto {
    name: String,
    /// When it was made, in seconds since the epoch.
    #[ts(type = "number")]
    created: u64,
    /// Whether a terminal shows it at the moment, on any machine.
    attached: bool,
    /// Name of the program in its pane. The program chose it, so it is shown
    /// only through the display filter.
    command: String,
}

/// The sessions of this app that a host has. Asked when somebody wants to see
/// them, and never on a timer.
#[tauri::command]
pub async fn list_mux_sessions(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<Vec<MuxSessionDto>, String> {
    let host_id = parse_uuid(&host_id, "host")?;
    let script = mux_list_script();
    let answer = run_on_host(&state, host_id, "list_mux_sessions", &script, MUX_LIMIT).await?;
    parse_mux_list(&answer).ok_or_else(|| "the host did not say which sessions it has".into())
}

/// A script that lists the host's sessions, one line each. A program chooses
/// the name at the end of its line. There is no last line when tmux could not
/// say what there is.
fn mux_list_script() -> String {
    format!(
        r#"{PATH_PRELUDE}echo TETHRA_LIST_BEGIN
if command -v tmux >/dev/null 2>&1; then
  if _l=$(LC_ALL=C tmux -u -L tethra list-sessions -F '#{{session_name}}|#{{session_created}}|#{{session_attached}}|#{{pane_current_command}}' 2>&1); then
    printf '%s\n' "$_l"
  else
    case "$_l" in
      {NOTHING_THERE}) ;;
      *) exit 0 ;;
    esac
  fi
fi
echo TETHRA_LIST_END
"#
    )
}

/// Read the answer of [`mux_list_script`]. `None`: that was not a whole answer,
/// and it must not pass for a host without sessions.
fn parse_mux_list(stdout: &str) -> Option<Vec<MuxSessionDto>> {
    let lines: Vec<&str> = stdout.lines().collect();
    let start = lines.iter().position(|line| *line == "TETHRA_LIST_BEGIN")?;
    let end = lines.iter().rposition(|line| *line == "TETHRA_LIST_END")?;
    let entry = |line: &&str| {
        let mut parts = line.splitn(4, '|');
        let name = parts.next()?;
        if !name.starts_with("tethra-") || mux_name(name).ok()? != name {
            return None;
        }
        Some(MuxSessionDto {
            name: name.to_owned(),
            created: parts.next()?.parse().ok()?,
            attached: parts.next()?.parse::<u32>().ok()? > 0,
            command: clip(parts.next()?, PANE_COMMAND_MAX),
        })
    };
    let listed = lines.get(start + 1..end)?;
    Some(listed.iter().filter_map(entry).collect())
}

/// What a script prints that runs on this machine. The caller waits no longer
/// than `limit` for it.
pub(crate) async fn local_script_output(
    script: String,
    limit: Duration,
) -> Result<Vec<u8>, String> {
    let run = tokio::task::spawn_blocking(move || {
        let output = login_shell()
            .arg(&script)
            .stdin(std::process::Stdio::null())
            .output();
        output.map(|output| output.stdout)
    });
    let output = tokio::time::timeout(limit, run).await;
    output
        .map_err(|_elapsed| "this computer did not answer in time".to_owned())?
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("local script failed: {error}"))
}

async fn run_local_script(script: &str) -> Result<String, String> {
    let script = for_login_shell(script);
    tokio::task::spawn_blocking(move || {
        let output = login_shell()
            .arg(&script)
            .output()
            .map_err(|error| format!("local script failed: {error}"))?;
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Drop vault Running markers whose mux session is already gone on the host.
/// A host that does not answer keeps all of its own.
#[tauri::command]
pub async fn prune_stale_running_sessions(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let sessions = state
        .repo
        .list_running_sessions()
        .await
        .map_err(host_error)?;
    let mut removed = 0usize;
    let mut silent = HashSet::new();
    for session in sessions {
        let Ok(name) = mux_name(&session.mux_session) else {
            continue;
        };
        if silent.contains(&session.host_id) {
            continue;
        }
        let what = format!("probe_mux:{name}");
        let script = mux_alive_script(name);
        let answer = run_on_host(&state, session.host_id, &what, &script, MUX_LIMIT).await;
        let Ok(stdout) = answer else {
            silent.insert(session.host_id);
            continue;
        };
        if parse_mux_alive(&stdout) == Some(false) {
            state
                .repo
                .end_running_session(session.id)
                .await
                .map_err(host_error)?;
            removed += 1;
        }
    }
    if removed > 0 {
        crate::sync::schedule_background_sync(app, &state);
    }
    Ok(removed)
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct SessionWatchDto {
    mux_session: String,
    /// waiting | none
    alert: String,
    /// false when tmux is missing/too old for hooks — UI shows "no watch".
    watch_supported: bool,
    message: Option<String>,
}

/// A session name that can go into a script and a target as it is. It is the
/// rule a name passes when its terminal is opened, so every session has one
/// that does. It keeps `:` out, which ends the session part of a target, and
/// `/`, because a session's alert is kept in a file of that name.
pub(crate) fn mux_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    if name.is_empty() || name.len() > 64 || !name.chars().all(plain) {
        return Err("invalid mux session name".into());
    }
    Ok(name)
}

/// A script that asks tmux to watch the windows of these sessions, and says
/// for which of them an alert has come since it was last asked. `=`: see
/// [`mux_kill_script`]. For a command that takes a window it needs the `:`,
/// or tmux goes by the start of the name after all.
fn mux_watch_script(sessions: &[String]) -> String {
    let mut names = String::new();
    for s in sessions {
        names.push_str(&format!(" '{s}'"));
    }
    format!(
        r#"{PATH_PRELUDE}echo TETHRA_WATCH_BEGIN
if ! command -v tmux >/dev/null 2>&1; then
  echo tmux=0
  echo TETHRA_WATCH_END
  exit 0
fi
echo tmux=1
_ver=$(tmux -V 2>/dev/null | sed -E 's/[^0-9]*([0-9]+).*/\1/')
echo tmux_major=${{_ver:-0}}
# Idempotent global hooks (same command each run — no stack).
if [ "${{_ver:-0}}" -ge 2 ] 2>/dev/null; then
  mkdir -p "$HOME/.tethra/alerts"
  tmux -L tethra set-hook -g alert-bell 'run-shell "mkdir -p \"$HOME/.tethra/alerts\"; printf bell > \"$HOME/.tethra/alerts/#{{session_name}}\""' 2>/dev/null || true
  tmux -L tethra set-hook -g alert-silence 'run-shell "mkdir -p \"$HOME/.tethra/alerts\"; printf silence > \"$HOME/.tethra/alerts/#{{session_name}}\""' 2>/dev/null || true
  echo hooks=1
else
  echo hooks=0
fi
for _s in{names}; do
  [ -z "$_s" ] && continue
  _alert=none
  if [ -f "$HOME/.tethra/alerts/$_s" ]; then
    _alert=$(tr -d '\n' < "$HOME/.tethra/alerts/$_s" 2>/dev/null || echo bell)
    rm -f "$HOME/.tethra/alerts/$_s"
  fi
  if tmux -L tethra has-session -t "=$_s" 2>/dev/null; then
    tmux -L tethra set-option -t "=$_s:" monitor-bell on 2>/dev/null || true
    tmux -L tethra set-window-option -t "=$_s:" monitor-silence 30 2>/dev/null || true
    _bell=$(tmux -L tethra list-windows -t "=$_s" -F '#{{window_bell_flag}}' 2>/dev/null | grep -c '^1$' || true)
    _sil=$(tmux -L tethra list-windows -t "=$_s" -F '#{{window_silence_flag}}' 2>/dev/null | grep -c '^1$' || true)
    if [ "$_bell" != "0" ] && [ -n "$_bell" ]; then _alert=bell; fi
    if [ "$_sil" != "0" ] && [ -n "$_sil" ] && [ "$_alert" = "none" ]; then _alert=silence; fi
    echo "session=$_s alive=1 alert=$_alert"
  else
    echo "session=$_s alive=0 alert=none"
  fi
done
echo TETHRA_WATCH_END
"#
    )
}

fn parse_watch(stdout: &str, want: &[String]) -> Vec<SessionWatchDto> {
    let mut tmux = false;
    let mut hooks = false;
    let mut major = 0u32;
    let mut found: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut in_block = false;
    for line in stdout.lines() {
        let line = line.trim();
        if line == "TETHRA_WATCH_BEGIN" {
            in_block = true;
            continue;
        }
        if line == "TETHRA_WATCH_END" {
            break;
        }
        if !in_block {
            continue;
        }
        if let Some(rest) = line.strip_prefix("session=") {
            let mut parts = rest.split_whitespace();
            let Some(name) = parts.next() else {
                continue;
            };
            let mut alert = "none".to_string();
            for part in parts {
                if let Some((k, v)) = part.split_once('=')
                    && k == "alert"
                {
                    alert = v.to_string();
                }
            }
            found.insert(name.to_string(), alert);
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            match k {
                "tmux" => tmux = v == "1",
                "hooks" => hooks = v == "1",
                "tmux_major" => major = v.parse().unwrap_or(0),
                _ => {}
            }
        }
    }

    let watch_supported = tmux && (hooks || major >= 2);
    want.iter()
        .map(|name| {
            let alert = found.get(name).cloned().unwrap_or_else(|| "none".into());
            // Match attached PTY: only BEL (and OSC notify, which surfaces as
            // bell/alert hooks) — never silence alone.
            let waiting = alert == "bell";
            SessionWatchDto {
                mux_session: name.clone(),
                alert: if waiting {
                    "waiting".into()
                } else {
                    "none".into()
                },
                watch_supported,
                message: if !tmux {
                    Some("no watch on this host".into())
                } else if !watch_supported {
                    Some("no watch on this host (tmux too old)".into())
                } else {
                    None
                },
            }
        })
        .collect()
}

/// Ensure tmux alert hooks and poll pending alerts for the given sessions on one host.
#[tauri::command]
pub async fn poll_session_watches(
    state: State<'_, AppState>,
    host_id: String,
    mux_sessions: Vec<String>,
) -> Result<Vec<SessionWatchDto>, String> {
    let mut clean = Vec::new();
    for s in &mux_sessions {
        clean.push(mux_name(s)?.to_string());
    }
    if clean.is_empty() {
        return Ok(vec![]);
    }
    let script = mux_watch_script(&clean);
    let host_id = parse_uuid(&host_id, "host")?;
    let stdout = run_on_host(&state, host_id, "poll_session_watches", &script, MUX_LIMIT).await?;
    Ok(parse_watch(&stdout, &clean))
}

#[tauri::command]
pub async fn set_dock_badge(app: tauri::AppHandle, count: u32) -> Result<(), String> {
    use tauri::Manager;
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    let badge = if count == 0 {
        None
    } else {
        Some(i64::from(count))
    };
    window.set_badge_count(badge).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        let label = if count == 0 {
            None
        } else {
            Some(count.to_string())
        };
        let _ = window.set_badge_label(label);
    }
    Ok(())
}

/// What a pane is doing, as far as its machine can tell without anything being
/// typed into it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub enum PaneState {
    /// The pane's shell is in the foreground and reads a line with its
    /// editor: it waits at its prompt. A builtin that reads a single key
    /// without showing it looks the same.
    Prompt,
    /// A program started from the shell is in the foreground.
    Running,
    /// As `Running`, and the program has switched to the alternate screen.
    Tui,
    /// The host could not say: an answer cut short, a timeout, a shell in the
    /// foreground that is not reading a line (it is asking a question with one
    /// of its builtins, or it has no line editor), a program that took the
    /// shell's place (`exec ssh box`), or a shell at its prompt behind tmux's
    /// copy mode, where keys go to tmux.
    Unknown,
    /// tmux has no session of that name.
    Gone,
    /// The host has no tmux, so nothing there outlives the terminal.
    NoTmux,
}

/// A tmux pane at the moment it was asked. `command` and `cwd` are chosen by
/// programs on the host, so they are shown only through the display filter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../ui/src/lib/generated/")]
pub struct PaneStateDto {
    pub(crate) state: PaneState,
    /// Name of the foreground program, or of the shell at its prompt.
    command: String,
    cwd: String,
    /// Column and row of the cursor, from the top left of the pane.
    cursor: [u32; 2],
    /// Columns and rows of the pane.
    size: [u32; 2],
    history_size: u32,
    /// When the session was created, in seconds since the epoch.
    #[ts(type = "number")]
    session_created: u64,
    /// How many seconds ago that was, by the host's own clock. Null when the
    /// host does not say what time it has.
    #[ts(type = "number | null")]
    pub(crate) session_age: Option<u64>,
    /// Whether the program in the pane has bracketed paste switched on. Null
    /// when the host's tmux does not report it.
    bracketed_paste: Option<bool>,
    /// Whether the pane's shell was started with Tethra's hooks, so that it
    /// reports its next prompt and its next command itself. Without them
    /// nothing will, and what is said here goes out of date unnoticed.
    shell_marks: bool,
    /// The sizes, columns and rows, of the other clients of the session that
    /// have another one than this terminal. tmux redraws the pane for all of
    /// them then where it would scroll it, and lines are lost on the way.
    elsewhere: Vec<[u32; 2]>,
    /// The terminal's own client at the host, to name when the terminal attaches
    /// again. Means nothing to anybody else.
    client: Option<String>,
}

/// Everything the pane-state script said. It stays in this process:
/// [`PaneReport::dto`] is the part of it a window may see, so a fact that must
/// not reach a window can be read by the same query later.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PaneReport {
    state: PaneState,
    command: String,
    cwd: String,
    cursor: [u32; 2],
    size: [u32; 2],
    history_size: u32,
    session_created: u64,
    session_age: Option<u64>,
    bracketed_paste: Option<bool>,
    shell_marks: bool,
    /// What the shell in the pane was given to sign its marks with. It never
    /// reaches a window.
    pub(crate) secret: Option<SessionSecret>,
    /// Who looks at the session.
    pub(crate) clients: Vec<SeenClient>,
}

impl PaneReport {
    /// A report that says only `state`.
    pub(crate) fn bare(state: PaneState) -> Self {
        Self {
            state,
            command: String::new(),
            cwd: String::new(),
            cursor: [0, 0],
            size: [0, 0],
            history_size: 0,
            session_created: 0,
            session_age: None,
            bracketed_paste: None,
            shell_marks: false,
            secret: None,
            clients: Vec::new(),
        }
    }

    pub(crate) fn dto(&self) -> PaneStateDto {
        self.dto_for(None)
    }

    /// What the window of the terminal gets whose client is `me`.
    pub(crate) fn dto_for(&self, me: Option<MuxClient>) -> PaneStateDto {
        let mine = me.and_then(|me| self.clients.iter().find(|client| client.is(me)));
        let others = self.clients.iter();
        let others = others.filter(|one| mine.is_some_and(|mine| mine.size != one.size));
        PaneStateDto {
            elsewhere: others.map(|client| client.size).collect(),
            client: me.map(|me| me.to_string()),
            state: self.state,
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            cursor: self.cursor,
            size: self.size,
            history_size: self.history_size,
            session_created: self.session_created,
            session_age: self.session_age,
            bracketed_paste: self.bracketed_paste,
            shell_marks: self.shell_marks,
        }
    }
}

/// A client of a tmux session, as the host lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SeenClient {
    process: u32,
    parent: u32,
    size: [u32; 2],
}

impl SeenClient {
    fn parse(text: &str) -> Option<Self> {
        let mut numbers = text.split('.').map(|digits| digits.parse().ok());
        let mut next = || numbers.next().flatten();
        Some(Self {
            process: next()?,
            // One that has gone since has none.
            parent: next().unwrap_or(0),
            size: [next()?, next()?],
        })
    }

    /// tmux's client is the process that the tab's command runs in, or its child.
    fn is(&self, client: MuxClient) -> bool {
        client.process == self.process || client.process == self.parent
    }
}

/// The facts tmux states about a pane, in the order the script prints them on
/// one line, `|` between them. None of them is text a program in the pane can
/// choose. A new fact goes at the end: [`parse_pane_state`] reads by position.
const PANE_FACTS: [&str; 13] = [
    "pane_pid",
    "alternate_on",
    "cursor_x",
    "cursor_y",
    "pane_width",
    "pane_height",
    "history_size",
    "session_created",
    "pane_dead",
    "pane_in_mode",
    "session_attached",
    "bracket_paste_flag",
    "pane_tty",
];

const PANE_ANSWER: &str = "tethra-pane|";
const PANE_ANSWER_END: &str = "tethra-pane|end";

/// Whether the shell in the foreground of the terminal `$_tty` reads a line with
/// its editor, for [`mux_pane_state_script`] and [`local_pane_script`].
const READS_A_LINE: &str = r#"    _m=" $( { stty -a <"$_tty" | tr ';\n' '  '; } 2>/dev/null ) "
    case "$_m" in
      *" -icanon "*) case "$_m" in *" -echo "*) _fg=shell ;; *) _fg=wait ;; esac ;;
      *" icanon "*) _fg=wait ;;
    esac
"#;

/// The longest process name and directory a report keeps.
const PANE_COMMAND_MAX: usize = 256;
const PANE_CWD_MAX: usize = 4096;

/// The shells that read a line with an editor, by the name tmux gives the
/// program in a pane: without its directory and without a login shell's `-`.
const LINE_EDITING_SHELLS: [&str; 20] = [
    "ash", "bash", "csh", "dash", "elvish", "fish", "ksh", "lksh", "mksh", "nu", "oksh", "osh",
    "pwsh", "rbash", "rzsh", "sh", "tcsh", "xonsh", "yash", "zsh",
];

/// Whether `command` is the name of a shell. Some systems put a version behind
/// it (`zsh5`, `bash-5.2`).
fn is_shell(command: &str) -> bool {
    let version = |c: char| c.is_ascii_digit() || matches!(c, '.' | '-');
    LINE_EDITING_SHELLS.contains(&command.trim_end_matches(version))
}

/// A script that reports what the active pane of the tmux session `name` is
/// doing. It reads; it types nothing into the pane and changes nothing.
///
/// It prints a status line, the [`PANE_FACTS`] and behind them what time it is
/// (`%s`, which tmux replaces as `date` does), the name of the foreground
/// program, the working directory and an end line. The two texts a program
/// can choose come last, so nothing in them can pass for a fact. The target
/// `=name:` matches the session name exactly: without the `=` tmux would
/// settle for any session whose name starts with it, and without the `:` it
/// would read a `.` in the name as the start of a pane. `has-session` goes
/// first because `display-message` does not fail for a target that is not
/// there: it prints empty facts.
///
/// Whether the shell or one of its jobs is in the foreground is read from the
/// process table: the pane's first process leads the terminal's foreground
/// process group only while no job does. A shell leads it at its prompt and
/// also while one of its builtins asks a question (`read -p '[Y/n] '`), so the
/// modes of the pane's terminal are read as well: a shell that reads a line
/// with its editor has taken the terminal out of line mode and echoes nothing
/// itself. Only then does the status line say `shell`. A shell in the
/// foreground with any other modes is `wait`, and one whose terminal could not
/// be read stays `unknown`. Whether that first process is a shell at all the
/// script does not judge: [`parse_pane_state`] goes by its name.
///
/// The status line goes on with `hooks` when the first process is zsh or bash as
/// `ssh_default_wrapper_command` starts the two with their hooks, and with
/// `none` otherwise. The process table tells them from every other shell a
/// pane can hold: one the wrapper has no hooks for, a `sh` (bash reads no
/// `--rcfile` under that name), a shell that a start-up file put in the place
/// of the first, and one that tmux started by itself, in a second window or on
/// a host whose shell integration is switched off.
///
/// It ends with what the session keeps: the stamp of its integration and the
/// secret its shell was given, a dot behind each. Every program in the pane
/// can set the two options, to any text. With its line breaks gone that text
/// stays on this line, and [`kept_secret`] reads nothing but a secret.
pub(crate) fn mux_pane_state_script(name: &str) -> Result<String, String> {
    let name = mux_name(name)?;
    let facts = PANE_FACTS
        .iter()
        .map(|fact| format!("#{{{fact}}}"))
        .collect::<Vec<_>>()
        .join("|");
    // The two facts the script itself needs, by their place among the facts.
    let fields = PANE_FACTS
        .iter()
        .map(|fact| match *fact {
            "pane_pid" => "_pid",
            "pane_tty" => "_tty",
            _ => "_x",
        })
        .collect::<Vec<_>>()
        .join(" ");
    // The host's login shell runs this, and that is zsh as often as sh: zsh
    // does not split `$var` into words, and ksh reads a bare `|` in a pattern
    // as "or". So every line is taken apart by `read`, which all of them do
    // the same way.
    Ok(format!(
        r#"{PATH_PRELUDE}command -v tmux >/dev/null 2>&1 || {{ echo '{PANE_ANSWER}notmux'; echo '{PANE_ANSWER_END}'; exit 0; }}
_t='={name}:'
_o=$(tmux -u -L tethra has-session -t "$_t" \; display-message -p -t "$_t" '{facts}|%s' \; display-message -p -t "$_t" '#{{pane_current_command}}' \; display-message -p -t "$_t" '#{{pane_current_path}}' 2>/dev/null) || {{ echo '{PANE_ANSWER}gone'; echo '{PANE_ANSWER_END}'; exit 0; }}
IFS='|' read -r {fields} _x <<TETHRA_PANE_EOF
$_o
TETHRA_PANE_EOF
_fg=unknown
_a=; _b=; _c=
if [ -r "/proc/$_pid/stat" ]; then
  # After the name in parentheses: state, parent, process group, session,
  # terminal, foreground process group.
  read -r _x _x _a _x _x _b _x <<TETHRA_PANE_EOF
$(sed 's/^.*) //' "/proc/$_pid/stat" 2>/dev/null)
TETHRA_PANE_EOF
  read -r _c <<TETHRA_PANE_EOF
$( {{ tr '\000' ' ' <"/proc/$_pid/cmdline"; }} 2>/dev/null)
TETHRA_PANE_EOF
else
  read -r _a _b _c <<TETHRA_PANE_EOF
$(ps -ww -o pgid= -o tpgid= -o args= -p "$_pid" 2>/dev/null)
TETHRA_PANE_EOF
fi
if [ -n "$_a" ] && [ -n "$_b" ]; then
  if [ "$_a" != "$_b" ]; then
    _fg=job
  else
{READS_A_LINE}  fi
fi
case "$_c" in
  *"/zsh -l -i"|*"/bash --rcfile "*"/tethra-si."*" -i") _h=hooks ;;
  *) _h=none ;;
esac
{PARENT_OF}_l=$(tmux -u -L tethra list-clients -t "$_t" -F '#{{client_pid}} #{{client_width}} #{{client_height}}' 2>/dev/null | while IFS=' ' read -r _c _x _y; do
  printf '%s.%s.%s.%s,' "$_c" "$(_parent "$_c")" "$_x" "$_y"
done)
_k=$(tmux -u -L tethra show-options -qv -t "$_t" @tethra_iv \; show-options -qv -t "$_t" @tethra_k 2>/dev/null | tr '\n' '.')
printf '%s\n' "{PANE_ANSWER}ok|$_fg|$_h|$_k|$_l"
printf '%s\n' "$_o"
echo '{PANE_ANSWER_END}'
"#
    ))
}

/// How many lines above the screen a window gets to see of what a session has
/// kept.
const KEPT_LINES: u32 = 5000;

const KEPT_ANSWER: &str = "tethra-kept|";
const KEPT_ANSWER_END: &str = "tethra-kept|end";

/// A script that prints the screen of a session and the newest of the lines
/// above it. They are printed as text, without colours.
pub(crate) fn mux_kept_script(name: &str) -> Result<String, String> {
    let name = mux_name(name)?;
    Ok(format!(
        "{PATH_PRELUDE}echo '{KEPT_ANSWER}'
tmux -u -L tethra capture-pane -p -S -{KEPT_LINES} -t '={name}:' 2>/dev/null && echo '{KEPT_ANSWER_END}'
"
    ))
}

/// The lines that [`mux_kept_script`] printed, oldest first. `None` when tmux
/// had nothing to show.
///
/// What a program prints may hold control characters that tmux keeps as they
/// are: those of one byte are gone, but a sequence can also begin with one that
/// has two bytes in UTF-8 (U+009B, U+009D). A terminal that such a line is
/// shown in again would take orders from it. So no control character gets
/// past here. A tab, which tmux keeps as well, becomes the spaces that the
/// screen has for it.
pub(crate) fn parse_kept(stdout: &str) -> Option<Vec<String>> {
    let lines: Vec<&str> = stdout.split('\n').collect();
    let start = lines.iter().position(|line| *line == KEPT_ANSWER)?;
    let end = lines.iter().rposition(|line| *line == KEPT_ANSWER_END)?;
    let kept = lines.get(start + 1..end)?;
    let plain = |line: &&str| {
        let mut text = String::with_capacity(line.len());
        let mut column = 0;
        for c in line.chars() {
            if c == '\t' {
                let stop = column / 8 * 8 + 8;
                text.extend(std::iter::repeat_n(' ', stop - column));
                column = stop;
            } else if !c.is_control() {
                text.push(c);
                column += 1;
            }
        }
        text.trim_end().to_owned()
    };
    Some(kept.iter().map(plain).collect())
}

const CLEAR_ANSWER: &str = "tethra-clear|";

/// A script that empties a session when its user clears the terminal: the row
/// that is `keep` rows above the cursor becomes the first one, and tmux forgets
/// what was above it.
///
/// Only the output of the pane can do that to its screen, so the script writes
/// to the terminal that the pane's programs write to. The cursor goes up with
/// its row. Neither a shell at its prompt nor a program that prints below its
/// command has to draw anything again, and nobody is sent a key. A program on
/// the other screen keeps what it has drawn; there only the lines above go.
pub(crate) fn mux_clear_script(name: &str, keep: u32) -> Result<String, String> {
    let name = mux_name(name)?;
    // Line feeds (`ESC D`) and not `CSI S`, which a tmux of before 2017 does not
    // know. The last one, `CSI 3 J`, has tmux drop the lines of before.
    Ok(format!(
        r#"{PATH_PRELUDE}_t='={name}:'
IFS='|' read -r _tty _y _h _alt _dead <<TETHRA_CLEAR_EOF
$(tmux -u -L tethra display-message -p -t "$_t" '#{{pane_tty}}|#{{cursor_y}}|#{{pane_height}}|#{{alternate_on}}|#{{pane_dead}}' 2>/dev/null)
TETHRA_CLEAR_EOF
[ -n "$_h" ] || exit 0
# The terminal of one that has ended can be somebody else's by now.
[ "$_dead" != 1 ] || exit 0
if [ "$_alt" = 1 ]; then
  tmux -u -L tethra clear-history -t "$_t" 2>/dev/null && echo '{CLEAR_ANSWER}above'
  exit 0
fi
_up=$((_y-{keep}))
_down=$((_h-1-_y))
_s=
if [ "$_up" -gt 0 ]; then
  [ "$_down" -le 0 ] || _s="\\033[${{_down}}B"
  _i=0
  while [ "$_i" -lt "$_up" ]; do _s="$_s\\033D"; _i=$((_i+1)); done
  _s="$_s\\033[$((_up+_down))A"
fi
printf "$_s\\033[3J" 2>/dev/null >"$_tty" && echo '{CLEAR_ANSWER}screen'
"#
    ))
}

/// What [`mux_clear_script`] has done: `true` the screen, `false` only the lines
/// above it. `None`: nothing. What a host greets with need not end its line.
pub(crate) fn parse_mux_clear(stdout: &str) -> Option<bool> {
    let (_greeting, said) = stdout.rsplit_once(CLEAR_ANSWER)?;
    match said.trim_end() {
        "screen" => Some(true),
        "above" => Some(false),
        _ => None,
    }
}

/// A script that asks this machine what the terminal `tty` is doing whose shell
/// is the process `pid`. Its first line is the foreground, in the words of
/// [`mux_pane_state_script`]; the second is the name of the program there.
///
/// The name is that of any process of the foreground group: the first command
/// of a pipeline leads the group, and may have ended long ago.
#[cfg(unix)]
fn local_pane_script(pid: u32, tty: &str) -> String {
    format!(
        r#"_tty='{tty}'
read -r _a _b <<TETHRA_PANE_EOF
$(ps -o pgid= -o tpgid= -p {pid} 2>/dev/null)
TETHRA_PANE_EOF
_fg=unknown
if [ "${{_a:-0}}" -gt 0 ] && [ "${{_b:-0}}" -gt 0 ]; then
  if [ "$_a" != "$_b" ]; then
    _fg=job
  else
{READS_A_LINE}  fi
fi
echo "$_fg"
ps -A -o pgid= -o comm= 2>/dev/null | while read -r _g _n; do
  if [ "$_g" = "$_b" ]; then echo "$_n"; break; fi
done
"#
    )
}

/// What a terminal on this machine is doing, as [`PaneReport`] says it for one
/// on a host. Takes a few hundredths of a second, so not on an async thread.
#[cfg(unix)]
pub(crate) fn local_pane_report(shell: &platform::ShellPlace) -> PaneReport {
    let unknown = || PaneReport::bare(PaneState::Unknown);
    let tty = shell.tty.to_string_lossy();
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.');
    if !tty.starts_with("/dev/") || !tty.chars().all(plain) {
        return unknown();
    }
    let mut asked = Command::new("/bin/sh");
    asked.arg("-c").arg(local_pane_script(shell.pid, &tty));
    let Ok(answer) = asked.stderr(std::process::Stdio::null()).output() else {
        return unknown();
    };
    parse_local_pane(&String::from_utf8_lossy(&answer.stdout))
}

/// Read the answer of [`local_pane_script`].
#[cfg(unix)]
fn parse_local_pane(stdout: &str) -> PaneReport {
    let mut lines = stdout.lines();
    let foreground = lines.next().unwrap_or_default();
    // A path on macOS, and a login shell has a `-` in front of its name.
    let program = lines.next().unwrap_or_default();
    let program = program.rsplit('/').next().unwrap_or_default();
    let program = program.strip_prefix('-').unwrap_or(program);
    let state = match foreground {
        "shell" if is_shell(program) => PaneState::Prompt,
        "job" => PaneState::Running,
        _ => PaneState::Unknown,
    };
    PaneReport {
        command: clip(program, PANE_COMMAND_MAX),
        ..PaneReport::bare(state)
    }
}

/// Read the answer of [`mux_pane_state_script`]. Anything that is not a whole,
/// well-formed answer is [`PaneState::Unknown`]: a wrong guess about a pane is
/// worse than none.
pub(crate) fn parse_pane_state(stdout: &str) -> PaneReport {
    let unknown = || PaneReport::bare(PaneState::Unknown);
    let lines: Vec<&str> = stdout.lines().collect();
    // A start-up file of the login shell may print before the answer, and a
    // directory name may hold a line that looks like the end line: the answer
    // runs from the first status line to the last end line.
    let Some(start) = lines.iter().position(|line| line.starts_with(PANE_ANSWER)) else {
        return unknown();
    };
    let Some(end) = lines.iter().rposition(|line| *line == PANE_ANSWER_END) else {
        return unknown();
    };
    if end <= start {
        return unknown();
    }
    let status: Vec<&str> = lines[start][PANE_ANSWER.len()..].splitn(5, '|').collect();
    let (foreground, hooks, kept, clients) = match status[..] {
        ["gone"] => return PaneReport::bare(PaneState::Gone),
        ["notmux"] => return PaneReport::bare(PaneState::NoTmux),
        ["ok", foreground, hooks @ ("hooks" | "none")] => (foreground, hooks, "", ""),
        ["ok", foreground, hooks @ ("hooks" | "none"), kept] => (foreground, hooks, kept, ""),
        ["ok", foreground, hooks @ ("hooks" | "none"), kept, clients] => {
            (foreground, hooks, kept, clients)
        }
        _ => return unknown(),
    };
    // tmux prints nothing for a name or a directory it does not know, and the
    // shell drops empty lines at the end of what it captured.
    let Some((facts, texts)) = lines[start + 1..end].split_first() else {
        return unknown();
    };
    let command = texts.first().copied().unwrap_or_default();
    let cwd = texts.get(1..).unwrap_or_default();
    let facts: Vec<&str> = facts.split('|').collect();
    let number = |index: usize| facts.get(index).and_then(|text| text.parse::<u64>().ok());
    let small = |index: usize| number(index).and_then(|value| u32::try_from(value).ok());
    let (Some(alternate), Some(dead), Some(in_mode)) = (number(1), number(8), number(9)) else {
        return unknown();
    };
    let (Some(cursor_x), Some(cursor_y), Some(width), Some(height)) =
        (small(2), small(3), small(4), small(5))
    else {
        return unknown();
    };
    let (Some(history_size), Some(session_created)) = (small(6), number(7)) else {
        return unknown();
    };
    // `shell` is the pane's first process reading key by key, as a shell does
    // at its prompt. It need not be a shell: after `exec less`, or in a session
    // whose command is a coding agent, another program has that place and reads
    // the same way. A shell that leads the foreground in any other way (`wait`)
    // is not known to be at its prompt either, and while tmux itself has the
    // pane in a mode (copy mode, a chooser) no key typed reaches the prompt.
    let state = match (foreground, alternate, dead) {
        ("shell", 0, 0) if in_mode == 0 && is_shell(command) => PaneState::Prompt,
        ("job", 0, 0) => PaneState::Running,
        ("job", 1, 0) => PaneState::Tui,
        _ => PaneState::Unknown,
    };
    PaneReport {
        state,
        command: clip(command, PANE_COMMAND_MAX),
        cwd: clip(&cwd.join("\n"), PANE_CWD_MAX),
        cursor: [cursor_x, cursor_y],
        size: [width, height],
        history_size,
        session_created,
        session_age: number(PANE_FACTS.len()).map(|now| now.saturating_sub(session_created)),
        bracketed_paste: match facts.get(11).copied() {
            Some("1") => Some(true),
            Some("0") => Some(false),
            _ => None,
        },
        shell_marks: hooks == "hooks",
        secret: kept_secret(kept),
        clients: clients.split(',').filter_map(SeenClient::parse).collect(),
    }
}

/// The secret in what a session keeps: the stamp of its integration and the 64
/// digits, a dot behind each. A session with another stamp is about to be
/// replaced by the tab that asks, and its shell goes with it.
fn kept_secret(kept: &str) -> Option<SessionSecret> {
    let digits = kept.strip_prefix(TMUX_INTEGRATION_VERSION)?;
    SessionSecret::from_hex(digits.strip_prefix('.')?.strip_suffix('.')?)
}

/// The first `max` characters of `text`.
fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[allow(dead_code)]
pub fn export_bindings(cfg: &ts_rs::Config) {
    MuxEnsureResultDto::export_all(cfg).unwrap();
    MissingToolDto::export_all(cfg).unwrap();
    ToolsProbeDto::export_all(cfg).unwrap();
    MuxSessionDto::export_all(cfg).unwrap();
    SessionWatchDto::export_all(cfg).unwrap();
    PaneStateDto::export_all(cfg).unwrap();
    SessionProbe::export_all(cfg).unwrap();
}

#[cfg(test)]
mod pane_state_tests {
    //! The pane-state query: the text of the script, answers recorded from a
    //! real tmux, and the script itself run by real shells against a tmux
    //! server of the test's own.

    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    use super::*;

    const NAME: &str = "tethra-ab12cd34";

    fn script() -> String {
        mux_pane_state_script(NAME).expect("a plain name")
    }

    #[test]
    fn the_script_finds_tmux_and_names_the_session_exactly() {
        let script = script();
        assert!(script.starts_with(PATH_PRELUDE));
        assert!(script.contains("_t='=tethra-ab12cd34:'"));
        // One run of tmux says what the pane is doing, one who looks at it and
        // one what the session keeps, and every command they are given reads
        // that one target.
        assert_eq!(script.matches("tmux -").count(), 3);
        assert_eq!(
            script
                .matches("tmux -u -L tethra has-session -t \"$_t\" ")
                .count(),
            1
        );
        assert_eq!(script.matches("display-message -p -t \"$_t\"").count(), 3);
        assert_eq!(
            script
                .matches("show-options -qv -t \"$_t\" @tethra_")
                .count(),
            2
        );
        assert!(script.contains("list-clients -t \"$_t\" "));
        assert_eq!(script.matches(" -t ").count(), 7);
    }

    #[test]
    fn the_script_asks_for_every_fact_in_order() {
        let script = script();
        let asked = "'#{pane_pid}|#{alternate_on}|#{cursor_x}|#{cursor_y}|#{pane_width}|\
#{pane_height}|#{history_size}|#{session_created}|#{pane_dead}|#{pane_in_mode}|\
#{session_attached}|#{bracket_paste_flag}|#{pane_tty}|%s'";
        assert!(script.contains(asked), "{script}");
        // What a program in the pane can choose comes after the facts.
        let facts = script.find(asked).expect("checked above");
        let command = script.find("#{pane_current_command}").expect("asked for");
        let cwd = script.find("#{pane_current_path}").expect("asked for");
        assert!(facts < command && command < cwd);
    }

    #[test]
    fn the_script_types_nothing_and_changes_nothing() {
        let script = script();
        for word in [
            "send-keys",
            "send-prefix",
            "paste-buffer",
            "kill-",
            "respawn",
            "new-session",
            "set-option",
            "set -",
            "run-shell",
            "pipe-pane",
            "resize",
        ] {
            assert!(!script.contains(word), "the script holds `{word}`");
        }
        // The one thing it does with the pane's terminal is to read its modes.
        assert_eq!(script.matches("stty").count(), 1);
        assert!(script.contains("stty -a <\"$_tty\""));
    }

    #[test]
    fn a_name_that_could_leave_its_quotes_or_its_target_is_refused() {
        for name in [
            "",
            "  ",
            "a'b",
            "a\nb",
            "a\"b",
            "x'; touch pwned; '",
            "a:b",
            "a b",
            "a$b",
        ] {
            assert!(
                mux_pane_state_script(name).is_err(),
                "{name:?} was accepted"
            );
        }
        assert!(mux_pane_state_script(&"n".repeat(65)).is_err());
        for name in [
            "tethra-ab12cd34",
            "tethra-proj-1",
            "a.b_c-D9",
            &"n".repeat(64),
        ] {
            assert!(mux_pane_state_script(name).is_ok(), "{name:?} was refused");
        }
    }

    // Answers recorded from tmux 3.7b on macOS with bash 3.2 and zsh 5.9 in
    // the pane; only the directory is renamed. Those whose facts do not end
    // with the terminal's path were recorded before the script asked for it:
    // the script reads it, the report does not. The last word of their status
    // line was added when the script began to say it.

    /// bash at an empty prompt, `lab> `, after `clear`.
    const AT_PROMPT: &str = "tethra-pane|ok|shell|hooks\n\
        8267|0|5|0|80|24|9|1796936561|0|0|0|0|/dev/ttys000\n\
        bash\n\
        /home/qa\n\
        tethra-pane|end\n";

    /// What [`AT_PROMPT`] says.
    fn at_prompt() -> PaneReport {
        PaneReport {
            history_size: 9,
            shell_marks: true,
            ..report(PaneState::Prompt)
        }
    }

    fn report(state: PaneState) -> PaneReport {
        PaneReport {
            state,
            command: "bash".into(),
            cwd: "/home/qa".into(),
            cursor: [5, 0],
            size: [80, 24],
            history_size: 0,
            session_created: 1_796_936_561,
            session_age: None,
            bracketed_paste: Some(false),
            shell_marks: false,
            secret: None,
            clients: Vec::new(),
        }
    }

    fn recorded(status: &str, facts: &str, command: &str) -> PaneReport {
        parse_pane_state(&format!(
            "tethra-pane|{status}\n{facts}\n{command}\n/home/qa\ntethra-pane|end\n"
        ))
    }

    #[test]
    fn a_shell_reading_a_line_in_the_foreground_is_a_prompt() {
        assert_eq!(parse_pane_state(AT_PROMPT), at_prompt());
        // `echo HALF > x` typed and not sent: the cursor has moved, no more.
        assert_eq!(
            recorded(
                "ok|shell|none",
                "8267|0|18|0|80|24|0|1796936561|0|0|0|0",
                "bash"
            ),
            PaneReport {
                cursor: [18, 0],
                ..report(PaneState::Prompt)
            }
        );
        // zsh at its prompt: its line editor has bracketed paste on.
        assert_eq!(
            recorded(
                "ok|shell|none",
                "8714|0|5|0|80|24|1|1796936580|0|0|0|1",
                "zsh"
            ),
            PaneReport {
                command: "zsh".into(),
                history_size: 1,
                session_created: 1_796_936_580,
                session_age: None,
                bracketed_paste: Some(true),
                ..report(PaneState::Prompt)
            }
        );
    }

    #[test]
    fn a_job_in_the_foreground_is_running_and_on_the_alternate_screen_a_tui() {
        // `sleep 30`.
        assert_eq!(
            recorded(
                "ok|job|none",
                "8267|0|0|1|80|24|0|1796936561|0|0|0|0",
                "sleep"
            ),
            PaneReport {
                command: "sleep".into(),
                cursor: [0, 1],
                ..report(PaneState::Running)
            }
        );
        // A shell started from the shell is a job like any other.
        assert_eq!(
            recorded(
                "ok|job|none",
                "8267|0|5|6|80|24|0|1796936561|0|0|0|0",
                "bash"
            ),
            PaneReport {
                cursor: [5, 6],
                ..report(PaneState::Running)
            }
        );
        // `less /etc/services`.
        assert_eq!(
            recorded(
                "ok|job|none",
                "8267|1|13|23|80|24|0|1796936561|0|0|0|0",
                "less"
            ),
            PaneReport {
                command: "less".into(),
                cursor: [13, 23],
                ..report(PaneState::Tui)
            }
        );
    }

    #[test]
    fn anything_the_host_is_not_sure_of_is_unknown() {
        // bash inside `read -p '[Y/n] '`: the shell leads the foreground and
        // is not reading a line with its editor. Then the alternate screen
        // with the shell in the foreground, a pane whose process has ended, a
        // process table that gave no answer.
        for (foreground, facts) in [
            ("wait", "8267|0|6|1|80|24|9|1796936561|0|0|0|0|/dev/ttys000"),
            ("shell", "8267|1|5|0|80|24|0|1796936561|0|0|0|0"),
            ("job", "8267|0|5|0|80|24|0|1796936561|1|0|0|0"),
            ("shell", "8267|0|5|0|80|24|0|1796936561|1|0|0|0"),
            ("unknown", "8267|0|5|0|80|24|0|1796936561|0|0|0|0"),
            ("", "8267|0|5|0|80|24|0|1796936561|0|0|0|0"),
        ] {
            let answer = format!(
                "tethra-pane|ok|{foreground}|none\n{facts}\nbash\n/home/qa\ntethra-pane|end\n"
            );
            assert_eq!(
                parse_pane_state(&answer).state,
                PaneState::Unknown,
                "{answer}"
            );
        }
    }

    /// `exec less`, `exec ssh box`, or a session whose command is a coding
    /// agent: the pane's first process leads the foreground with its terminal
    /// in a line editor's modes, and there is no shell that could be at its
    /// prompt.
    #[test]
    fn only_a_shell_can_be_at_a_prompt() {
        let facts = "8267|0|5|0|80|24|0|1796936561|0|0|0|0|/dev/ttys000";
        for shell in [
            "bash", "zsh", "fish", "sh", "ash", "dash", "ksh", "mksh", "tcsh", "nu", "pwsh",
            // As some systems name a version of their own.
            "zsh5", "bash-5.2", "ksh93",
        ] {
            let report = recorded("ok|shell|none", facts, shell);
            assert_eq!(report.state, PaneState::Prompt, "{shell}");
            assert_eq!(report.command, shell);
        }
        for program in [
            "less",
            "ssh",
            "python3.12",
            "node",
            "claude",
            "2.1.0",
            "nvim",
            "top",
            "shellcheck",
            "bashtop",
            "",
            "5",
        ] {
            let report = recorded("ok|shell|none", facts, program);
            assert_eq!(report.state, PaneState::Unknown, "{program}");
            assert_eq!(report.command, program);
        }
        // A shell started from the shell stays a running program.
        assert_eq!(
            recorded("ok|job|none", facts, "zsh").state,
            PaneState::Running
        );
    }

    /// While tmux shows a pane's history (copy mode) or a chooser of its own,
    /// keys go to tmux and the screen is not the shell's. What runs in the
    /// pane still runs.
    #[test]
    fn a_pane_that_tmux_has_in_a_mode_of_its_own_is_not_at_its_prompt() {
        for (foreground, alternate, in_mode, expected) in [
            ("shell", 0, 0, PaneState::Prompt),
            ("shell", 0, 1, PaneState::Unknown),
            ("shell", 0, 2, PaneState::Unknown),
            ("job", 0, 1, PaneState::Running),
            ("job", 1, 1, PaneState::Tui),
        ] {
            let facts =
                format!("8267|{alternate}|5|0|80|24|9|1796936561|0|{in_mode}|1|0|/dev/pts/3");
            let report = recorded(&format!("ok|{foreground}|none"), &facts, "bash");
            assert_eq!(report.state, expected, "{foreground}, {in_mode} modes");
        }
    }

    #[test]
    fn a_report_says_whether_the_shell_has_hooks_whatever_the_pane_is_doing() {
        for (hooks, expected) in [("hooks", true), ("none", false)] {
            for (foreground, alternate, state) in [
                ("shell", 0, PaneState::Prompt),
                ("job", 0, PaneState::Running),
                ("job", 1, PaneState::Tui),
                ("wait", 0, PaneState::Unknown),
            ] {
                let facts = format!("8267|{alternate}|5|0|80|24|0|1796936561|0|0|0|0");
                let report = recorded(&format!("ok|{foreground}|{hooks}"), &facts, "bash");
                assert_eq!(report.state, state);
                assert_eq!(report.shell_marks, expected, "{foreground} {hooks}");
                assert_eq!(report.dto().shell_marks, expected, "{foreground} {hooks}");
            }
        }
    }

    #[test]
    fn a_missing_session_and_a_missing_tmux_are_told_apart() {
        assert_eq!(
            parse_pane_state("tethra-pane|gone\ntethra-pane|end\n"),
            PaneReport::bare(PaneState::Gone)
        );
        assert_eq!(
            parse_pane_state("tethra-pane|notmux\ntethra-pane|end\n"),
            PaneReport::bare(PaneState::NoTmux)
        );
    }

    #[test]
    fn a_directory_may_hold_any_character() {
        let answer = "tethra-pane|ok|shell|none\n\
            8267|0|5|0|80|24|0|1796936561|0|0|0|0\n\
            bash\n\
            /home/qa/we|ird dir/caf\u{e9}\n\
            tethra-pane|end\n\
            tethra-pane|ok|job|hooks\n\
            tethra-pane|end\n";
        // Even a line break, and lines that look like the script's own.
        assert_eq!(
            parse_pane_state(answer).cwd,
            "/home/qa/we|ird dir/caf\u{e9}\ntethra-pane|end\ntethra-pane|ok|job|hooks"
        );
        assert_eq!(parse_pane_state(answer).state, PaneState::Prompt);
        assert!(!parse_pane_state(answer).shell_marks);
    }

    #[test]
    fn an_older_tmux_does_not_say_whether_paste_is_bracketed() {
        for (facts, expected) in [
            ("8267|0|5|0|80|24|0|1796936561|0|0|0|", None),
            ("8267|0|5|0|80|24|0|1796936561|0|0|0", None),
            ("8267|0|5|0|80|24|0|1796936561|0|0|0|1", Some(true)),
            ("8267|0|5|0|80|24|0|1796936561|0|0|0|0", Some(false)),
            // A fact added after it does not move it.
            ("8267|0|5|0|80|24|0|1796936561|0|0|0|1|later", Some(true)),
        ] {
            let answer =
                format!("tethra-pane|ok|shell|none\n{facts}\nbash\n/home/qa\ntethra-pane|end\n");
            let parsed = parse_pane_state(&answer);
            assert_eq!(parsed.bracketed_paste, expected, "{facts}");
            assert_eq!(parsed.state, PaneState::Prompt, "{facts}");
        }
    }

    #[test]
    fn what_a_login_shell_prints_around_the_answer_is_ignored() {
        let noisy = format!("Welcome to qa-box\r\nLast login: never\r\n{AT_PROMPT}goodbye\n");
        assert_eq!(parse_pane_state(&noisy), at_prompt());
        let crlf = AT_PROMPT.replace('\n', "\r\n");
        assert_eq!(parse_pane_state(&crlf), at_prompt());
    }

    #[test]
    fn an_answer_cut_short_or_made_of_noise_is_unknown() {
        let unknown = PaneReport::bare(PaneState::Unknown);
        // Every proper prefix of a good answer: a channel that closed early.
        for end in 0..AT_PROMPT.len() - 1 {
            assert_eq!(parse_pane_state(&AT_PROMPT[..end]), unknown, "cut at {end}");
        }
        for noise in [
            "",
            "\n\n",
            "command not found: tmux",
            "tethra-pane|end\n",
            "tethra-pane|end\ntethra-pane|ok|shell|none\n",
            "tethra-pane|ok|shell|none\ntethra-pane|end\n",
            "tethra-pane|ok|shell\n1|0|5|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|\n1|0|5|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|surprise\n1|0|5|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|nonesuch\n1|0|5|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|surprise\ntethra-pane|end\n",
            "tethra-pane|ok|shell|none\nnot|numbers|at|all\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|none\n1|0|-5|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|none\n1|0|5|0|80|24|0|1\nbash\n/\ntethra-pane|end\n",
            "tethra-pane|ok|shell|none\n1|0|99999999999|0|80|24|0|1|0|0|0|0\nbash\n/\ntethra-pane|end\n",
            "\u{1b}[2J\u{0}\u{7f}",
        ] {
            assert_eq!(parse_pane_state(noise), unknown, "{noise:?}");
        }
    }

    #[test]
    fn a_report_keeps_no_more_than_a_name_and_a_path_can_be() {
        let answer = format!(
            "tethra-pane|ok|job|none\n8267|0|5|0|80|24|0|1796936561|0|0|0|0\n{}\n/{}\ntethra-pane|end\n",
            "c".repeat(10_000),
            "\u{e9}".repeat(10_000)
        );
        let parsed = parse_pane_state(&answer);
        assert_eq!(parsed.command, "c".repeat(PANE_COMMAND_MAX));
        assert_eq!(parsed.cwd.chars().count(), PANE_CWD_MAX);
        assert_eq!(parsed.state, PaneState::Running);
    }

    fn digits() -> String {
        "0123456789abcdef".repeat(4)
    }

    #[test]
    fn the_secret_is_in_the_report_and_in_nothing_that_leaves_this_process() {
        let secret = SessionSecret::from_hex(&digits()).expect("64 digits");
        let kept = format!("hooks|{TMUX_INTEGRATION_VERSION}.{}.", digits());
        let report = parse_pane_state(&AT_PROMPT.replacen("hooks", &kept, 1));
        let expected = PaneReport {
            secret: Some(secret),
            ..at_prompt()
        };
        assert_eq!(report, expected);
        let json = serde_json::to_string(&report.dto()).expect("serializes");
        let without = serde_json::to_string(&at_prompt().dto()).expect("serializes");
        assert_eq!(json, without);
        assert!(!format!("{report:?}").contains("0123456789abcdef"));

        for kept in [
            "hooks|",
            "hooks|.",
            "hooks|..",
            &format!("hooks|{TMUX_INTEGRATION_VERSION}."),
            &format!("hooks|{}.", digits()),
            &format!("hooks|{TMUX_INTEGRATION_VERSION}.{}", digits()),
            &format!("hooks|{TMUX_INTEGRATION_VERSION}.{}..", digits()),
            &format!("hooks|{TMUX_INTEGRATION_VERSION}.{}|.", digits()),
        ] {
            let report = parse_pane_state(&AT_PROMPT.replacen("hooks", kept, 1));
            assert_eq!(report, at_prompt(), "{kept}");
        }
    }

    #[test]
    fn the_window_gets_the_report_under_the_names_it_expects() {
        let json = serde_json::to_value(report(PaneState::Prompt).dto()).expect("serializes");
        assert_eq!(
            json,
            serde_json::json!({
                "state": "prompt",
                "command": "bash",
                "cwd": "/home/qa",
                "cursor": [5, 0],
                "size": [80, 24],
                "historySize": 0,
                "sessionCreated": 1_796_936_561u64,
                "sessionAge": null,
                "bracketedPaste": false,
                "shellMarks": false,
                "elsewhere": [],
                "client": null,
            })
        );
        let states = [
            PaneState::Prompt,
            PaneState::Running,
            PaneState::Tui,
            PaneState::Unknown,
            PaneState::Gone,
        ]
        .map(|state| serde_json::to_value(state).expect("serializes"));
        assert_eq!(states, ["prompt", "running", "tui", "unknown", "gone"]);
        let bare = serde_json::to_value(PaneReport::bare(PaneState::Gone).dto()).expect("ok");
        assert_eq!(bare["bracketedPaste"], serde_json::Value::Null);
    }

    #[test]
    fn only_clients_of_another_size_are_told_and_only_to_a_terminal_that_is_known() {
        let said = |clients: &str| {
            let text = format!(
                "tethra-pane|ok|shell|hooks|3.|{clients}
1|0|0|0|80|24|0|5|0|0|0|0|9
zsh
/
tethra-pane|end
"
            );
            parse_pane_state(&text)
        };
        let me = MuxClient::parse("40.7");
        let sizes = |clients: &str, me| said(clients).dto_for(me).elsewhere;
        let all = "41.40.80.24,50.9.80.24,60.9.100.30,61..79.24,broken,1.2.3,";
        assert_eq!(sizes(all, me), [[100, 30], [79, 24]]);
        assert_eq!(sizes("40.7.80.24,50.9.100.24", me), [[100, 24]]);
        assert!(sizes("50.9.100.24", me).is_empty(), "this one is not there");
        assert!(sizes(all, None).is_empty());
        assert_eq!(said("").state, PaneState::Prompt);
        assert_eq!(said("").dto_for(me).client.as_deref(), Some("40.7"));
    }

    // ---------------------------------------------------------------------
    // The script against a real tmux
    // ---------------------------------------------------------------------

    /// Label of the lab's tmux socket: never the app's own `tethra`.
    pub(super) const LAB_LABEL: &str = "lab";
    pub(super) const WAIT: Duration = Duration::from_secs(10);

    /// A tmux server of the test's own, in a directory the test made, with
    /// shells that see nothing of the machine they run on. It ends with the
    /// lab, and by itself after two minutes if the test run is killed.
    pub(super) struct Lab {
        root: PathBuf,
        tmux: PathBuf,
    }

    fn required() -> bool {
        std::env::var_os("TETHRA_REQUIRE_SHELLS").is_some_and(|value| value == "1")
    }

    /// Wait for `child` to end by itself and say whether it ended well. One
    /// that is still running after `limit` is stopped: a shell that cannot
    /// read a script may run it over and over.
    fn ended_well_within(child: &mut Child, limit: Duration) -> bool {
        let started = Instant::now();
        loop {
            if let Some(status) = child.try_wait().expect("wait for the program") {
                return status.success();
            }
            if started.elapsed() > limit {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// A program of the base system, if this machine has it.
    fn base_program(name: &str) -> Option<PathBuf> {
        ["/bin", "/usr/bin"]
            .iter()
            .map(|dir| Path::new(dir).join(name))
            .find(|path| path.is_file())
    }

    /// A program of the base system, or `None` (said out loud) without it.
    pub(super) fn installed(name: &str) -> Option<PathBuf> {
        let found = base_program(name);
        if found.is_none() {
            assert!(
                !required(),
                "{name} is not installed and TETHRA_REQUIRE_SHELLS=1"
            );
            eprintln!("skipped: {name} is not installed");
        }
        found
    }

    impl Lab {
        pub(super) fn start() -> Option<Lab> {
            static COUNT: AtomicUsize = AtomicUsize::new(0);
            let Some(tmux) = look_up("tmux") else {
                assert!(
                    !required(),
                    "tmux is not installed and TETHRA_REQUIRE_SHELLS=1"
                );
                eprintln!("skipped: tmux is not installed");
                return None;
            };
            // Short names: the socket's path has to fit in a socket address.
            let root = std::env::temp_dir().join(format!(
                "tp{}x{}",
                std::process::id(),
                COUNT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(root.join("home")).expect("lab directory");
            // Ubuntu's zshrc runs compinit unless this is set in .zshenv, and
            // asks a question when a completion directory is writable by
            // others. The question blocks the prompt. The variable is how
            // that file says to leave compinit out.
            fs::write(root.join("home/.zshenv"), "skip_global_compinit=1\n").expect("lab zshenv");
            // tmux reports directories with symlinks resolved.
            let root = root.canonicalize().expect("lab directory path");
            let lab = Lab { root, tmux };
            lab.tmux(&[
                "-f",
                "/dev/null",
                "new-session",
                "-d",
                "-s",
                "guard",
                "sleep 120; tmux kill-server",
            ]);
            Some(lab)
        }

        pub(super) fn home(&self) -> PathBuf {
            self.root.join("home")
        }

        /// PATH of everything the lab starts: the base system and tmux.
        fn path(&self) -> String {
            let tmux_dir = self.tmux.parent().expect("tmux lives in a directory");
            format!("/usr/bin:/bin:{}", tmux_dir.display())
        }

        fn try_tmux(&self, args: &[&str]) -> Option<String> {
            let output = std::process::Command::new(&self.tmux)
                .env_clear()
                .env("TMUX_TMPDIR", &self.root)
                .env("HOME", self.home())
                .env("PATH", self.path())
                .env("TERM", "xterm-256color")
                .args(["-L", LAB_LABEL])
                .args(args)
                .output()
                .expect("run tmux");
            output
                .status
                .success()
                .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
        }

        pub(super) fn tmux(&self, args: &[&str]) -> String {
            self.try_tmux(args)
                .unwrap_or_else(|| panic!("tmux {args:?} failed"))
        }

        /// Start a session whose pane runs `shell` (bash or zsh) with no
        /// start-up file, in `dir`, and wait for its prompt.
        pub(super) fn session(&self, name: &str, shell: &Path, dir: &Path) {
            let flags = if shell.ends_with("zsh") {
                "-f -i"
            } else {
                "--norc --noprofile -i"
            };
            // `exec` all the way: the pane's first process is the shell, as in
            // a session the app starts.
            let command = format!(
                "exec env -i HOME='{home}' ZDOTDIR='{home}' PATH='{path}' TERM=xterm-256color \
                 BASH_SILENCE_DEPRECATION_WARNING=1 PS1='lab> ' '{shell}' {flags}",
                home = self.home().display(),
                path = self.path(),
                shell = shell.display(),
            );
            let dir = dir.display().to_string();
            self.tmux(&[
                "new-session",
                "-d",
                "-s",
                name,
                "-x",
                "80",
                "-y",
                "24",
                "-c",
                &dir,
                &command,
            ]);
            // A captured row has no trailing blanks.
            self.wait_for_screen(name, |screen| screen.starts_with("lab>"));
        }

        /// Start a session as the app does on a host whose login shell is
        /// `shell`: the app's own wrapper puts the shell into the pane. `rc`
        /// is every shell's start-up file there.
        fn wrapped_session(&self, name: &str, shell: &Path, rc: &str) {
            let wrapper = self.root.join("wrapper");
            let text = ssh_client_core::terminal::ssh_default_wrapper_command();
            fs::write(&wrapper, text).expect("write the wrapper");
            for file in [".bashrc", ".zshrc", ".profile"] {
                fs::write(self.home().join(file), format!("{rc}\n"))
                    .expect("write a start-up file");
            }
            let command = format!(
                "exec env -i HOME='{home}' SHELL='{shell}' TMPDIR='{root}' PATH='{path}' \
                 TERM=xterm-256color BASH_SILENCE_DEPRECATION_WARNING=1 \
                 skip_global_compinit=1 PS1='lab> ' \
                 /bin/sh '{wrapper}'",
                home = self.home().display(),
                shell = shell.display(),
                root = self.root.display(),
                path = self.path(),
                wrapper = wrapper.display(),
            );
            self.tmux(&[
                "new-session",
                "-d",
                "-s",
                name,
                "-x",
                "80",
                "-y",
                "24",
                &command,
            ]);
            self.wait_for_screen(name, |screen| screen.contains("lab>"));
        }

        /// Press Enter in the pane of `name` and return what its program sends
        /// to the terminal until it has drawn the next prompt.
        fn sent_for_the_next_prompt(&self, name: &str) -> String {
            let sent = self.root.join(format!("{name}.sent"));
            let target = format!("={name}:");
            let copy = format!("cat > '{}'", sent.display());
            self.tmux(&["pipe-pane", "-t", &target, &copy]);
            self.press(name, "Enter");
            let started = Instant::now();
            loop {
                let bytes = fs::read(&sent).unwrap_or_default();
                let text = String::from_utf8_lossy(&bytes).into_owned();
                if text.contains("lab>") {
                    self.tmux(&["pipe-pane", "-t", &target]);
                    return text;
                }
                assert!(started.elapsed() < WAIT, "no prompt after Enter: {text:?}");
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        /// A process table as proc(5) lays it out, holding the first process
        /// of the pane of `name`, and the script reading that table instead of
        /// the machine's. The test writes its files.
        fn linux_process_table(&self, name: &str) -> (String, PathBuf, String) {
            let target = format!("={name}:");
            let pid = self.tmux(&["display-message", "-p", "-t", &target, "#{pane_pid}"]);
            let pid = pid.trim().to_owned();
            let table = self.root.join("proc").join(&pid);
            fs::create_dir_all(&table).expect("directory");
            let script = mux_pane_state_script(name)
                .expect("a plain name")
                .replace("-L tethra ", &format!("-L {LAB_LABEL} "));
            assert_eq!(script.matches("\"/proc/$_pid/stat\"").count(), 2);
            assert_eq!(script.matches("\"/proc/$_pid/cmdline\"").count(), 1);
            let script = script.replace("\"/proc/", &format!("\"{}/proc/", self.root.display()));
            (pid, table, script)
        }

        /// Type `text` into the pane of `name`, as a person at the keyboard.
        pub(super) fn type_text(&self, name: &str, text: &str) {
            self.tmux(&["send-keys", "-t", &format!("={name}:"), "-l", text]);
        }

        pub(super) fn press(&self, name: &str, key: &str) {
            self.tmux(&["send-keys", "-t", &format!("={name}:"), key]);
        }

        fn screen(&self, name: &str) -> String {
            self.tmux(&["capture-pane", "-p", "-t", &format!("={name}:")])
        }

        fn wait_for_screen(&self, name: &str, ready: impl Fn(&str) -> bool) -> String {
            let started = Instant::now();
            loop {
                let screen = self.screen(name);
                if ready(&screen) {
                    return screen;
                }
                assert!(
                    started.elapsed() < WAIT,
                    "the pane never got there:\n{screen}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        /// Run the pane-state script for `name` the way an SSH server runs a
        /// command: the login shell with `-c`, a bare environment, no terminal.
        fn ask_with(&self, login_shell: &Path, name: &str) -> PaneReport {
            let script = mux_pane_state_script(name)
                .expect("a plain name")
                .replace("-L tethra ", &format!("-L {LAB_LABEL} "));
            assert!(script.contains(&format!("-L {LAB_LABEL} ")));
            self.run(login_shell, &script)
        }

        fn run(&self, login_shell: &Path, script: &str) -> PaneReport {
            let mut shell = std::process::Command::new(login_shell);
            shell.arg("-c").arg(handed_to(login_shell, script));
            let (ended_well, stdout, stderr) = self.printed(&mut shell, WAIT);
            assert!(
                ended_well && stderr.is_empty(),
                "{} said {stderr:?} and printed {stdout:?}",
                login_shell.display(),
            );
            parse_pane_state(&stdout)
        }

        /// Run `command` as an SSH server would, a bare environment and no
        /// terminal, for at most `limit`. Whether it ended well by itself, and
        /// what it printed: into files, so that a program that never stops
        /// printing cannot hold the test up.
        pub(super) fn printed(
            &self,
            command: &mut std::process::Command,
            limit: Duration,
        ) -> (bool, String, String) {
            static COUNT: AtomicUsize = AtomicUsize::new(0);
            let count = COUNT.fetch_add(1, Ordering::SeqCst);
            let paths = ["out", "err"].map(|kind| self.root.join(format!("{kind}{count}")));
            let [out, err] = paths
                .each_ref()
                .map(|path| fs::File::create(path).expect("a file for the output"));
            let mut child = command
                .env_clear()
                .env("TMUX_TMPDIR", &self.root)
                .env("HOME", self.home())
                .env("ZDOTDIR", self.home())
                .env("PATH", "/usr/bin:/bin")
                .stdin(Stdio::null())
                .stdout(out)
                .stderr(err)
                .spawn()
                .expect("start the program");
            let ended_well = ended_well_within(&mut child, limit);
            let [stdout, stderr] = paths.map(|path| {
                let bytes = fs::read(&path).expect("read the output");
                let _ = fs::remove_file(&path);
                String::from_utf8_lossy(&bytes).into_owned()
            });
            (ended_well, stdout, stderr)
        }

        /// Ask until the pane is in `state`: a program takes a moment to
        /// start, and no test may pass by sleeping.
        fn wait_for(&self, login_shell: &Path, name: &str, state: PaneState) -> PaneReport {
            let started = Instant::now();
            loop {
                let report = self.ask_with(login_shell, name);
                if report.state == state {
                    return report;
                }
                assert!(
                    started.elapsed() < WAIT,
                    "the pane never became {state:?}: {report:?}\n{}",
                    self.screen(name)
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        /// As [`Self::wait_for`], until the foreground program has this name.
        /// A report can say the pane is running while the name is still the
        /// shell's, for the moment its own prompt command takes.
        fn wait_for_command(&self, login_shell: &Path, name: &str, command: &str) -> PaneReport {
            self.wait_named(login_shell, name, PaneState::Running, command)
        }

        /// As [`Self::wait_for`], until the pane is in `state` and the
        /// foreground program has this name. A report can name the shell for
        /// the moment its own prompt command takes.
        fn wait_named(
            &self,
            login_shell: &Path,
            name: &str,
            state: PaneState,
            command: &str,
        ) -> PaneReport {
            let started = Instant::now();
            loop {
                let report = self.ask_with(login_shell, name);
                if report.state == state && report.command == command {
                    return report;
                }
                assert!(
                    started.elapsed() < WAIT,
                    "the pane never ran {command} as {state:?}: {report:?}\n{}",
                    self.screen(name)
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = self.try_tmux(&["kill-server"]);
            // A shell that is told to go writes its history before it does,
            // into the directory being removed, and then that fails.
            let started = Instant::now();
            while fs::remove_dir_all(&self.root).is_err()
                && self.root.exists()
                && started.elapsed() < WAIT
            {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// The shells an SSH server may run the script with: the three almost
    /// every host has, and dash and ksh where this machine has them, because
    /// each reads a script a little differently. And two that cannot read one.
    pub(super) fn login_shells() -> Vec<PathBuf> {
        let mut shells: Vec<PathBuf> = ["sh", "bash", "zsh"]
            .into_iter()
            .filter_map(installed)
            .collect();
        let others = ["dash", "ksh", "tcsh", "fish"];
        shells.extend(others.into_iter().filter_map(base_program));
        shells
    }

    /// What `login_shell` gets to read. Each of those that can be the `sh` of a
    /// host gets the script as it is, the others the line that brings it there.
    pub(super) fn handed_to(login_shell: &Path, script: &str) -> String {
        if login_shell.ends_with("tcsh") || login_shell.ends_with("fish") {
            for_login_shell(script)
        } else {
            script.to_owned()
        }
    }

    /// The shells a pane may run.
    fn pane_shells() -> Vec<PathBuf> {
        ["bash", "zsh"].into_iter().filter_map(installed).collect()
    }

    #[test]
    fn a_real_pane_is_read_the_same_by_every_login_shell() {
        let Some(lab) = Lab::start() else { return };
        for (index, shell) in pane_shells().iter().enumerate() {
            let name = format!("tethra-lab{index}");
            lab.session(&name, shell, &lab.home());
            let shell_name = shell.file_name().expect("a file").to_string_lossy();

            for login in login_shells() {
                let at_prompt = lab.wait_for(&login, &name, PaneState::Prompt);
                assert_eq!(at_prompt.command, shell_name, "{}", login.display());
                assert_eq!(at_prompt.cwd, lab.home().display().to_string());
                assert_eq!(at_prompt.size, [80, 24]);
                assert_eq!(at_prompt.cursor, ["lab> ".len() as u32, 0]);
                assert!(at_prompt.session_created > 1_700_000_000);
            }

            lab.type_text(&name, "sleep 30");
            lab.press(&name, "Enter");
            for login in login_shells() {
                // Running can still name the shell while its prompt command
                // goes. The foreground program is sleep once that is over.
                let running = lab.wait_for_command(&login, &name, "sleep");
                assert_eq!(running.command, "sleep", "{}", login.display());
            }
            lab.press(&name, "C-c");
            lab.wait_for(Path::new("/bin/sh"), &name, PaneState::Prompt);

            // The alternate screen, without leaning on any one pager.
            lab.type_text(&name, r"printf '\033[?1049h'; sleep 30");
            lab.press(&name, "Enter");
            for login in login_shells() {
                let tui = lab.wait_named(&login, &name, PaneState::Tui, "sleep");
                assert_eq!(tui.command, "sleep", "{}", login.display());
            }
        }
    }

    #[test]
    fn asking_leaves_a_half_typed_line_exactly_as_it_was() {
        let Some(lab) = Lab::start() else { return };
        let marker = lab.home().join("ran");
        for (index, shell) in pane_shells().iter().enumerate() {
            let name = format!("tethra-lab{index}");
            lab.session(&name, shell, &lab.home());
            // The pane's directory is the lab's home.
            let typed = "touch ran";
            lab.type_text(&name, typed);
            let before = lab.wait_for_screen(&name, |screen| screen.contains(typed));

            for login in login_shells() {
                for _ in 0..5 {
                    let report = lab.ask_with(&login, &name);
                    assert_eq!(report.state, PaneState::Prompt);
                    let line_end = ("lab> ".len() + typed.len()) as u32;
                    assert_eq!(report.cursor, [line_end % 80, line_end / 80]);
                }
            }

            assert_eq!(lab.screen(&name), before);
            assert!(!marker.exists(), "the half-typed command ran");
            // The line was still the person's to finish.
            lab.press(&name, "Enter");
            let started = Instant::now();
            while !marker.exists() {
                assert!(started.elapsed() < WAIT, "Enter did not run the line");
                std::thread::sleep(Duration::from_millis(20));
            }
            fs::remove_file(&marker).expect("remove the marker");
        }
    }

    /// A shell that asks a question with one of its own builtins leads the
    /// foreground exactly as a shell at its prompt does, and a key typed then
    /// answers the question. Only a shell that reads a line with its editor
    /// is at its prompt.
    #[test]
    fn a_shell_asking_a_question_is_not_at_its_prompt() {
        let Some(lab) = Lab::start() else { return };
        for (index, shell) in pane_shells().iter().enumerate() {
            let name = format!("tethra-lab{index}");
            lab.session(&name, shell, &lab.home());
            let shell_name = shell.file_name().expect("a file").to_string_lossy();
            // The question, and whether its answer is a whole line. The last
            // of each asks the way a password is asked for: nothing is shown.
            let questions = if shell.ends_with("zsh") {
                [
                    ("read 'answer?[Y/n] '", true),
                    ("read -q '?[Y/n] '", false),
                    ("read -s 'answer?[Y/n] '", true),
                ]
            } else {
                [
                    ("read -p '[Y/n] ' answer", true),
                    ("read -n 1 -p '[Y/n] ' answer", false),
                    ("read -s -p '[Y/n] ' answer", true),
                ]
            };
            for (question, whole_line) in questions {
                lab.type_text(&name, question);
                lab.press(&name, "Enter");
                let asked =
                    lab.wait_for_screen(&name, |screen| screen.trim_end().ends_with("[Y/n]"));

                for login in login_shells() {
                    let report = lab.ask_with(&login, &name);
                    assert_eq!(
                        report.state,
                        PaneState::Unknown,
                        "{question} in {shell_name}, asked with {}",
                        login.display()
                    );
                    assert_eq!(report.command, shell_name);
                }

                // The question is still waiting for its answer, and with the
                // answer given the shell is back at its prompt.
                assert_eq!(lab.screen(&name), asked);
                lab.type_text(&name, "n");
                if whole_line {
                    lab.press(&name, "Enter");
                }
                lab.wait_for(Path::new("/bin/sh"), &name, PaneState::Prompt);
            }
        }
    }

    /// The limit of the query, pinned so that nobody takes `Prompt` for more
    /// than it is: a builtin that reads a single key without showing it puts
    /// the terminal in the very mode a line editor does.
    #[test]
    fn a_builtin_reading_one_hidden_key_cannot_be_told_from_a_prompt() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        lab.type_text("tethra-lab0", "read -s -n 1 -p 'any key' answer");
        lab.press("tethra-lab0", "Enter");
        lab.wait_for_screen("tethra-lab0", |screen| {
            screen.trim_end().ends_with("any key")
        });

        // bash may show the question before it changes the terminal's modes.
        let report = lab.wait_for(Path::new("/bin/sh"), "tethra-lab0", PaneState::Prompt);

        assert_eq!(report.command, "bash");
        assert!(lab.screen("tethra-lab0").trim_end().ends_with("any key"));
    }

    /// A session keeps the secret that its first shell was given, for whoever
    /// attaches to it later. Nothing else that a program may put in its place
    /// is taken for one, nor for anything else the pane could be doing.
    #[test]
    fn the_secret_a_session_keeps_is_read_and_nothing_else_is() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let keep = |option: &str, value: &str| {
            lab.tmux(&["set-option", "-t", "=tethra-lab0:", option, value]);
        };
        let digits = digits();
        let other_stamp = format!("{TMUX_INTEGRATION_VERSION}0");
        let ours = TMUX_INTEGRATION_VERSION;
        for login in login_shells() {
            let shell = login.display();
            lab.tmux(&["set-option", "-u", "-t", "=tethra-lab0:", "@tethra_k"]);
            let before = lab.ask_with(&login, "tethra-lab0");
            assert_eq!(before.state, PaneState::Prompt, "{shell}");
            assert_eq!(before.secret, None, "{shell}");
            for (stamp, kept, is_one) in [
                (ours, &*digits, true),
                (&*other_stamp, &*digits, false),
                (ours, &digits[1..], false),
                (ours, &format!("{digits}0"), false),
                (ours, &digits.to_uppercase(), false),
                (ours, &format!("{digits}\n"), false),
                (ours, &format!("x\n{digits}"), false),
                (ours, "x|y|z\ntethra-pane|gone\ntethra-pane|end", false),
                (
                    ours,
                    r"x\ntethra-pane|gone\ntethra-pane|end\033[c %s",
                    false,
                ),
            ] {
                keep("@tethra_iv", stamp);
                keep("@tethra_k", kept);
                let report = lab.ask_with(&login, "tethra-lab0");
                let secret = is_one.then(|| SessionSecret::from_hex(&digits).expect("a secret"));
                assert_eq!(report.secret, secret, "{shell}: {kept:?}");
                let others = PaneReport {
                    secret: None,
                    // Asked later, it is older.
                    session_age: before.session_age,
                    ..report
                };
                assert_eq!(others, before, "{shell}: {kept:?}");
            }
        }
    }

    /// Without the terminal's modes a prompt cannot be told from a question,
    /// and then the answer is not a guess.
    #[test]
    fn a_terminal_whose_modes_cannot_be_read_is_not_taken_for_a_prompt() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let script = mux_pane_state_script("tethra-lab0")
            .expect("a plain name")
            .replace("-L tethra ", &format!("-L {LAB_LABEL} "));
        assert_eq!(script.matches("stty -a <\"$_tty\"").count(), 1);
        let no_stty = script.replace("stty -a <", "stty-is-not-installed -a <");
        let no_terminal = script.replace("stty -a <\"$_tty\"", "stty -a <\"$_tty.gone\"");

        for login in login_shells() {
            let shell = login.display();
            assert_eq!(lab.run(&login, &script).state, PaneState::Prompt, "{shell}");
            assert_eq!(
                lab.run(&login, &no_stty).state,
                PaneState::Unknown,
                "{shell}"
            );
            assert_eq!(
                lab.run(&login, &no_terminal).state,
                PaneState::Unknown,
                "{shell}"
            );
        }
    }

    /// `exec` puts a program in the shell's place: the pane's first process
    /// leads the foreground as the shell did, and one that reads single keys
    /// has the terminal in a line editor's modes. Its keys are its own.
    #[test]
    fn a_program_in_the_shells_place_is_not_at_a_prompt() {
        let Some(lab) = Lab::start() else { return };
        for (index, shell) in pane_shells().iter().enumerate() {
            let name = format!("tethra-lab{index}");
            lab.session(&name, shell, &lab.home());
            lab.type_text(&name, "stty -icanon -echo; exec cat");
            lab.press(&name, "Enter");
            let sh = Path::new("/bin/sh");
            let started = Instant::now();
            while lab.ask_with(sh, &name).command != "cat" {
                assert!(started.elapsed() < WAIT, "{}", lab.screen(&name));
                std::thread::sleep(Duration::from_millis(20));
            }

            for login in login_shells() {
                let report = lab.ask_with(&login, &name);
                assert_eq!(report.state, PaneState::Unknown, "{}", login.display());
                assert_eq!(report.command, "cat");
            }
        }
    }

    /// The person scrolled back with tmux's own keys and the connection
    /// dropped: the pane is still in copy mode when the tab reattaches, and a
    /// key typed then moves through the history.
    #[test]
    fn a_pane_left_in_copy_mode_is_not_at_its_prompt() {
        let Some(lab) = Lab::start() else { return };
        for (index, shell) in pane_shells().iter().enumerate() {
            let name = format!("tethra-lab{index}");
            let target = format!("={name}:");
            lab.session(&name, shell, &lab.home());
            lab.tmux(&["copy-mode", "-t", &target]);

            for login in login_shells() {
                let report = lab.ask_with(&login, &name);
                assert_eq!(report.state, PaneState::Unknown, "{}", login.display());
            }

            // Once it has left copy mode it is at its prompt again.
            lab.tmux(&["send-keys", "-t", &target, "-X", "cancel"]);
            lab.wait_for(Path::new("/bin/sh"), &name, PaneState::Prompt);

            // A program goes on running behind copy mode.
            lab.type_text(&name, "sleep 30");
            lab.press(&name, "Enter");
            // The shell is briefly "running" while its own prompt command
            // goes, and the report then still names the shell.
            lab.wait_for_command(Path::new("/bin/sh"), &name, "sleep");
            lab.tmux(&["copy-mode", "-t", &target]);
            let report = lab.ask_with(Path::new("/bin/sh"), &name);
            assert_eq!(report.state, PaneState::Running);
            assert_eq!(report.command, "sleep");
        }
    }

    /// The app's own wrapper starts the shell here, so a change in how it does
    /// that shows up in this test. What the shell then sends says whether the
    /// report was right.
    #[test]
    fn a_report_tells_a_shell_that_sends_marks_from_one_that_never_will() {
        let Some(lab) = Lab::start() else { return };
        let prompt = "PS1='lab> '";
        let mut panes = Vec::new();
        for shell in pane_shells() {
            panes.push((shell, prompt.to_owned(), true));
        }
        if let (Some(bash), Some(zsh)) = (installed("bash"), installed("zsh")) {
            // A shell the login shell's start-up file puts in its place.
            let replaced = format!("export {prompt}; exec '{}' -f", zsh.display());
            panes.push((bash, replaced, false));
        }
        if let Some(dash) = base_program("dash") {
            // A login shell the wrapper has no hooks for.
            panes.push((dash, prompt.to_owned(), false));
        }

        for (index, (shell, rc, expected)) in panes.iter().enumerate() {
            let name = format!("tethra-lab{index}");
            let sh = Path::new("/bin/sh");
            lab.wrapped_session(&name, shell, rc);
            for login in login_shells() {
                let report = lab.ask_with(&login, &name);
                let asked_by = login.display();
                assert_eq!(report.shell_marks, *expected, "{shell:?} {rc:?} {asked_by}");
            }
            let sent = lab.sent_for_the_next_prompt(&name);
            assert_eq!(sent.contains("\x1b]133;A"), *expected, "{sent:?}");

            // The shell is still the pane's first process while a job runs.
            lab.type_text(&name, "sleep 30");
            lab.press(&name, "Enter");
            // The shell is briefly "running" while its own prompt command
            // goes, and the report then still names the shell.
            let report = lab.wait_for_command(sh, &name, "sleep");
            assert_eq!(report.shell_marks, *expected, "{shell:?} {rc:?}");

            // A second window gets a shell from tmux, not from the wrapper.
            let shell = shell.display().to_string();
            lab.tmux(&["set-option", "-g", "default-shell", &shell]);
            lab.tmux(&["new-window", "-t", &format!("={name}:")]);
            lab.wait_for_screen(&name, |screen| screen.contains("lab>"));
            let report = lab.ask_with(sh, &name);
            assert!(!report.shell_marks, "a second window beside {shell}");
        }
    }

    #[test]
    fn a_real_working_directory_comes_back_whole() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        let dir = lab
            .home()
            .join("we|ird dir")
            .join("caf\u{e9} \u{65e5}\u{672c}");
        fs::create_dir_all(&dir).expect("directory");
        lab.session("tethra-lab0", &bash, &dir);

        for login in login_shells() {
            let report = lab.wait_for(&login, "tethra-lab0", PaneState::Prompt);
            assert_eq!(report.cwd, dir.display().to_string(), "{}", login.display());
        }
    }

    #[test]
    fn bracketed_paste_is_reported_as_the_pane_has_it() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let sh = Path::new("/bin/sh");
        let target = "=tethra-lab0:";
        if lab
            .tmux(&[
                "display-message",
                "-p",
                "-t",
                target,
                "#{bracket_paste_flag}",
            ])
            .trim()
            .is_empty()
        {
            // This tmux has no such fact: the report must say so, not guess.
            assert_eq!(lab.ask_with(sh, "tethra-lab0").bracketed_paste, None);
            return;
        }

        lab.type_text("tethra-lab0", r"printf '\033[?2004h'; sleep 30");
        lab.press("tethra-lab0", "Enter");
        let on = lab.wait_for(sh, "tethra-lab0", PaneState::Running);
        assert_eq!(on.bracketed_paste, Some(true));

        lab.press("tethra-lab0", "C-c");
        lab.wait_for(sh, "tethra-lab0", PaneState::Prompt);
        lab.type_text("tethra-lab0", r"printf '\033[?2004l'; sleep 30");
        lab.press("tethra-lab0", "Enter");
        let off = lab.wait_for(sh, "tethra-lab0", PaneState::Running);
        assert_eq!(off.bracketed_paste, Some(false));
    }

    /// A terminal attached to the session `s1` as the app's tab is, and what its
    /// command says about itself before tmux takes over.
    fn attached(
        lab: &Lab,
        cols: u32,
        rows: u32,
    ) -> (Box<dyn platform::LocalPtySession>, MuxClient) {
        use platform::{LocalPty as _, PtySize, ShellSpec};
        let spec = ShellSpec {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                format!("echo \"me=$$.$PPID.\"; tmux -u -L {LAB_LABEL} attach-session -t =s1"),
            ],
            cwd: Some(lab.home()),
            env: vec![
                ("TMUX_TMPDIR".into(), lab.root.display().to_string()),
                ("HOME".into(), lab.home().display().to_string()),
                ("PATH".into(), lab.path()),
                ("TERM".into(), "xterm-256color".into()),
            ],
        };
        let size = PtySize::new(cols, rows);
        let (pty, mut output) = platform_desktop::DesktopLocalPty
            .spawn(spec, size)
            .expect("a terminal");
        let mut said = String::new();
        let me = loop {
            said.push_str(&String::from_utf8_lossy(
                &output.blocking_recv().expect("it says who it is"),
            ));
            if let Some((me, _)) = said
                .split_once("me=")
                .and_then(|(_, rest)| rest.split_once(".\r"))
            {
                break MuxClient::parse(me).expect("two processes");
            }
        };
        std::thread::spawn(move || while output.blocking_recv().is_some() {});
        (pty, me)
    }

    #[test]
    fn the_host_says_who_else_looks_at_the_session_and_how_large_their_window_is() {
        let Some(lab) = Lab::start() else { return };
        let Some(sh) = installed("sh") else { return };
        // The pane is bash. `session` passes bash's flags, and on Linux `sh`
        // is dash, which exits on them. The session is then already gone, and
        // the first capture fails. The report itself is still read by sh.
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("s1", &bash, &lab.home());
        let count = |wanted: usize| {
            let started = Instant::now();
            loop {
                let report = lab.ask_with(&sh, "s1");
                if report.clients.len() == wanted {
                    return report;
                }
                assert!(started.elapsed() < WAIT, "{:?}", report.clients);
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        assert!(count(0).dto_for(None).elsewhere.is_empty());
        let (mine, me) = attached(&lab, 80, 24);
        assert!(
            count(1).dto_for(Some(me)).elsewhere.is_empty(),
            "it is alone"
        );
        let (same, _) = attached(&lab, 80, 24);
        assert!(
            count(2).dto_for(Some(me)).elsewhere.is_empty(),
            "one of the same size"
        );
        let (other, them) = attached(&lab, 100, 30);
        let report = count(3);
        assert_eq!(report.dto_for(Some(me)).elsewhere, [[100, 30]]);
        assert_eq!(report.dto_for(Some(them)).elsewhere, [[80, 24], [80, 24]]);
        for pty in [other, same, mine] {
            pty.close().expect("it closes");
        }
    }

    /// A tmux that does not know a fact prints nothing in its place. The
    /// facts after it keep theirs, for the script as for the report.
    #[test]
    fn a_fact_this_tmux_does_not_know_moves_no_other() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let script = mux_pane_state_script("tethra-lab0")
            .expect("a plain name")
            .replace("-L tethra ", &format!("-L {LAB_LABEL} "));
        assert_eq!(script.matches("#{bracket_paste_flag}").count(), 1);
        let older = script.replace("#{bracket_paste_flag}", "#{no_such_fact}");

        for login in login_shells() {
            let report = lab.run(&login, &older);
            // The terminal's path, the fact after the missing one, was found.
            assert_eq!(report.state, PaneState::Prompt, "{}", login.display());
            assert_eq!(report.bracketed_paste, None);
        }
    }

    #[test]
    fn only_the_session_of_exactly_that_name_answers() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0-longer", &bash, &lab.home());

        for login in login_shells() {
            // tmux alone would take `tethra-lab0` for the start of the name.
            assert_eq!(
                lab.ask_with(&login, "tethra-lab0"),
                PaneReport::bare(PaneState::Gone),
                "{}",
                login.display()
            );
            assert_eq!(
                lab.ask_with(&login, "tethra-lab0-longer").state,
                PaneState::Prompt
            );
        }
        assert!(
            lab.try_tmux(&["has-session", "-t", "tethra-lab0"])
                .is_some()
        );

        // And with no tmux server at all there is no session either.
        lab.tmux(&["kill-server"]);
        for login in login_shells() {
            assert_eq!(
                lab.ask_with(&login, "tethra-lab0-longer"),
                PaneReport::bare(PaneState::Gone),
                "{}",
                login.display()
            );
        }
    }

    #[test]
    fn a_dot_in_a_name_is_part_of_the_name() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        let command = format!(
            "exec env -i HOME='{home}' PATH='{path}' TERM=xterm-256color PS1='lab> ' '{bash}' \
             --norc --noprofile -i",
            home = lab.home().display(),
            path = lab.path(),
            bash = bash.display(),
        );
        lab.tmux(&["new-session", "-d", "-s", "tethra-lab.0", &command]);
        let names = lab.tmux(&["list-sessions", "-F", "#{session_name}"]);
        if !names.lines().any(|name| name == "tethra-lab.0") {
            eprintln!("skipped: this tmux does not keep a dot in a session name");
            return;
        }

        for login in login_shells() {
            let report = lab.wait_for(&login, "tethra-lab.0", PaneState::Prompt);
            assert_eq!(report.command, "bash", "{}", login.display());
        }
    }

    /// A Linux host states the foreground in `/proc/<pid>/stat`, which the
    /// machine running this test may not have. The script is pointed at a
    /// file the test wrote, laid out as proc(5) has it: the number, the name
    /// in brackets, then state, parent, process group, session, terminal and
    /// the terminal's foreground process group.
    #[test]
    fn a_process_table_laid_out_as_on_linux_is_read_the_same() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let (pid, table, script) = lab.linux_process_table("tethra-lab0");

        for (stat, expected) in [
            // The shell leads the foreground: its group is the terminal's.
            (
                format!("{pid} (bash) S 4100 {pid} {pid} 34816 {pid} 4194304 2573 0 0"),
                PaneState::Prompt,
            ),
            // A job does.
            (
                format!("{pid} (bash) S 4100 {pid} {pid} 34816 4242 4194304 2573 0 0"),
                PaneState::Running,
            ),
            // A name may hold blanks and brackets of its own.
            (
                format!("{pid} (a) S 1 (b c) S 4100 {pid} {pid} 34816 {pid} 4194304 2573 0 0"),
                PaneState::Prompt,
            ),
            (
                format!("{pid} (a) S 1 (b c) S 4100 {pid} {pid} 34816 4242 4194304 2573 0 0"),
                PaneState::Running,
            ),
            // A table that says nothing is not taken for an answer.
            (String::new(), PaneState::Unknown),
            (format!("{pid} (bash) S 4100 {pid}"), PaneState::Unknown),
        ] {
            fs::write(table.join("stat"), format!("{stat}\n")).expect("write the table");
            for login in login_shells() {
                assert_eq!(
                    lab.run(&login, &script).state,
                    expected,
                    "{} read {stat:?}",
                    login.display()
                );
            }
        }
    }

    /// The same table states how the first process was started, each argument
    /// ended by a zero byte.
    #[test]
    fn a_start_with_hooks_is_found_in_a_process_table_laid_out_as_on_linux() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let (pid, table, script) = lab.linux_process_table("tethra-lab0");
        let stat = format!("{pid} (bash) S 4100 {pid} {pid} 34816 {pid} 4194304 2573 0 0\n");
        fs::write(table.join("stat"), stat).expect("write the table");

        for (started_as, expected) in [
            (&["/usr/bin/zsh", "-l", "-i"][..], true),
            (
                &["/usr/bin/bash", "--rcfile", "/tmp/tethra-si.AbC123", "-i"],
                true,
            ),
            // A shell the wrapper has no hooks for.
            (&["/usr/bin/fish", "-l", "-i"], false),
            (
                &["/bin/sh", "--rcfile", "/tmp/tethra-si.AbC123", "-i"],
                false,
            ),
            // The shell of a second tmux window, and one that an rc file put
            // in the first one's place.
            (&["-zsh"], false),
            (&["/usr/bin/zsh"], false),
            (
                &["/usr/bin/bash", "--rcfile", "/home/qa/my rc", "-i"],
                false,
            ),
            (
                &["/usr/bin/bash", "-c", "exec /usr/bin/zsh -l -i; true"],
                false,
            ),
            // A process that has ended has no arguments.
            (&[], false),
        ] {
            let cmdline: String = started_as.iter().map(|arg| format!("{arg}\0")).collect();
            fs::write(table.join("cmdline"), cmdline).expect("write the table");
            for login in login_shells() {
                let report = lab.run(&login, &script);
                let shell = login.display();
                assert_eq!(report.state, PaneState::Prompt, "{shell}");
                assert_eq!(report.shell_marks, expected, "{shell} read {started_as:?}");
            }
        }

        fs::remove_file(table.join("cmdline")).expect("remove it again");
        for login in login_shells() {
            let report = lab.run(&login, &script);
            assert_eq!(report.state, PaneState::Prompt, "{}", login.display());
            assert!(!report.shell_marks, "{}", login.display());
        }
    }

    /// Every stty lays the modes out its own way: several to a line with
    /// blanks between them, one to a line, or with `;` after each. The two that
    /// count are found in all of them, and only as whole words.
    #[test]
    fn the_modes_are_found_however_stty_lays_them_out() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let script = mux_pane_state_script("tethra-lab0")
            .expect("a plain name")
            .replace("-L tethra ", &format!("-L {LAB_LABEL} "));

        for (stty, expected) in [
            (
                "printf '%s\\n' 'speed 9600 baud;' '-icanon' '-echo'",
                PaneState::Prompt,
            ),
            ("printf '%s\\n' '-echo' '-icanon'", PaneState::Prompt),
            ("printf '%s\\n' 'lflags: -icanon;-echo;'", PaneState::Prompt),
            // A line editor's modes with one of the two switched back on.
            ("printf '%s\\n' '-icanon' 'echo'", PaneState::Unknown),
            ("printf '%s\\n' 'icanon;-echo;'", PaneState::Unknown),
            // Modes that only begin like the two that count.
            (
                "printf '%s\\n' '-icanon -echoe -echok -echonl -echoctl'",
                PaneState::Unknown,
            ),
            ("printf '%s\\n' '-icanonical -echo'", PaneState::Unknown),
            // Nothing at all.
            ("printf ''", PaneState::Unknown),
        ] {
            let with_layout = script.replace("stty -a <\"$_tty\"", stty);
            assert_ne!(with_layout, script);
            for login in login_shells() {
                assert_eq!(
                    lab.run(&login, &with_layout).state,
                    expected,
                    "{stty} read by {}",
                    login.display()
                );
            }
        }
    }

    /// csh and its kin cannot read the script at all. What they print instead
    /// is no answer, and no answer is unknown. Started where interrupts are
    /// ignored, as a background job of a script is, tcsh runs the text again
    /// after every error and never ends: the app stops waiting for a host
    /// after two seconds, and so does this test.
    #[test]
    fn a_login_shell_that_cannot_read_the_script_is_unknown() {
        let Some(lab) = Lab::start() else { return };
        let Some(bash) = installed("bash") else {
            return;
        };
        let Some(tcsh) = base_program("tcsh") else {
            eprintln!("skipped: tcsh is not installed");
            return;
        };
        lab.session("tethra-lab0", &bash, &lab.home());
        let script = mux_pane_state_script("tethra-lab0")
            .expect("a plain name")
            .replace("-L tethra ", &format!("-L {LAB_LABEL} "));

        for start in [
            "exec \"$0\" -f -c \"$1\"",
            "trap '' INT; exec \"$0\" -f -c \"$1\"",
        ] {
            let mut shell = std::process::Command::new("/bin/sh");
            shell.args(["-c", start]).arg(&tcsh).arg(&script);
            let asked = Instant::now();

            let (_, stdout, _) = lab.printed(&mut shell, Duration::from_secs(2));

            assert_eq!(
                parse_pane_state(&stdout),
                PaneReport::bare(PaneState::Unknown),
                "{start}"
            );
            assert!(asked.elapsed() < WAIT, "{start}");
        }
        // The pane was there to be read: the same question in sh is answered.
        let asked_in_sh = lab.ask_with(Path::new("/bin/sh"), "tethra-lab0");
        assert_eq!(asked_in_sh.state, PaneState::Prompt);
    }

    #[test]
    fn a_host_where_tmux_is_not_installed_says_so() {
        let Some(lab) = Lab::start() else { return };
        if ["/usr/bin/tmux", "/bin/tmux"]
            .iter()
            .any(|path| Path::new(path).is_file())
        {
            eprintln!("skipped: tmux is part of this machine's base system");
            return;
        }
        // The same script, looking where there is no tmux.
        let script = mux_pane_state_script(NAME)
            .expect("a plain name")
            .replace("/opt/homebrew/", "/nowhere/")
            .replace("/usr/local/", "/nowhere/");
        for login in login_shells() {
            assert_eq!(
                lab.run(&login, &script),
                PaneReport::bare(PaneState::NoTmux),
                "{}",
                login.display()
            );
        }
    }
}
