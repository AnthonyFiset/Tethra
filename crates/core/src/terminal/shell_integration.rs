//! Shell integration scripts and SSH connect wrappers (OSC 133 + OSC 7).
//!
//! Scripts are pure data. Local temp-file wrapping lives in the desktop shell
//! (platform APIs are forbidden in `core`).

use super::mark_key::MARK_KEY_PLACEHOLDER;
use super::shell_startup::{
    BASH_BOOTSTRAP_RCFILE, PWSH_BOOTSTRAP, PWSH_INTEGRATION, ZSH_BOOTSTRAP_ZSHENV,
};

/// The hook for bash: OSC 133 marks for prompts and commands, OSC 7 for the
/// directory. Harmless if the outer terminal ignores the sequences. The file
/// says what it sends and what it expects; a start-up file of the app's
/// sources it (see `shell_startup`).
pub const BASH_INTEGRATION: &str = include_str!("hooks/tethra.bash");

/// The hook for zsh.
pub const ZSH_INTEGRATION: &str = include_str!("hooks/tethra.zsh");

/// The hook for Windows PowerShell 5.1 and PowerShell 7.
pub const PWSH_HOOK: &str = PWSH_INTEGRATION;

/// Where a command for a host says whether the shell leaves an empty row
/// above its prompt. A command that still has it starts a shell that does not.
const PROMPT_ROW_PLACEHOLDER: &str = "__TETHRA_PROMPT_ROW__";

/// `command` for a shell that leaves an empty row between a command and the
/// prompt behind it (`row`), or none. Nothing changes in a command that starts
/// no shell with a hook.
pub fn with_prompt_row(command: &str, row: bool) -> String {
    command.replace(PROMPT_ROW_PLACEHOLDER, if row { "1" } else { "0" })
}

/// Where a script for a host has the directory that its shell starts in. A
/// script that still has it starts the shell where the login put it.
const START_DIR_PLACEHOLDER: &str = "__TETHRA_START_DIR__";

/// The longest path a system takes, in bytes.
const START_DIR_MAX: usize = 4096;

/// Whether a shell on a host can be told to start in `dir`. A path that is not
/// absolute says nothing without the shell it came from.
pub fn is_start_dir(dir: &str) -> bool {
    dir.starts_with('/') && dir.len() <= START_DIR_MAX && !dir.contains('\0')
}

/// `script` for a shell that starts in `dir`, or in the home directory where
/// there is no such directory on the host, or none the user may enter.
///
/// A directory can be called anything, and what is told here may come from the
/// host. So the script gets no character of the name but letters, digits and
/// three that mean nothing to `sh`; every other byte travels as an octal
/// escape, which `printf` reads and nothing else. It cannot end a quote or a
/// here-document, nor pass for one of the placeholders.
pub fn with_start_dir(script: &str, dir: Option<&str>) -> String {
    let encoded: String = dir
        .filter(|dir| is_start_dir(dir))
        .unwrap_or_default()
        .bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'/' | b'.' | b'-' => {
                char::from(byte).to_string()
            }
            _ => format!("\\{byte:03o}"),
        })
        .collect();
    script.replace(START_DIR_PLACEHOLDER, &encoded)
}

/// `sh` lines that go to that directory. The `x` keeps the line ends that a
/// name ends with: `$( )` drops them.
const GO_TO_START_DIR: &str = r#"_sd=$(printf '__TETHRA_START_DIR__x')
[ "$_sd" = x ] || { cd "${_sd%x}" && export PWD; } 2>/dev/null || :
unset _sd
"#;

/// Prepend common user tool paths (Homebrew, etc.) so non-login SSH sessions
/// still find `brew` / `tmux` / CLIs the way Terminal.app does.
const PATH_BOOTSTRAP: &str = r#"
for _tethra_p in /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin /usr/local/sbin "$HOME/.local/bin"; do
  [ -d "$_tethra_p" ] || continue
  case ":$PATH:" in *":$_tethra_p:"*) ;; *) PATH="$_tethra_p:$PATH" ;; esac
done
export PATH
unset _tethra_p
"#;

/// A hook or start-up file as it travels to a host: without its comments. No
/// line of those files is inside a string that goes over several lines and
/// starts with `#`, and a test compares what the shells make of both.
fn without_comments(text: &str) -> String {
    text.lines()
        .filter(|line| {
            let words = line.trim_start();
            !words.is_empty() && !words.starts_with('#')
        })
        .flat_map(|line| [line, "\n"])
        .collect()
}

/// `sh` lines that find the login shell of the account, in `_shell`.
const FIND_LOGIN_SHELL: &str = r#"_shell="${SHELL:-}"
if [ -z "$_shell" ] && command -v getent >/dev/null 2>&1; then
  _shell=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)
fi
if [ -z "$_shell" ] && [ -x /usr/bin/dscl ]; then
  _shell=$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{print $2}')
fi
_shell="${_shell:-/bin/sh}"
"#;

/// The `sh` script that starts the account's login shell on a host, with its
/// hook when it is zsh, bash or PowerShell. Any other shell starts as it is:
/// a working terminal without marks. `sh` is one of those, whatever it is on
/// the host:
/// dash ends at once when it is started with `--rcfile`, and bash under that
/// name does not read the file. A host with no room for the files gets its
/// shell without the hook.
///
/// The hook and the start-up file are the ones of a local tab, in a directory
/// of the shell's own, which the start-up file removes. The key goes into the
/// environment in the last step, for a shell that takes it out again.
pub fn ssh_default_wrapper_script() -> String {
    format!(
        r#"export COLORTERM="${{COLORTERM:-truecolor}}"
# Inside tmux the variable says tmux, which programs there go by.
[ -n "${{TMUX:-}}" ] || {{ TERM_PROGRAM=Tethra; export TERM_PROGRAM; }}
{start_dir}{path_bootstrap}{find_login_shell}# The files of both shells: one may take the place of the other.
_tethra_files() {{
  _td=$(mktemp -d "${{TMPDIR:-/tmp}}/tethra-si.XXXXXX") || exec "$_shell" -l -i
  {{
    cat > "$_td/tethra.zsh" <<'TETHRA_EOF_HOOK' &&
{zsh_hook}TETHRA_EOF_HOOK
    cat > "$_td/.zshenv" <<'TETHRA_EOF_START' &&
{zsh_start}TETHRA_EOF_START
    cat > "$_td/tethra.bash" <<'TETHRA_EOF_HOOK' &&
{bash_hook}TETHRA_EOF_HOOK
    cat > "$_td/bashrc" <<'TETHRA_EOF_START' &&
{bash_start}TETHRA_EOF_START
    cat > "$_td/tethra.ps1" <<'TETHRA_EOF_HOOK' &&
{pwsh_hook}TETHRA_EOF_HOOK
    cat > "$_td/bootstrap.ps1" <<'TETHRA_EOF_START'
{pwsh_start}TETHRA_EOF_START
  }} || {{ rm -rf -- "$_td"; exec "$_shell" -l -i; }}
}}
# A shell with no hook still starts. The mark is not shown; the app reads it
# as "blocks are not available here" and leaves the tab a plain terminal.
_tethra_plain() {{
  _name=${{1##*/}}
  _name=$(printf '%s' "$_name" | tr '[:upper:]' '[:lower:]')
  _name=${{_name%.exe}}
  _name=$(printf '%s' "$_name" | tr -cd 'a-z0-9')
  [ -n "$_name" ] || _name=other
  _name=$(printf '%.16s' "$_name")
  printf '\033]133;U;sh=%s\007' "$_name"
  shift
  exec "$@"
}}
case "${{_shell##*/}}" in
  zsh)
    _tethra_files
    # Where the system's own file moves ZDOTDIR, zsh would not read the file
    # it is given, and would keep the variables that file takes away.
    if grep -q '^[^#]*ZDOTDIR' /etc/zshenv /etc/zsh/zshenv 2>/dev/null &&
      [ "$(ZDOTDIR="$_td" "$_shell" -c 'printf "\n%s" "$ZDOTDIR"' 2>/dev/null | tail -n 1)" != "$_td" ]; then
      rm -rf -- "$_td"
      exec "$_shell" -l -i
    fi
    if [ -n "${{ZDOTDIR+set}}" ]; then
      TETHRA_USER_ZDOTDIR="$ZDOTDIR"
      export TETHRA_USER_ZDOTDIR
    fi
    ZDOTDIR="$_td" TETHRA_ZSH_HOOK="$_td/tethra.zsh" TETHRA_HOOK_RM=1
    TETHRA_MARK_KEY='{key}' TETHRA_PROMPT_ROW='{row}'
    export ZDOTDIR TETHRA_ZSH_HOOK TETHRA_HOOK_RM TETHRA_MARK_KEY TETHRA_PROMPT_ROW
    exec "$_shell" -l -i
    ;;
  bash)
    _tethra_files
    TETHRA_BASH_HOOK="$_td/tethra.bash" TETHRA_BASH_LOGIN=1 TETHRA_HOOK_RM=1
    TETHRA_MARK_KEY='{key}' TETHRA_PROMPT_ROW='{row}'
    export TETHRA_BASH_HOOK TETHRA_BASH_LOGIN TETHRA_HOOK_RM TETHRA_MARK_KEY TETHRA_PROMPT_ROW
    exec "$_shell" --rcfile "$_td/bashrc" -i
    ;;
  pwsh|powershell|pwsh.exe|powershell.exe)
    _tethra_files
    TETHRA_PWSH_HOOK="$_td/tethra.ps1" TETHRA_HOOK_RM=1
    TETHRA_MARK_KEY='{key}' TETHRA_PROMPT_ROW='{row}'
    export TETHRA_PWSH_HOOK TETHRA_HOOK_RM TETHRA_MARK_KEY TETHRA_PROMPT_ROW
    exec "$_shell" -NoProfile -NoExit -Command ". '$_td/bootstrap.ps1'"
    ;;
  csh|tcsh) _tethra_plain "$_shell" "$_shell" -l ;;
  sh|dash|ash|ksh|ksh93|mksh|fish|nu|xonsh) _tethra_plain "$_shell" "$_shell" -l -i ;;
  *) _tethra_plain "$_shell" "$_shell" ;;
esac
"#,
        start_dir = GO_TO_START_DIR,
        path_bootstrap = PATH_BOOTSTRAP.trim_start(),
        find_login_shell = FIND_LOGIN_SHELL,
        zsh_hook = without_comments(ZSH_INTEGRATION),
        zsh_start = without_comments(ZSH_BOOTSTRAP_ZSHENV),
        bash_hook = without_comments(BASH_INTEGRATION),
        bash_start = without_comments(BASH_BOOTSTRAP_RCFILE),
        pwsh_hook = without_comments(PWSH_HOOK),
        pwsh_start = without_comments(PWSH_BOOTSTRAP),
        key = MARK_KEY_PLACEHOLDER,
        row = PROMPT_ROW_PLACEHOLDER,
    )
}

/// Longest word of [`stage0_encode`], in bytes: csh takes words of 1024.
const STAGE0_WORD: usize = 900;

/// One command line that runs the `sh` script `script`, for `sshd` to hand to
/// the account's login shell, whichever that is.
///
/// The script travels as the format of a `printf`, which `sh` evaluates:
/// printable ASCII as it is, everything else and the four characters that mean
/// something on the way (`'` to every shell, `!` to csh, `\` and `%` to
/// printf) as an octal escape. So the line is made of plain words in single
/// quotes, and csh, tcsh and fish read it like every POSIX shell. No word is
/// cut inside an escape or inside a placeholder.
pub fn stage0_encode(script: &str) -> String {
    let mut line = String::from(r#"exec sh -c 'IFS=; eval "$(printf "$*")"' tethra"#);
    let mut word = String::new();
    let mut rest = script;
    while !rest.is_empty() {
        let piece = [MARK_KEY_PLACEHOLDER, PROMPT_ROW_PLACEHOLDER]
            .into_iter()
            .find(|placeholder| rest.starts_with(placeholder))
            .map_or_else(|| rest.chars().next().map_or(1, char::len_utf8), str::len);
        let (now, later) = rest.split_at(piece);
        let encoded: String = now
            .bytes()
            .map(|byte| match byte {
                b'\'' | b'!' | b'\\' | b'%' => format!("\\{byte:03o}"),
                b' '..=b'~' => char::from(byte).to_string(),
                _ => format!("\\{byte:03o}"),
            })
            .collect();
        if word.len() + encoded.len() > STAGE0_WORD {
            line.push_str(&format!(" '{word}'"));
            word.clear();
        }
        word.push_str(&encoded);
        rest = later;
    }
    line.push_str(&format!(" '{word}'"));
    line
}

/// [`ssh_default_wrapper_script`] as the command for a host. The places for
/// the key and for [`with_prompt_row`] are in it; its shell starts in the home
/// directory.
pub fn ssh_default_wrapper_command() -> String {
    stage0_encode(&ssh_default_wrapper_script())
}

/// Integration generation stamped on every tmux session we create (from
/// inside its first pane). Attaching to a session whose stamp is older, or
/// missing entirely, replaces it: the shell inside predates the OSC
/// passthrough emitter and can never produce block marks again.
pub const TMUX_INTEGRATION_VERSION: &str = "4";

/// How tmux is called on the server the app keeps for itself.
const TMUX: &str = "tmux -L tethra";

/// One setting of that server.
struct TmuxOption {
    /// The tmux command that makes it. tmux reads it in a configuration
    /// file and `sh` reads it on a command line, so it is written to mean
    /// the same to both: double quotes only, and nothing either expands.
    /// Two commands are joined the way `sh` needs it, with `\;`.
    set: &'static str,
    /// What to run on a tmux that refuses `set`.
    or_else: Option<&'static str>,
    conf: InConf,
    attach: OnAttach,
}

/// How the configuration file of a new server carries a setting.
enum InConf {
    /// As a line of the file. tmux goes on after a line it cannot run, but
    /// reports it in the first tab, on a page over the shell that takes
    /// every key until the user closes it. For an option that a tmux still
    /// in use does not know, `-q` keeps it quiet. A line tmux cannot read is
    /// worse: it then drops the whole file. One with `\;` in it is such a
    /// line, so only a single command goes here.
    Line,
    /// As a job the server runs in the background, errors dropped: for a
    /// value that a tmux still in use may refuse, which `-q` does not cover.
    /// The setting lands a moment after the server starts.
    Job,
}

/// How a server that is already running gets a setting before an attach.
enum OnAttach {
    /// In one tmux call with the others of the same number. A call stops at
    /// the first command tmux refuses, so a number holds only options that
    /// came with the same tmux: 0 for the ones every tmux in use knows, 1
    /// for the ones of tmux 2.6.
    Batch(u8),
    /// In a call of its own, errors dropped.
    Alone,
    /// Appended to a list option unless a value containing `marker` is in
    /// it: an append on every attach would grow the list without end.
    AppendOnce {
        list: &'static str,
        marker: &'static str,
    },
}

/// The settings of the hidden tmux server, whichever tab starts it.
///
/// Each one is applied twice: by the configuration file a new server starts
/// with, and by commands that run before every attach, because a server
/// lives as long as any session on it. One that an earlier build started,
/// or that a project tab started, gets the same settings that way without
/// any session on it being touched. A new setting therefore belongs here.
/// Project tabs carry the same settings in a copy of their own,
/// `apps/ui/src/projects/tmuxConf.ts`, and a test below compares the two.
///
/// Not here: `monitor-silence`, which the app arms per session on the ones
/// it watches.
const TMUX_SERVER_OPTIONS: &[TmuxOption] = &[
    // No status bar: the tab looks like a plain shell.
    TmuxOption {
        set: "set -g status off",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Without it tmux swallows the OSC 133 marks and OSC 52. tmux before 3.3
    // has no such option and always lets them through.
    TmuxOption {
        set: "set -gq allow-passthrough on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Alone,
    },
    // Copy from a program in the pane reaches the system clipboard.
    TmuxOption {
        set: "set -g set-clipboard on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // No pause after Escape (editors, agents).
    TmuxOption {
        set: "set -sg escape-time 0",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Editors and agents ask for focus reports.
    TmuxOption {
        set: "set -g focus-events on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    TmuxOption {
        set: "setw -g aggressive-resize on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Colours and keys inside the pane.
    TmuxOption {
        set: "set -g default-terminal \"tmux-256color\"",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Truecolor.
    TmuxOption {
        set: "set -ga terminal-overrides \",*256col*:Tc\"",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::AppendOnce {
            list: "terminal-overrides",
            marker: ":Tc",
        },
    },
    // tmux draws inline and never takes the alternate screen of the app's
    // terminal: the input box, the block chrome and the scrollback stay. And it
    // scrolls with line feeds: for the sequence that scrolls several lines at
    // once that terminal deletes the rows at the top instead of keeping them.
    TmuxOption {
        set: "set -ga terminal-overrides \",*:smcup@:rmcup@:indn@\"",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::AppendOnce {
            list: "terminal-overrides",
            marker: "indn@",
        },
    },
    // Scrollback inside tmux, for restoring a tab.
    TmuxOption {
        set: "set -g history-limit 100000",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Shift+Enter and CSI u keys for agents; tmux before 3.2 has no such
    // option.
    TmuxOption {
        set: "set -sq extended-keys on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Alone,
    },
    // A bell in any window reaches the app as a real bell: it is how a
    // program asks for attention. tmux before 2.6 has no such option.
    TmuxOption {
        set: "setw -gq monitor-bell on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(1),
    },
    TmuxOption {
        set: "set -g visual-bell off",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    TmuxOption {
        set: "set -g bell-action any",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // Silence is no request for attention: where the app watches for it,
    // tmux raises the window's flag and neither rings nor runs a hook. tmux
    // before 2.6 has no such option.
    TmuxOption {
        set: "set -gq silence-action none",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(1),
    },
    // The title a program gives its terminal reaches the app, which shows it
    // beside the session's name. Until a program has set one, tmux has the
    // name of the host there, which is no program's title.
    TmuxOption {
        set: "set -g set-titles on",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    TmuxOption {
        set: "set -g set-titles-string \"#{?#{==:#{pane_title},#{host}},,#{pane_title}}\"",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::Batch(0),
    },
    // No prefix key: every key, Ctrl-b included, goes to the program in the
    // tab, and nothing can open a window the app does not show. A tmux that
    // does not take `None` for a key keeps its prefix; there every binding
    // behind it goes but the one that passes Ctrl-b on when it is pressed
    // twice, which is how a program got that key until now.
    TmuxOption {
        set: r"set -g prefix None \; set -g prefix2 None",
        or_else: Some(r"unbind-key -a \; bind-key C-b send-prefix"),
        conf: InConf::Job,
        attach: OnAttach::Alone,
    },
];

impl TmuxOption {
    /// The `sh` line that makes the setting on a running server, and does
    /// nothing, quietly, when tmux refuses or no server runs.
    fn alone(&self) -> String {
        let or_else = self
            .or_else
            .map(|other| format!(" || {TMUX} {other} 2>/dev/null"))
            .unwrap_or_default();
        format!("{TMUX} {} 2>/dev/null{or_else} || true", self.set)
    }
}

/// The configuration file a new server starts with, line by line.
fn tmux_conf_lines() -> Vec<String> {
    TMUX_SERVER_OPTIONS
        .iter()
        .map(|option| match option.conf {
            InConf::Line => option.set.to_owned(),
            InConf::Job => format!("run-shell -b '{}'", option.alone()),
        })
        .collect()
}

/// The `sh` lines that give a running server every setting. They change
/// nothing on a server that has them, and nothing happens when none runs:
/// no command in them starts one.
fn tmux_attach_lines() -> Vec<String> {
    let mut batches: Vec<u8> = TMUX_SERVER_OPTIONS
        .iter()
        .filter_map(|option| match option.attach {
            OnAttach::Batch(number) => Some(number),
            _ => None,
        })
        .collect();
    batches.sort_unstable();
    batches.dedup();
    let mut lines: Vec<String> = batches
        .into_iter()
        .map(|number| {
            let commands: Vec<&str> = TMUX_SERVER_OPTIONS
                .iter()
                .filter(|option| matches!(option.attach, OnAttach::Batch(n) if n == number))
                .map(|option| option.set)
                .collect();
            format!("{TMUX} {} 2>/dev/null || true", commands.join(r" \; "))
        })
        .collect();
    for option in TMUX_SERVER_OPTIONS {
        match option.attach {
            OnAttach::Batch(_) => {}
            OnAttach::Alone => lines.push(option.alone()),
            OnAttach::AppendOnce { list, marker } => lines.push(format!(
                "{TMUX} show -g {list} 2>/dev/null | grep -q '{marker}' || {}",
                option.alone()
            )),
        }
    }
    lines
}

/// The `sh` script of a persistent tab: [`ssh_default_wrapper_script`] inside
/// a named tmux session (`tmux -L tethra new-session -A`), so the shell, and
/// everything running in it, survives app restarts and disconnects. A session
/// that is there is attached to, and nothing is written. Without tmux, or when
/// tmux refuses to start (it does so when somebody else made the directory for
/// its socket), the tab is that shell alone.
///
/// The server keeps the environment of the script that starts it for as long
/// as it lives, for every pane to read. So no secret may be exported in here:
/// the key is in the file that the first process of the session runs and
/// removes.
pub fn ssh_persistent_wrapper_script(mux_session: &str) -> String {
    format!(
        r#"{path_bootstrap}if command -v tmux >/dev/null 2>&1; then
  # The server may be running already, started by an earlier build or by a
  # project tab, and then the file below is never read: give it the same
  # settings before every attach. Each line changes nothing on a server that
  # has them and fails quietly when none runs; `new-session -f` below then
  # starts one with the file.
{attach}
  # Sessions from builds that predate the OSC passthrough emitter can never
  # show block chrome again — replace them once; stamped sessions are kept.
  if tmux -L tethra has-session -t '={name}' 2>/dev/null; then
    _iv=$(tmux -L tethra show-options -qv -t '={name}:' @tethra_iv 2>/dev/null)
    case "$_iv" in
      {iv}) ;;
      *) tmux -L tethra kill-session -t '={name}' 2>/dev/null || true ;;
    esac
  fi
  # -u: the app's terminal is UTF-8 whatever locale the host has. Without it
  # a host with none makes tmux print `_` for every non-ASCII character.
  if tmux -L tethra has-session -t '={name}' 2>/dev/null; then
    exec tmux -u -L tethra new-session -A -s '{name}'
  fi
fi
# A host with no room for a file still gets a shell.
_plain() {{
  rm -f -- "${{_tw:-}}" "${{_tc:-}}" 2>/dev/null
  exec "${{SHELL:-/bin/sh}}" -l
}}
_tc=
if command -v tmux >/dev/null 2>&1; then
  _tc=$(mktemp "${{TMPDIR:-/tmp}}/tethra-tmux.XXXXXX") || _plain
  cat > "$_tc" <<'TETHRA_TMUX_EOF'
{conf}
TETHRA_TMUX_EOF
fi
_tw=$(mktemp "${{TMPDIR:-/tmp}}/tethra-wrap.XXXXXX") || _plain
cat > "$_tw" <<'TETHRA_EOF_WRAP' || _plain
if [ "${{1:-}}" = wait ]; then
  # Waits for tmux, which runs this file again in a new session, or never, when
  # another tab has made the session just now. So this process outlives the
  # connection by the moment it takes to remove the files.
  _tw=$0 _tc=$2 _gone=
  trap '_gone=1' HUP TERM
  tmux -u -L tethra -f "$_tc" new-session -A -s '{name}' -- sh "$_tw" "$_tc" "$(command -v tmux)"
  _status=$?
  # The session's first process removes its file before anything else. Where
  # it is still there, tmux has said above why it starts none.
  if [ -n "$_gone" ] || [ "$_status" = 0 ] || [ ! -e "$_tw" ]; then
    rm -f -- "$_tw" "$_tc"
    exit "$_status"
  fi
  trap - HUP TERM
  rm -f -- "$_tc"
  echo 'Tethra: this tab runs without tmux, so it ends when the connection does.' >&2
  set --
fi
# The first process of the session, or the whole tab without tmux. What it is
# told: the file with the settings of a new server, and where tmux is.
rm -f -- "$0" ${{1+"$1"}} 2>/dev/null
if [ -n "${{2:-}}" ]; then
  tmux -L tethra set @tethra_iv {iv} 2>/dev/null || true
  _k='{key}'
  case "$_k" in
    ''|*[!0123456789abcdef]*) ;;
    *) [ "${{#_k}}" -ne 64 ] || tmux -L tethra set @tethra_k "$_k" 2>/dev/null || true ;;
  esac
  unset _k
  TETHRA_TMUX=$2
  export TETHRA_TMUX
fi
{inner}TETHRA_EOF_WRAP
if [ -n "$_tc" ]; then
  # Not waited for here: this process has the key among its arguments, which
  # everybody on the host can read for as long as it lives.
  exec sh "$_tw" wait "$_tc"
fi
exec sh "$_tw"
"#,
        path_bootstrap = PATH_BOOTSTRAP.trim_start(),
        inner = ssh_default_wrapper_script(),
        conf = tmux_conf_lines().join("\n"),
        attach = indented(&tmux_attach_lines()),
        name = mux_session,
        iv = TMUX_INTEGRATION_VERSION,
        key = MARK_KEY_PLACEHOLDER,
    )
}

/// [`ssh_persistent_wrapper_script`] as the command for a host. The places for
/// the key and for [`with_prompt_row`] are in it.
pub fn ssh_persistent_wrapper_command(mux_session: &str) -> String {
    stage0_encode(&ssh_persistent_wrapper_script(mux_session))
}

/// The persistent tab of a host whose shell integration is switched off: the
/// user's login shell with nothing loaded into it, in the same named tmux
/// session as [`ssh_persistent_wrapper_script`] uses and on a server with
/// the same settings. That server is shared by every tab on the host, and
/// without them tmux shows: a status bar, the alternate screen, Ctrl-b taken
/// from the program in the tab.
///
/// A session that exists is attached to, whatever runs in it. A new one starts
/// where this script is. Without tmux on the host the tab is that shell alone.
pub fn ssh_persistent_plain_script(mux_session: &str) -> String {
    // `-l` alone: a login shell on a terminal is interactive by itself, csh
    // takes no other option beside it, and `zsh -l -i` is how a shell with
    // its hooks is known on the host.
    format!(
        r#"{start_dir}if command -v tmux >/dev/null 2>&1; then
{attach}
  if tmux -L tethra has-session -t '={name}' 2>/dev/null; then
    exec tmux -u -L tethra new-session -A -s '{name}'
  fi
  # A host with no room for the file still gets its tab.
  if _tc=$(mktemp "${{TMPDIR:-/tmp}}/tethra-tmux.XXXXXX" 2>/dev/null); then
    cat > "$_tc" <<'TETHRA_TMUX_EOF'
{conf}
TETHRA_TMUX_EOF
    tmux -u -L tethra -f "$_tc" new-session -A -s '{name}' -- sh -c 'rm -f -- "$1"; exec "${{SHELL:-/bin/sh}}" -l' sh "$_tc"
    _status=$?
    if [ "$_status" = 0 ] || [ ! -e "$_tc" ]; then
      rm -f -- "$_tc"
      exit "$_status"
    fi
    rm -f -- "$_tc"
  else
    exec tmux -u -L tethra -f /dev/null new-session -A -s '{name}'
  fi
fi
exec "${{SHELL:-/bin/sh}}" -l
"#,
        start_dir = GO_TO_START_DIR,
        conf = tmux_conf_lines().join("\n"),
        attach = indented(&tmux_attach_lines()),
        name = mux_session,
    )
}

/// The tab of a host whose shell integration is switched off, when it is to
/// start in a directory: the user's login shell with nothing loaded into it.
pub fn ssh_plain_script() -> String {
    format!("{GO_TO_START_DIR}exec \"${{SHELL:-/bin/sh}}\" -l\n")
}

/// [`ssh_persistent_plain_script`] as the command for a host.
pub fn ssh_persistent_plain_command(mux_session: &str) -> String {
    stage0_encode(&ssh_persistent_plain_script(mux_session))
}

/// Lines as they stand inside an `if` of a command.
fn indented(lines: &[String]) -> String {
    let lines: Vec<String> = lines.iter().map(|line| format!("  {line}")).collect();
    lines.join("\n")
}

/// The command that starts bash with its hook, whatever the login shell is
/// (tests and other explicit callers).
pub fn ssh_bash_wrapper_command() -> String {
    with_shell("bash")
}

/// The same for zsh.
pub fn ssh_zsh_wrapper_command() -> String {
    with_shell("zsh")
}

/// The same for PowerShell (`pwsh` on the host's `PATH`).
pub fn ssh_pwsh_wrapper_command() -> String {
    with_shell("pwsh")
}

fn with_shell(name: &str) -> String {
    stage0_encode(&format!(
        "SHELL=$(command -v {name}) || exit 1\n{}",
        ssh_default_wrapper_script()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every text for a host, as `sh` gets it.
    fn scripts() -> [String; 3] {
        [
            ssh_default_wrapper_script(),
            ssh_persistent_wrapper_script("tethra-test1"),
            ssh_persistent_plain_script("tethra-test1"),
        ]
    }

    /// The words of a line in single quotes, behind its beginning.
    fn words(line: &str) -> Vec<&str> {
        let rest = line
            .strip_prefix(r#"exec sh -c 'IFS=; eval "$(printf "$*")"' tethra '"#)
            .expect("the beginning of the line");
        let rest = rest.strip_suffix('\'').expect("the last quote");
        rest.split("' '").collect()
    }

    /// What `printf` makes of a format that has no conversion in it.
    fn printed(format: &str) -> String {
        let mut bytes = Vec::new();
        let mut rest = format.as_bytes();
        while let [first, tail @ ..] = rest {
            rest = tail;
            if *first != b'\\' {
                bytes.push(*first);
                continue;
            }
            let digits = std::str::from_utf8(&tail[..3]).expect("three digits");
            bytes.push(u8::from_str_radix(digits, 8).expect("an octal escape"));
            rest = &tail[3..];
        }
        String::from_utf8(bytes).expect("UTF-8")
    }

    /// tmux takes the start of a name for the name: without the `=`, a check
    /// for `tethra-a` finds `tethra-abc`, and `kill-session` ends it.
    #[test]
    fn a_session_is_named_in_full_to_tmux() {
        for script in [
            ssh_persistent_wrapper_script("tethra-test1"),
            ssh_persistent_plain_script("tethra-test1"),
        ] {
            assert!(script.contains("has-session -t '=tethra-test1'"));
            assert!(!script.contains("-t 'tethra-test1"), "{script}");
        }
    }

    /// Every login shell reads the line alike: one line of printable ASCII in
    /// words that csh takes, without the characters that mean something to
    /// one of them inside single quotes. And it comes out as it went in.
    #[test]
    fn a_text_for_a_host_survives_every_login_shell() {
        let hostile = "a'b!c\\d%e\\nf\té 日本\r\n$(x) `y` \"z\" \u{1b}~\n".repeat(40);
        for script in scripts().into_iter().chain([hostile, String::new()]) {
            let line = stage0_encode(&script);
            // A connection carries a command of any length; a process takes
            // 128 KiB in one argument on Linux. The three hooks sit under that.
            assert!(line.len() < 112 * 1024, "{} bytes", line.len());
            assert!(line.bytes().all(|byte| matches!(byte, b' '..=b'~')));
            let words = words(&line);
            for word in &words {
                assert!(word.len() <= STAGE0_WORD, "{} bytes", word.len());
                assert!(!word.contains(['\'', '!', '%']), "{word}");
            }
            assert_eq!(printed(&words.concat()), script);
        }
    }

    /// Wherever it lands in a text, the placeholder is whole in the line, and
    /// in single quotes in the text: a word that ends inside it would leave
    /// the host without a key.
    #[test]
    fn the_placeholder_of_the_key_is_whole_wherever_it_is() {
        for before in 0..STAGE0_WORD + 40 {
            for placeholder in [MARK_KEY_PLACEHOLDER, PROMPT_ROW_PLACEHOLDER] {
                let script = format!("{}'{placeholder}'\n", "a".repeat(before));
                let line = stage0_encode(&script);
                assert_eq!(line.matches(placeholder).count(), 1, "{before}");
            }
        }
        for (script, count) in scripts().iter().zip([3, 4, 0]) {
            let quoted = format!("='{MARK_KEY_PLACEHOLDER}'");
            let line = stage0_encode(script);
            assert_eq!(script.matches(&quoted).count(), count);
            assert_eq!(script.matches(MARK_KEY_PLACEHOLDER).count(), count);
            assert_eq!(line.matches(MARK_KEY_PLACEHOLDER).count(), count);
        }
    }

    /// The name of a directory is data on its whole way, also where the script
    /// carries a here-document that its own text could end.
    #[test]
    fn no_directory_gets_into_a_script_as_anything_but_digits_and_letters() {
        let hostile = [
            "/a'b\"c $(touch x) `touch y` ; & | %s \\ é\n/-rf !!",
            "/x\nTETHRA_EOF_WRAP\ntouch z\nTETHRA_EOF_HOOK\nTETHRA_EOF_START\n",
            "/__TETHRA_MARK_KEY__/__TETHRA_PROMPT_ROW__/__TETHRA_START_DIR__",
        ];
        for script in [
            ssh_default_wrapper_script(),
            ssh_persistent_wrapper_script("tethra-test1"),
            ssh_persistent_plain_script("tethra-test1"),
            ssh_plain_script(),
        ] {
            assert_eq!(script.matches(START_DIR_PLACEHOLDER).count(), 1);
            let (before, after) = script.split_once(START_DIR_PLACEHOLDER).expect("a place");
            for dir in hostile {
                let filled = with_start_dir(&script, Some(dir));
                let place = filled
                    .strip_prefix(before)
                    .and_then(|rest| rest.strip_suffix(after))
                    .expect("nothing else has changed");
                assert!(
                    place
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"/.-\\".contains(&byte)),
                    "{place}"
                );
                assert_eq!(printed(place), dir);
            }
            // Nowhere to go: the place is empty.
            let home = script.replace(START_DIR_PLACEHOLDER, "");
            let long = format!("/{}", "a".repeat(START_DIR_MAX));
            for dir in [
                None,
                Some(""),
                Some("~"),
                Some("-"),
                Some("C:/a"),
                Some("/a\0b"),
            ] {
                assert_eq!(with_start_dir(&script, dir), home);
            }
            assert_eq!(with_start_dir(&script, Some(&long)), home);
            // The longest name of the most expensive kind still fits a command.
            let long = format!("/{}", "_".repeat(START_DIR_MAX - 1));
            let line = stage0_encode(&with_start_dir(&script, Some(&long)));
            assert!(line.len() < 128 * 1024, "{} bytes", line.len());
        }
    }

    /// Runs `program` with `args` and `input`, and returns what it says when
    /// it fails. A program that is not there has no objection.
    fn objection(program: &str, args: &[&str], input: &str) -> Option<String> {
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .ok()?;
        let mut stdin = child.stdin.take().expect("a pipe");
        // A shell that has found its error may stop reading.
        let _ = stdin.write_all(input.as_bytes());
        drop(stdin);
        let output = child.wait_with_output().expect("an end");
        (!output.status.success())
            .then(|| format!("{program}: {}", String::from_utf8_lossy(&output.stderr)))
    }

    /// Whether `shell` can say if a text is one it could run. A name on PATH
    /// that is not a shell, such as the Windows bash stub, exits and says
    /// nothing: it is not asked about the texts.
    fn can_read(shell: &str) -> bool {
        objection(shell, &["-n"], ":\n").is_none()
    }

    /// The texts are read by whatever `sh` is on the host, and what they
    /// carry by the shell it is for, with its comments and without.
    #[test]
    fn every_text_is_one_its_shell_can_read() {
        for script in scripts() {
            for shell in ["sh", "dash", "bash", "ksh"] {
                if can_read(shell) {
                    assert_eq!(objection(shell, &["-n"], &script), None, "{shell}");
                }
            }
        }
        for (shell, text) in [
            ("bash", BASH_INTEGRATION),
            ("bash", BASH_BOOTSTRAP_RCFILE),
            ("zsh", ZSH_INTEGRATION),
            ("zsh", ZSH_BOOTSTRAP_ZSHENV),
        ] {
            let short = without_comments(text);
            if can_read(shell) {
                assert_eq!(objection(shell, &["-n"], text), None, "{shell}");
                assert_eq!(objection(shell, &["-n"], &short), None, "{shell}");
            }
            assert!(short.len() < text.len());
            // Nothing in them ends the text they are written with.
            assert!(!text.contains("TETHRA_EOF"));
        }
    }

    /// A shell that the app has a hook for gets it, and so does the first
    /// process of a tmux session. A shell that does not take an option is
    /// not started with it.
    #[test]
    fn each_login_shell_is_started_the_way_it_can_be() {
        let script = ssh_default_wrapper_script();
        for line in [
            "    exec \"$_shell\" -l -i\n    ;;\n  bash)\n",
            "    exec \"$_shell\" --rcfile \"$_td/bashrc\" -i\n    ;;\n",
            "    exec \"$_shell\" -NoProfile -NoExit -Command \". '$_td/bootstrap.ps1'\"\n    ;;\n",
            "  csh|tcsh) _tethra_plain \"$_shell\" \"$_shell\" -l ;;\n",
            "  *) _tethra_plain \"$_shell\" \"$_shell\" ;;\n",
        ] {
            assert_eq!(script.matches(line).count(), 1, "{line}");
        }
        assert!(script.contains("printf '\\033]133;U;sh=%s\\007'"));
        assert!(ssh_persistent_wrapper_script("tethra-test1").contains(&script));
        assert!(ssh_bash_wrapper_command().contains("command -v bash"));
        assert!(ssh_zsh_wrapper_command().contains("command -v zsh"));
    }

    /// No hook starts a program for a prompt but tmux, and everything it
    /// sends goes through one function, which writes to the terminal and not
    /// to whatever the shell's output is at the moment.
    #[test]
    fn hooks_write_to_the_terminal_and_start_no_program() {
        for hook in [BASH_INTEGRATION, ZSH_INTEGRATION] {
            let hook = without_comments(hook);
            // But the part that puts another shell in the place of this one:
            // that is a command of the user's, and no prompt follows it here.
            let (before, part) = hook.split_once("\n__tethra_exec() {").expect("a part");
            let (_, after) = part
                .split_once("\n  done 2>/dev/null\n}\n")
                .expect("its end");
            let hook = format!("{before}\n{after}");
            let starts = |line: &str, program: &str| {
                let line = line.trim_start();
                line.starts_with(&format!("{program} "))
                    || ["$(", "command ", "| ", "&& "]
                        .iter()
                        .any(|before| line.contains(&format!("{before}{program} ")))
            };
            for program in ["git", "base64", "sed", "awk", "cat", "stat", "date", "rm"] {
                let line = hook.lines().find(|line| starts(line, program));
                assert_eq!(line, None, "{program}");
            }
            let printing = hook
                .lines()
                .filter(|line| !line.contains("printf -v"))
                .filter(|line| line.contains("printf ") || line.contains("print -rn"));
            for line in printing {
                assert!(line.contains(">/dev/tty"), "{line}");
            }
            assert!(hook.contains("133;A;v=2;sh="));
            assert!(hook.contains("Ptmux;"));
        }
        // One at the top of a file would switch `localoptions` on for the
        // whole session, and zsh would then undo every option that a
        // function of the user's sets.
        for text in [ZSH_INTEGRATION, ZSH_BOOTSTRAP_ZSHENV] {
            assert!(text.lines().all(|line| !line.starts_with("emulate")
                && !line.starts_with("builtin emulate")
                && !line.starts_with("setopt")));
        }
    }

    /// What a hook prints at a prompt may reset modes. It must never erase
    /// what a command printed: release 0.5.1 did, for every program on a
    /// list of names, by leaving the alternate screen and erasing from a
    /// carriage return.
    #[test]
    fn exit_cleanup_resets_modes_and_cannot_erase_output() {
        const RESETS: &str = r"\033(B\017\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[>4m\033[<u";
        for hook in [BASH_INTEGRATION, ZSH_INTEGRATION] {
            assert_eq!(hook.matches(RESETS).count(), 1);
            // No erase from the start of the line, no screen clear.
            assert!(!hook.contains(r"\r\033[J"));
            assert!(!hook.contains(r"\033[2J"));
            // No cleanup chosen by the name of the program that ran. (A plugin
            // that draws the list of completions itself is no such program.)
            let programs = hook.replace("fzf-tab", "");
            for name in ["claude", "nvim", "htop", "lazygit", "fzf"] {
                assert!(!programs.contains(name), "{name} is named in a hook");
            }
            // The alternate screen is left in one place, and synchronized
            // output is ended in one place: the two sides of the tmux test.
            assert_eq!(hook.matches("1049l").count(), 1);
            assert_eq!(hook.matches("2026l").count(), 1);
            let asks_tmux = hook
                .find("'#{pane_tty} #{alternate_on}'")
                .expect("asks tmux");
            let leaves = hook
                .find(r"__tethra_write $'\033[?1049l'")
                .expect("leaves it");
            let outside_tmux = hook.find(r"reset+=$'\033[?2026l'").expect("outside tmux");
            assert!(asks_tmux < leaves && leaves < outside_tmux);
        }
        // bash erases below the cursor after a signal death and never
        // otherwise; zsh never does.
        assert_eq!(BASH_INTEGRATION.matches(r"\033[J").count(), 1);
        assert!(BASH_INTEGRATION.contains(r#"[ "$1" -gt 128 ] && reset+=$'\033[J'"#));
        assert!(!ZSH_INTEGRATION.contains(r"\033[J"));
    }

    #[test]
    fn persistent_wrapper_is_invisible_and_versioned() {
        let script = ssh_persistent_wrapper_script("tethra-test1");
        // Invisible tmux: no status bar, no alt screen, passthrough on —
        // applied both via conf and idempotently on every attach.
        assert!(script.contains("set -g status off"));
        assert!(script.contains("allow-passthrough on"));
        assert!(script.contains("smcup@:rmcup@"));
        // Every created session stamps itself from inside its first pane, and
        // keeps the key for whoever attaches to it later.
        assert!(script.contains(&format!("set @tethra_iv {TMUX_INTEGRATION_VERSION} ")));
        assert!(script.contains("set @tethra_k \"$_k\" "));
        // Attaching to a pre-passthrough session replaces it.
        assert!(script.contains("kill-session -t '=tethra-test1'"));
        assert!(script.contains(&format!("{TMUX_INTEGRATION_VERSION}) ;;")));
        // Client attached from shell birth so first-prompt marks arrive, and
        // the conf boots the server when none is running (fresh host).
        assert!(script.contains("-f \"$_tc\" new-session -A -s 'tethra-test1'"));
        // No tmux on the host, or one that does not start.
        assert!(script.ends_with("\nexec sh \"$_tw\"\n"));
    }

    /// The server keeps the environment of what starts it for every pane to
    /// read: nothing that has the key in it is exported before that.
    #[test]
    fn the_key_is_in_no_environment_that_tmux_keeps() {
        let script = ssh_persistent_wrapper_script("tethra-test1");
        let (open, close) = ("<<'TETHRA_EOF_WRAP' || _plain\n", "TETHRA_EOF_WRAP\n");
        let start = script.find(open).expect("the file") + open.len();
        let end = start + script[start..].find(close).expect("its end");
        let outside = format!("{}{}", &script[..start], &script[end..]);
        assert!(!outside.contains(MARK_KEY_PLACEHOLDER));
        assert!(!outside.contains("TETHRA_MARK_KEY"));
        // Inside, it is exported in the last step, for the shell itself.
        for (at, _) in script.match_indices("export ") {
            let line = script[at..].lines().next().unwrap_or_default();
            if line.contains("TETHRA_MARK_KEY") {
                let next = script[at..].lines().nth(1).unwrap_or_default();
                assert!(next.trim_start().starts_with("exec \"$_shell\" "), "{next}");
            }
        }
    }

    /// A host without a locale, the key tmux keeps for itself, and the bell
    /// tmux rings for silence: all three reach the user, and all three are
    /// settled by what the wrapper tells tmux.
    #[test]
    fn persistent_wrapper_attaches_as_utf8_with_no_prefix_and_no_silence_bell() {
        let script = ssh_persistent_wrapper_script("tethra-test1");
        // The client is UTF-8 whatever the host's locale.
        let clients = script.matches("new-session -A").count();
        assert_eq!(
            (clients, script.matches("tmux -u -L tethra ").count()),
            (2, 2)
        );
        assert!(script.contains(
            "\n  tmux -u -L tethra -f \"$_tc\" new-session -A -s 'tethra-test1' -- sh \"$_tw\" \"$_tc\" \"$(command -v tmux)\"\n"
        ));
        // No prefix key and no bell for silence, on a new server (the file)
        // and on one that is running (before the attach).
        let prefix = r"tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true";
        assert!(script.contains(&format!("\nrun-shell -b '{prefix}'\n")));
        assert!(script.contains(&format!("\n  {prefix}\n")));
        assert!(script.contains("\nset -gq silence-action none\n"));
        assert!(script.contains(r" \; set -gq silence-action none 2>/dev/null || true"));
        assert!(!script.contains("silence-action any"));
        // Silence is watched per session by the app, never server-wide.
        assert!(!script.contains("monitor-silence"));
    }

    /// A setting that is only in the file reaches no server that is running,
    /// and one that is only set before an attach misses the first prompt of
    /// a new server.
    #[test]
    fn every_tmux_setting_is_in_the_conf_and_before_every_attach() {
        let conf = tmux_conf_lines().join("\n");
        let attach = tmux_attach_lines().join("\n");
        for option in TMUX_SERVER_OPTIONS {
            assert_eq!(conf.matches(option.set).count(), 1, "{}", option.set);
            assert_eq!(attach.matches(option.set).count(), 1, "{}", option.set);
        }
        // What the commands may hold, so that tmux and `sh` read the same
        // thing in them and the quotes put around them hold.
        for option in TMUX_SERVER_OPTIONS {
            let texts = [Some(option.set), option.or_else];
            for text in texts.into_iter().flatten() {
                assert!(
                    !text.contains(['\'', '$', '`', '!', '~', '|', '&', '<', '>', '\n']),
                    "{text}"
                );
                // Outside double quotes the shell would expand a pattern, and
                // tmux take the rest for a comment or a block.
                for bare in text.split('"').step_by(2) {
                    assert!(!bare.contains(['*', '?', '[', '#', '{', '}']), "{text}");
                }
                if matches!(option.conf, InConf::Line) {
                    assert!(!text.contains(['\\', ';']), "{text}");
                }
            }
            if let OnAttach::AppendOnce { list, marker } = option.attach {
                assert!(!marker.contains('\''), "{marker}");
                assert!(option.set.contains(list) && option.set.contains(marker));
            }
        }
        // Before an attach nothing may stop the tab from opening, write on
        // its screen, or start or end anything.
        for line in tmux_attach_lines() {
            assert!(line.starts_with("tmux -L tethra "), "{line}");
            assert!(line.ends_with(" 2>/dev/null || true"), "{line}");
            for word in ["new-session", "start-server", "kill-", "source-file"] {
                assert!(!line.contains(word), "{line}");
            }
        }
        // Both texts sit in either script as generated. The lines come before
        // anything that looks at a session or attaches to one, and the file
        // before the session that may read it.
        for cmd in [
            ssh_persistent_wrapper_script("tethra-test1"),
            ssh_persistent_plain_script("tethra-test1"),
        ] {
            let file = format!("<<'TETHRA_TMUX_EOF'\n{conf}\nTETHRA_TMUX_EOF\n");
            let before = format!("\n{}\n", indented(&tmux_attach_lines()));
            let written = cmd.find(&file).expect("the file");
            let settled = cmd.find(&before).expect("the lines before the attach");
            let touched = [cmd.find("has-session"), cmd.find("new-session -A")]
                .into_iter()
                .flatten()
                .min()
                .expect("the attach");
            let created = cmd.find(" -f \"$_tc\" new-session -A").expect("a session");
            assert!(
                settled < touched && touched < written && written < created,
                "{cmd}"
            );
        }
    }

    /// Where the shell integration is switched off, the app changes nothing
    /// but how tmux behaves: no hook, no stamp, and no session is replaced.
    #[test]
    fn plain_command_brings_the_tmux_settings_and_nothing_else() {
        let cmd = ssh_persistent_plain_script("tethra-test1");
        assert!(cmd.contains("tmux -u -L tethra -f \"$_tc\" new-session -A -s 'tethra-test1' -- "));
        for other in [
            "133;",
            "Ptmux",
            "base64",
            "@tethra_",
            "TETHRA_MARK_KEY",
            "kill-session",
            "PATH=",
        ] {
            assert!(!cmd.contains(other), "{other}");
        }
        // No tmux, or no room for the file: the tab opens all the same.
        assert!(cmd.contains("\nif command -v tmux >/dev/null 2>&1; then\n"));
        assert!(cmd.ends_with("\nexec \"${SHELL:-/bin/sh}\" -l\n"));
        assert!(cmd.contains("-f /dev/null new-session -A -s 'tethra-test1'\n"));
        assert!(!cmd.contains("exit 1"));
        // Nor is it a shell with hooks by its command line.
        assert!(!cmd.contains("-l -i"));
    }

    /// The two texts as tmux and the host's shell get them.
    #[test]
    fn tmux_settings_are_written_as_expected() {
        assert_eq!(
            tmux_conf_lines().join("\n"),
            r##"set -g status off
set -gq allow-passthrough on
set -g set-clipboard on
set -sg escape-time 0
set -g focus-events on
setw -g aggressive-resize on
set -g default-terminal "tmux-256color"
set -ga terminal-overrides ",*256col*:Tc"
set -ga terminal-overrides ",*:smcup@:rmcup@:indn@"
set -g history-limit 100000
set -sq extended-keys on
setw -gq monitor-bell on
set -g visual-bell off
set -g bell-action any
set -gq silence-action none
set -g set-titles on
set -g set-titles-string "#{?#{==:#{pane_title},#{host}},,#{pane_title}}"
run-shell -b 'tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true'"##
        );
        assert_eq!(
            tmux_attach_lines().join("\n"),
            r##"tmux -L tethra set -g status off \; set -g set-clipboard on \; set -sg escape-time 0 \; set -g focus-events on \; setw -g aggressive-resize on \; set -g default-terminal "tmux-256color" \; set -g history-limit 100000 \; set -g visual-bell off \; set -g bell-action any \; set -g set-titles on \; set -g set-titles-string "#{?#{==:#{pane_title},#{host}},,#{pane_title}}" 2>/dev/null || true
tmux -L tethra setw -gq monitor-bell on \; set -gq silence-action none 2>/dev/null || true
tmux -L tethra set -gq allow-passthrough on 2>/dev/null || true
tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q ':Tc' || tmux -L tethra set -ga terminal-overrides ",*256col*:Tc" 2>/dev/null || true
tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q 'indn@' || tmux -L tethra set -ga terminal-overrides ",*:smcup@:rmcup@:indn@" 2>/dev/null || true
tmux -L tethra set -sq extended-keys on 2>/dev/null || true
tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true"##
        );
    }

    /// The string literals of the array a TypeScript file exports as `name`.
    /// Only what the file is allowed to hold there is understood: literals
    /// in single or double quotes, commas and line comments. Anything else
    /// stops the test, so a line cannot hide from the comparison.
    fn ts_string_array(source: &str, name: &str) -> Vec<String> {
        let open = format!("export const {name} = [");
        let start = source
            .find(&open)
            .unwrap_or_else(|| panic!("no `{open}` in tmuxConf.ts"));
        let mut rest = source[start + open.len()..].chars().peekable();
        let mut items = Vec::new();
        loop {
            match rest.next() {
                Some(']') => return items,
                Some(',') => {}
                Some(space) if space.is_whitespace() => {}
                Some('/') if rest.peek() == Some(&'/') => {
                    for skipped in rest.by_ref() {
                        if skipped == '\n' {
                            break;
                        }
                    }
                }
                Some(quote @ ('"' | '\'')) => {
                    let mut item = String::new();
                    loop {
                        match rest.next() {
                            Some(end) if end == quote => break,
                            Some('\\') => match rest.next() {
                                Some(escaped @ ('\\' | '"' | '\'')) => item.push(escaped),
                                other => panic!("{name}: escape \\{other:?} is not understood"),
                            },
                            Some('\n') | None => panic!("{name}: a string does not end"),
                            Some(plain) => item.push(plain),
                        }
                    }
                    items.push(item);
                }
                other => panic!("{name}: {other:?} where a string literal should be"),
            }
        }
    }

    /// Host tabs and project tabs share one tmux server, and whichever opens
    /// first starts it. Project tabs build their texts in the UI, so the
    /// same settings are written a second time there; this is what keeps
    /// the two from drifting apart.
    #[test]
    fn project_tabs_carry_the_same_tmux_settings() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/ui/src/projects/tmuxConf.ts");
        let source = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        const FIX: &str =
            "apps/ui/src/projects/tmuxConf.ts must carry the lines of TMUX_SERVER_OPTIONS";

        // A project tab gives a running server its configuration file. The
        // lines that append to a list stand apart there, because they may
        // not run again on every attach.
        let (mut settle, mut append) = (Vec::new(), Vec::new());
        for (option, line) in TMUX_SERVER_OPTIONS.iter().zip(tmux_conf_lines()) {
            match option.attach {
                OnAttach::AppendOnce { .. } => append.push(line),
                OnAttach::Batch(_) | OnAttach::Alone => settle.push(line),
            }
        }
        let conf = ts_string_array(&source, "TETHRA_TMUX_CONF");
        let shared = conf.len().min(settle.len());
        assert_eq!(conf[..shared], settle[..], "{FIX}: the file of any server");
        // What follows is the project tabs' own, and may only be hooks: a
        // setting there would hold on some servers and not on others.
        for own in &conf[shared..] {
            assert!(
                own.starts_with("set-hook "),
                "{FIX}, and no setting but those: {own}"
            );
        }
        assert_eq!(
            ts_string_array(&source, "TETHRA_TMUX_CONF_NEW"),
            append,
            "{FIX}: the file of a new server"
        );

        // What a running server may lack in such a list.
        let guarded: Vec<String> = tmux_attach_lines()
            .into_iter()
            .filter(|line| line.contains("| grep -q "))
            .collect();
        assert_eq!(
            ts_string_array(&source, "TETHRA_TMUX_ATTACH"),
            guarded,
            "{FIX}: lines before an attach"
        );
    }

    /// Sessions created by release 0.5.1 carry stamp 4 and keep running
    /// across an update, with everything the user has running in them. A
    /// different stamp, or a different check, makes the wrapper kill them on
    /// the next attach.
    #[test]
    fn persistent_wrapper_keeps_the_sessions_of_release_0_5_1() {
        assert_eq!(TMUX_INTEGRATION_VERSION, "4");
        let cmd = ssh_persistent_wrapper_script("tethra-test1");
        assert!(cmd.contains(
            r#"
  if tmux -L tethra has-session -t '=tethra-test1' 2>/dev/null; then
    _iv=$(tmux -L tethra show-options -qv -t '=tethra-test1:' @tethra_iv 2>/dev/null)
    case "$_iv" in
      4) ;;
      *) tmux -L tethra kill-session -t '=tethra-test1' 2>/dev/null || true ;;
    esac
  fi
"#
        ));
    }
}
