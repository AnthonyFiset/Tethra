//! Shell integration scripts and SSH connect wrappers (OSC 133 + OSC 7).
//!
//! Scripts are pure data. Local temp-file wrapping lives in the desktop shell
//! (platform APIs are forbidden in `core`).

/// Bash script sourced before an interactive bash session.
/// Emits OSC 133 A/B/C/D and OSC 7 cwd. Harmless if the outer terminal
/// ignores the sequences.
pub const BASH_INTEGRATION: &str = r#"
# Tethra shell integration (bash) — OSC 133 + OSC 7
export COLORTERM="${COLORTERM:-truecolor}"
__tethra_has_cmd=0
# Whether this shell runs in the pane TMUX_PANE names. The variables do not
# say so: an app started from a tmux pane hands them to every shell it starts,
# each on a terminal of its own. tmux is asked for the pane's terminal, once;
# where it cannot be asked, the variables are believed.
__tethra_in_pane() {
  [ -n "${TMUX:-}" ] || return 1
  if [ "${__tethra_asked:-}" != "$TMUX ${TMUX_PANE:-}" ]; then
    __tethra_asked="$TMUX ${TMUX_PANE:-}"
    __tethra_pane=1
    __tethra_tty=$(command tty 2>/dev/null) || __tethra_tty=
    if [ -n "$__tethra_tty" ] && type -P tmux >/dev/null &&
      [ "$(command tmux display-message -p -t "${TMUX_PANE:-}" '#{pane_tty}' 2>/dev/null)" != "$__tethra_tty" ]; then
      __tethra_pane=0
    fi
  fi
  [ "$__tethra_pane" = 1 ]
}
# In a pane, wrap OSC in the passthrough envelope so marks reach the outer
# terminal (needs tmux allow-passthrough on — our conf sets it). Anywhere
# else nothing would take the envelope off.
__tethra_osc() {
  if __tethra_in_pane; then
    printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else
    printf '\033]%s\007' "$1"
  fi
}
# Batch multiple OSCs into one tmux passthrough envelope so tmux only emits
# a single tty_reset() instead of homing the cursor between 133;D and 133;A.
__tethra_osc_batch() {
  local _item
  if __tethra_in_pane; then
    printf '\033Ptmux;'
    for _item in "$@"; do
      printf '\033\033]%s\007' "$_item"
    done
    printf '\033\\'
  else
    for _item in "$@"; do
      printf '\033]%s\007' "$_item"
    done
  fi
}
__tethra_at_prompt=0
__tethra_ready=0
__tethra_preexec() {
  # bash fires DEBUG for EVERY simple command — including our own precmd,
  # other PROMPT_COMMAND parts, completion, and shell startup. Only the
  # FIRST command of a line the user actually ran may emit 133;C; anything
  # else produces phantom blocks and flickering covers.
  [ "$__tethra_ready" = 1 ] || return 0
  [ -n "${COMP_LINE:-}" ] && return 0
  [ "$__tethra_at_prompt" = 1 ] || return 0
  case "$BASH_COMMAND" in
    __tethra_precmd*) return 0 ;;
  esac
  case ";${__tethra_prompt_chain:-};" in
    *";${BASH_COMMAND};"*) return 0 ;;
  esac
  __tethra_at_prompt=0
  __tethra_has_cmd=1
  __tethra_osc '133;C'
}
__tethra_precmd() {
  local __ec=$?
  local -a _oscs=()
  if [ "$__tethra_has_cmd" -eq 1 ]; then
    # A program can exit with modes left on: mouse and focus reporting, a
    # keyboard protocol, a hidden cursor, a colour. Only modes are reset
    # here. Nothing moves the cursor and nothing is erased, because the
    # shell cannot know what is on the screen around its prompt.
    local _r=$'\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u'
    if __tethra_in_pane; then
      # Only tmux knows whether the pane is in the alternate screen: leave it
      # when tmux says so, and says that the pane is this shell's terminal. A
      # terminal told to leave an alternate screen it is not in puts the
      # cursor back on an old position. tmux then redraws, and drops the marks
      # sent below unless a second round trip lets it finish first.
      if [ "$(command tmux display-message -p -t "${TMUX_PANE:-}" '#{pane_tty} #{alternate_on}' 2>/dev/null)" = "$__tethra_tty 1" ]; then
        printf '\033[?1049l'
        command tmux display-message -p -t "${TMUX_PANE:-}" '' >/dev/null 2>&1
      fi
    else
      # Outside tmux the terminal leaves a stuck alternate screen itself when
      # the prompt arrives. Synchronized output off belongs here only: inside
      # tmux it makes tmux drop the marks that follow.
      _r+=$'\033[?2026l'
    fi
    # readline never clears below its prompt. After a command that died from
    # a signal, and only then, erase from the cursor down: a program killed
    # while drawing leaves rows there that later output would land in.
    [ "$__ec" -gt 128 ] && _r+=$'\033[J'
    # Scroll region reset, with the cursor saved around it.
    printf '%s\0337\033[r\0338' "$_r"
    _oscs+=("133;D;${__ec}")
    __tethra_has_cmd=0
  fi
  local _host="${HOSTNAME:-}"
  _oscs+=("133;A" "133;B" "7;file://${_host}${PWD}")
  local _branch
  _branch=$(command -v git >/dev/null 2>&1 && git branch --show-current 2>/dev/null)
  if [ -n "$_branch" ]; then
    _oscs+=("133;G;${_branch}")
  fi
  __tethra_osc_batch "${_oscs[@]}"
  __tethra_at_prompt=1
  __tethra_ready=1
}
# Idempotent hook install — callable again after user rc files run, in case
# one of them replaced PROMPT_COMMAND or the DEBUG trap.
__tethra_hook() {
  case ";${PROMPT_COMMAND:-};" in
    *";__tethra_precmd;"*) ;;
    *)
      __tethra_prompt_chain="${PROMPT_COMMAND:-}"
      PROMPT_COMMAND="__tethra_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
      ;;
  esac
  trap '__tethra_preexec' DEBUG
}
if [ -z "${TETHRA_SHELL_INTEGRATION:-}" ]; then
  export TETHRA_SHELL_INTEGRATION=1
  __tethra_hook
  # Warp-style Tab: cycle candidates inline (zsh menu-select feel) instead of
  # bash's default bell + reprint-the-list-on-every-press.
  if [ -n "${BASH_VERSION:-}" ]; then
    bind 'set show-all-if-ambiguous on' 2>/dev/null
    bind 'set menu-complete-display-prefix on' 2>/dev/null
    bind '"\t": menu-complete' 2>/dev/null
    bind '"\e[Z": menu-complete-backward' 2>/dev/null
    # Match the local zsh feel: colored candidate lists (dirs/types) and a
    # colored completion prefix. Readline has no moving highlight bar.
    bind 'set colored-stats on' 2>/dev/null
    bind 'set colored-completion-prefix on' 2>/dev/null
    bind 'set visible-stats on' 2>/dev/null
  fi
  # No initial __tethra_prompt_start: PROMPT_COMMAND runs before the first
  # prompt already — an extra call here double-emits A/B.
fi
"#;

/// Zsh script sourced before an interactive zsh session.
pub const ZSH_INTEGRATION: &str = r#"
# Tethra shell integration (zsh) — OSC 133 + OSC 7
export COLORTERM="${COLORTERM:-truecolor}"
typeset -g __tethra_has_cmd=0
# Whether this shell runs in the pane TMUX_PANE names. The variables do not
# say so: an app started from a tmux pane hands them to every shell it starts,
# each on a terminal of its own. tmux is asked for the pane's terminal, once;
# where it cannot be asked, the variables are believed.
__tethra_in_pane() {
  [[ -n ${TMUX-} ]] || return 1
  if [[ ${__tethra_asked-} != "$TMUX ${TMUX_PANE-}" ]]; then
    typeset -g __tethra_asked="$TMUX ${TMUX_PANE-}" __tethra_pane=1
    if [[ -n ${TTY-} ]] && whence -p tmux >/dev/null &&
      [[ $(command tmux display-message -p -t "${TMUX_PANE-}" '#{pane_tty}' 2>/dev/null) != "$TTY" ]]; then
      __tethra_pane=0
    fi
  fi
  [[ $__tethra_pane == 1 ]]
}
# In a pane, wrap OSC in the passthrough envelope; anywhere else nothing
# would take it off.
__tethra_osc() {
  if __tethra_in_pane; then
    printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else
    printf '\033]%s\007' "$1"
  fi
}
__tethra_osc_batch() {
  local _item
  if __tethra_in_pane; then
    printf '\033Ptmux;'
    for _item in "$@"; do
      printf '\033\033]%s\007' "$_item"
    done
    printf '\033\\'
  else
    for _item in "$@"; do
      printf '\033]%s\007' "$_item"
    done
  fi
}
__tethra_preexec() {
  __tethra_has_cmd=1
  __tethra_osc '133;C'
}
__tethra_precmd() {
  local __ec=$?
  local -a _oscs
  _oscs=()
  if (( __tethra_has_cmd )); then
    # A program can exit with modes left on: mouse and focus reporting, a
    # keyboard protocol, a hidden cursor, a colour. Only modes are reset
    # here. Nothing moves the cursor and nothing is erased, because the
    # shell cannot know what is on the screen around its prompt (zsh clears
    # below its prompt by itself).
    local _r=$'\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u'
    if __tethra_in_pane; then
      # Only tmux knows whether the pane is in the alternate screen: leave it
      # when tmux says so, and says that the pane is this shell's terminal. A
      # terminal told to leave an alternate screen it is not in puts the
      # cursor back on an old position. tmux then redraws, and drops the marks
      # sent below unless a second round trip lets it finish first.
      if [[ $(command tmux display-message -p -t "${TMUX_PANE-}" '#{pane_tty} #{alternate_on}' 2>/dev/null) == "${TTY-} 1" ]]; then
        printf '\033[?1049l'
        command tmux display-message -p -t "${TMUX_PANE-}" '' >/dev/null 2>&1
      fi
    else
      # Outside tmux the terminal leaves a stuck alternate screen itself when
      # the prompt arrives. Synchronized output off belongs here only: inside
      # tmux it makes tmux drop the marks that follow.
      _r+=$'\033[?2026l'
    fi
    # Scroll region reset, with the cursor saved around it. Restoring the
    # cursor drops a pending wrap: a prompt drawn right behind a line that
    # fills its row would then land on the line's last cell. zsh draws its
    # prompt from column 0 when prompt_cr is on, so only then is it safe.
    [[ -o prompt_cr ]] && _r+=$'\0337\033[r\0338'
    printf '%s' "$_r"
    _oscs+=("133;D;${__ec}")
    __tethra_has_cmd=0
  fi
  _oscs+=("133;A" "133;B" "7;file://${HOST:-}${PWD}")
  local _branch
  _branch=$(command -v git >/dev/null 2>&1 && git branch --show-current 2>/dev/null)
  if [[ -n "$_branch" ]]; then
    _oscs+=("133;G;${_branch}")
  fi
  __tethra_osc_batch "${_oscs[@]}"
}
if [[ -z "${TETHRA_SHELL_INTEGRATION:-}" ]]; then
  export TETHRA_SHELL_INTEGRATION=1
  autoload -Uz add-zsh-hook 2>/dev/null || true
  add-zsh-hook precmd __tethra_precmd 2>/dev/null || precmd_functions+=(__tethra_precmd)
  add-zsh-hook preexec __tethra_preexec 2>/dev/null || preexec_functions+=(__tethra_preexec)
  # No initial __tethra_prompt_start: precmd runs before the first prompt.
fi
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

/// Build a remote `exec` command that installs integration and starts the
/// user's login shell (`$SHELL`), not a hardcoded bash.
///
/// Detects zsh vs bash from `$SHELL` / passwd; unknown shells get COLORTERM
/// only and `exec` the real shell so we never force `bash-3.2` on macOS. `sh`
/// is one of those, whatever it is on the host: dash ends at once when it is
/// started with `--rcfile`, and bash under that name does not read the file.
///
/// Important: when we set a temporary `ZDOTDIR` for integration, we must still
/// source the user's real `~/.zprofile` / `~/.zshrc` (Homebrew's `brew shellenv`
/// almost always lives in `.zprofile` on macOS).
pub fn ssh_default_wrapper_command() -> String {
    let bash_b64 = base64_encode(BASH_INTEGRATION.as_bytes());
    let zsh_b64 = base64_encode(ZSH_INTEGRATION.as_bytes());
    format!(
        r#"export COLORTERM="${{COLORTERM:-truecolor}}"
{path_bootstrap}
_shell="${{SHELL:-}}"
if [ -z "$_shell" ] && command -v getent >/dev/null 2>&1; then
  _shell=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)
fi
if [ -z "$_shell" ] && [ -x /usr/bin/dscl ]; then
  _shell=$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{{print $2}}')
fi
_shell="${{_shell:-/bin/bash}}"
_base=$(basename "$_shell")
case "$_base" in
  zsh)
    _td=$(mktemp -d "${{TMPDIR:-/tmp}}/tethra-si.XXXXXX") || exit 1
    _user_zdot="${{ZDOTDIR:-$HOME}}"
    if command -v base64 >/dev/null 2>&1; then
      echo '{zsh_b64}' | base64 -d > "$_td/.tethra_si"
    else
      printf '%s' '{zsh_escaped}' > "$_td/.tethra_si"
    fi
    # Login files: Homebrew PATH usually lives in ~/.zprofile, not ~/.zshrc.
    {{
      printf '%s\n' '[ -f "'"$_user_zdot"'/.zprofile" ] && source "'"$_user_zdot"'/.zprofile"'
      printf '%s\n' '[ -f "'"$_user_zdot"'/.zlogin" ] && source "'"$_user_zdot"'/.zlogin"'
    }} > "$_td/.zprofile"
    {{
      printf '%s\n' 'source "'"$_td"'/.tethra_si"'
      printf '%s\n' '[ -f "'"$_user_zdot"'/.zshrc" ] && source "'"$_user_zdot"'/.zshrc"'
    }} > "$_td/.zshrc"
    export ZDOTDIR="$_td"
    exec "$_shell" -l -i
    ;;
  bash)
    _t=$(mktemp "${{TMPDIR:-/tmp}}/tethra-si.XXXXXX") || exit 1
    if command -v base64 >/dev/null 2>&1; then
      echo '{bash_b64}' | base64 -d > "$_t"
    else
      printf '%s' '{bash_escaped}' > "$_t"
    fi
    # Login-style profiles first (PATH), then interactive rc.
    if [ -f "$HOME/.bash_profile" ]; then
      printf '\n[ -f "$HOME/.bash_profile" ] && . "$HOME/.bash_profile"\n' >> "$_t"
    elif [ -f "$HOME/.profile" ]; then
      printf '\n[ -f "$HOME/.profile" ] && . "$HOME/.profile"\n' >> "$_t"
    fi
    if [ -f "$HOME/.bashrc" ]; then
      printf '\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n' >> "$_t"
    fi
    # A user rc file may have replaced PROMPT_COMMAND or the DEBUG trap —
    # re-install our hooks last (idempotent).
    printf '\ntype __tethra_hook >/dev/null 2>&1 && __tethra_hook\n' >> "$_t"
    exec "$_shell" --rcfile "$_t" -i
    ;;
  *)
    exec "$_shell" -l -i
    ;;
esac"#,
        path_bootstrap = PATH_BOOTSTRAP.trim(),
        zsh_b64 = zsh_b64,
        zsh_escaped = shell_single_quote_escape(ZSH_INTEGRATION),
        bash_b64 = bash_b64,
        bash_escaped = shell_single_quote_escape(BASH_INTEGRATION),
    )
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
    // terminal: the input box, the block chrome and the scrollback stay.
    TmuxOption {
        set: "set -ga terminal-overrides \",*:smcup@:rmcup@\"",
        or_else: None,
        conf: InConf::Line,
        attach: OnAttach::AppendOnce {
            list: "terminal-overrides",
            marker: "smcup@",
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

/// Persistent variant: run the default wrapper INSIDE a named tmux session
/// (`tmux -L tethra new-session -A`), so the shell — and everything running
/// in it — survives app restarts and disconnects. Falls back to the plain
/// wrapper when tmux is missing. Shell integration still applies because the
/// tmux session's initial command is the wrapper itself.
pub fn ssh_persistent_wrapper_command(mux_session: &str) -> String {
    let inner = ssh_default_wrapper_command();
    let inner_b64 = base64_encode(inner.as_bytes());
    let inner_escaped = shell_single_quote_escape(&inner);
    format!(
        r#"{path_bootstrap}
_tw=$(mktemp "${{TMPDIR:-/tmp}}/tethra-wrap.XXXXXX") || exit 1
if command -v base64 >/dev/null 2>&1; then
  echo '{inner_b64}' | base64 -d > "$_tw"
else
  printf '%s' '{inner_escaped}' > "$_tw"
fi
if command -v tmux >/dev/null 2>&1; then
  _tc=$(mktemp "${{TMPDIR:-/tmp}}/tethra-tmux.XXXXXX") || exit 1
  cat > "$_tc" <<'TETHRA_TMUX_EOF'
{conf}
TETHRA_TMUX_EOF
  # Session boot script: stamp the integration version from INSIDE the first
  # pane (deterministic on every tmux version — no hooks), then start the
  # integrated shell.
  _ts=$(mktemp "${{TMPDIR:-/tmp}}/tethra-boot.XXXXXX") || exit 1
  {{
    printf '%s\n' 'tmux -L tethra set @tethra_iv {iv} 2>/dev/null || true'
    printf 'exec sh "%s"\n' "$_tw"
  }} > "$_ts"
  # The server may be running already, started by an earlier build or by a
  # project tab, and then the file above is never read: give it the same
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
  exec tmux -u -L tethra -f "$_tc" new-session -A -s '{name}' -- sh "$_ts"
fi
exec sh "$_tw"
"#,
        path_bootstrap = PATH_BOOTSTRAP,
        inner_b64 = inner_b64,
        inner_escaped = inner_escaped,
        conf = tmux_conf_lines().join("\n"),
        attach = indented(&tmux_attach_lines()),
        name = mux_session,
        iv = TMUX_INTEGRATION_VERSION,
    )
}

/// The persistent tab of a host whose shell integration is switched off: the
/// user's login shell with nothing loaded into it, in the same named tmux
/// session as [`ssh_persistent_wrapper_command`] uses and on a server with
/// the same settings. That server is shared by every tab on the host, and
/// without them tmux shows: a status bar, the alternate screen, Ctrl-b taken
/// from the program in the tab.
///
/// A session that exists is attached to, whatever runs in it. Without tmux
/// on the host the tab is that shell alone.
pub fn ssh_persistent_plain_command(mux_session: &str) -> String {
    format!(
        r#"if command -v tmux >/dev/null 2>&1; then
  # A host with no room for the file still gets its tab.
  _tc=$(mktemp "${{TMPDIR:-/tmp}}/tethra-tmux.XXXXXX" 2>/dev/null) || _tc=/dev/null
  cat > "$_tc" <<'TETHRA_TMUX_EOF'
{conf}
TETHRA_TMUX_EOF
{attach}
  exec tmux -u -L tethra -f "$_tc" new-session -A -s '{name}'
fi
exec "${{SHELL:-/bin/sh}}" -l -i"#,
        conf = tmux_conf_lines().join("\n"),
        attach = indented(&tmux_attach_lines()),
        name = mux_session,
    )
}

/// Lines as they stand inside an `if` of a command.
fn indented(lines: &[String]) -> String {
    let lines: Vec<String> = lines.iter().map(|line| format!("  {line}")).collect();
    lines.join("\n")
}

/// Bash-only wrapper (tests / explicit callers).
pub fn ssh_bash_wrapper_command() -> String {
    let b64 = base64_encode(BASH_INTEGRATION.as_bytes());
    format!(
        "{path_bootstrap}; export COLORTERM=\"${{COLORTERM:-truecolor}}\"; \
         _t=$(mktemp \"${{TMPDIR:-/tmp}}/tethra-si.XXXXXX\") && \
         (command -v base64 >/dev/null && echo '{b64}' | base64 -d > \"$_t\" || printf '%s' '{escaped}' > \"$_t\") && \
         {{ [ -f \"$HOME/.bash_profile\" ] && printf '\\n. \"$HOME/.bash_profile\"\\n' >> \"$_t\"; \
            [ -f \"$HOME/.bashrc\" ] && printf '\\n. \"$HOME/.bashrc\"\\n' >> \"$_t\"; }} ; \
         exec bash --rcfile \"$_t\" -i",
        path_bootstrap = PATH_BOOTSTRAP.trim().replace('\n', " "),
        b64 = b64,
        escaped = shell_single_quote_escape(BASH_INTEGRATION),
    )
}

/// Zsh-only wrapper (tests / explicit callers).
pub fn ssh_zsh_wrapper_command() -> String {
    let b64 = base64_encode(ZSH_INTEGRATION.as_bytes());
    format!(
        r#"{path_bootstrap}
export COLORTERM="${{COLORTERM:-truecolor}}"
_td=$(mktemp -d "${{TMPDIR:-/tmp}}/tethra-si.XXXXXX") || exit 1
_user_zdot="${{ZDOTDIR:-$HOME}}"
(command -v base64 >/dev/null && echo '{b64}' | base64 -d > "$_td/.tethra_si" || true)
printf '%s\n' '[ -f "'"$_user_zdot"'/.zprofile" ] && source "'"$_user_zdot"'/.zprofile"' > "$_td/.zprofile"
printf '%s\n' 'source "'"$_td"'/.tethra_si"' '[ -f "'"$_user_zdot"'/.zshrc" ] && source "'"$_user_zdot"'/.zshrc"' > "$_td/.zshrc"
export ZDOTDIR="$_td"
exec zsh -l -i"#,
        path_bootstrap = PATH_BOOTSTRAP.trim(),
        b64 = b64,
    )
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn shell_single_quote_escape(s: &str) -> String {
    s.replace('\'', "'\\''")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bash_wrapper_contains_markers() {
        let cmd = ssh_bash_wrapper_command();
        assert!(cmd.contains("bash --rcfile"));
        assert!(cmd.contains("COLORTERM"));
    }

    #[test]
    fn default_wrapper_picks_shell_from_environment() {
        let cmd = ssh_default_wrapper_command();
        assert!(cmd.contains("basename \"$_shell\""));
        assert!(cmd.contains("zsh)"));
        assert!(cmd.contains("\n  bash)\n"));
        assert!(cmd.contains("COLORTERM"));
        assert!(cmd.contains("/opt/homebrew/bin"));
        assert!(cmd.contains("_user_zdot"));
        assert!(cmd.contains(".zprofile"));
        assert!(cmd.contains("-l -i"));
    }

    /// The generated zsh start-up files run before the user's and must leave
    /// the shell's options as they found them. `emulate -L` at the top of
    /// one switches `localoptions` on for the whole session, and zsh then
    /// undoes every option a function of the user's sets.
    #[test]
    fn default_wrapper_leaves_zsh_options_alone() {
        assert!(!ssh_default_wrapper_command().contains("emulate"));
        assert!(!ssh_zsh_wrapper_command().contains("emulate"));
        assert!(!ZSH_INTEGRATION.contains("emulate"));
    }

    #[test]
    fn integration_scripts_emit_osc133() {
        assert!(BASH_INTEGRATION.contains("133;A"));
        assert!(BASH_INTEGRATION.contains("133;D"));
        assert!(ZSH_INTEGRATION.contains("133;C"));
        // OSC 7 cwd now goes through the tmux-passthrough emitter.
        assert!(ZSH_INTEGRATION.contains("7;file://"));
        assert!(BASH_INTEGRATION.contains("133;G;"));
        assert!(ZSH_INTEGRATION.contains("133;G;"));
        // Marks must survive tmux (passthrough envelope + batched emitter).
        assert!(BASH_INTEGRATION.contains("Ptmux;"));
        assert!(ZSH_INTEGRATION.contains("Ptmux;"));
        assert!(BASH_INTEGRATION.contains("__tethra_osc_batch"));
        assert!(ZSH_INTEGRATION.contains("__tethra_osc_batch"));
    }

    /// What a hook prints at a prompt may reset modes. It must never erase
    /// what a command printed: release 0.5.1 did, for every program on a
    /// list of names, by leaving the alternate screen and erasing from a
    /// carriage return.
    #[test]
    fn exit_cleanup_resets_modes_and_cannot_erase_output() {
        const RESETS: &str = r"\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u";
        for hook in [BASH_INTEGRATION, ZSH_INTEGRATION] {
            assert_eq!(hook.matches(RESETS).count(), 1);
            // No erase from the start of the line, no screen clear.
            assert!(!hook.contains(r"\r\033[J"));
            assert!(!hook.contains(r"\033[2J"));
            // No cleanup chosen by the name of the program that ran.
            assert!(!hook.contains("__tethra_detect_tui"));
            assert!(!hook.contains("__tethra_was_tui"));
            for name in ["claude", "nvim", "htop", "lazygit", "fzf"] {
                assert!(!hook.contains(name), "{name} is named in a hook");
            }
            // The alternate screen is left in one place, and synchronized
            // output is ended in one place: the two sides of the tmux test.
            assert_eq!(hook.matches("1049l").count(), 1);
            assert_eq!(hook.matches("2026l").count(), 1);
            let asks_tmux = hook
                .find("'#{pane_tty} #{alternate_on}'")
                .expect("asks tmux");
            let leaves = hook.find(r"printf '\033[?1049l'").expect("leaves it");
            let outside_tmux = hook.find(r"_r+=$'\033[?2026l'").expect("outside tmux");
            assert!(asks_tmux < leaves && leaves < outside_tmux);
        }
        // The alternate screen is left only when tmux says that the pane is
        // in it and that the pane is the terminal the shell runs on.
        assert!(BASH_INTEGRATION.contains(
            r#"'#{pane_tty} #{alternate_on}' 2>/dev/null)" = "$__tethra_tty 1" ]; then
        printf '\033[?1049l'
"#
        ));
        assert!(ZSH_INTEGRATION.contains(
            r#"'#{pane_tty} #{alternate_on}' 2>/dev/null) == "${TTY-} 1" ]]; then
        printf '\033[?1049l'
"#
        ));
        // bash erases below the cursor after a signal death and never
        // otherwise; zsh never does.
        assert_eq!(BASH_INTEGRATION.matches(r"\033[J").count(), 1);
        assert!(BASH_INTEGRATION.contains(r#"[ "$__ec" -gt 128 ] && _r+=$'\033[J'"#));
        assert!(!ZSH_INTEGRATION.contains(r"\033[J"));
        // zsh resets the scroll region only where restoring the cursor
        // cannot drop a pending wrap.
        assert_eq!(ZSH_INTEGRATION.matches(r"\0337\033[r\0338").count(), 1);
        assert!(ZSH_INTEGRATION.contains(r"[[ -o prompt_cr ]] && _r+=$'\0337\033[r\0338'"));
    }

    #[test]
    fn persistent_wrapper_is_invisible_and_versioned() {
        let cmd = ssh_persistent_wrapper_command("tethra-test1");
        // Invisible tmux: no status bar, no alt screen, passthrough on —
        // applied both via conf and idempotently on every attach.
        assert!(cmd.contains("set -g status off"));
        assert!(cmd.contains("allow-passthrough on"));
        assert!(cmd.contains("smcup@:rmcup@"));
        // Every created session stamps itself from inside its first pane.
        assert!(cmd.contains(&format!("@tethra_iv {TMUX_INTEGRATION_VERSION}")));
        // Attaching to a pre-passthrough session replaces it.
        assert!(cmd.contains("kill-session -t '=tethra-test1'"));
        assert!(cmd.contains(&format!("{TMUX_INTEGRATION_VERSION}) ;;")));
        // Client attached from shell birth so first-prompt marks arrive, and
        // the conf boots the server when none is running (fresh host).
        assert!(cmd.contains("-f \"$_tc\" new-session -A -s 'tethra-test1'"));
        // No tmux on host → plain wrapper fallback.
        assert!(cmd.contains("exec sh \"$_tw\""));
    }

    /// A host without a locale, the key tmux keeps for itself, and the bell
    /// tmux rings for silence: all three reach the user, and all three are
    /// settled by what the wrapper tells tmux.
    #[test]
    fn persistent_wrapper_attaches_as_utf8_with_no_prefix_and_no_silence_bell() {
        let cmd = ssh_persistent_wrapper_command("tethra-test1");
        // The client is UTF-8 whatever the host's locale.
        assert!(cmd.contains(
            "\n  exec tmux -u -L tethra -f \"$_tc\" new-session -A -s 'tethra-test1' -- sh \"$_ts\"\n"
        ));
        // No prefix key and no bell for silence, on a new server (the file)
        // and on one that is running (before the attach).
        let prefix = r"tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true";
        assert!(cmd.contains(&format!("\nrun-shell -b '{prefix}'\n")));
        assert!(cmd.contains(&format!("\n  {prefix}\n")));
        assert!(cmd.contains("\nset -gq silence-action none\n"));
        assert!(cmd.contains(r" \; set -gq silence-action none 2>/dev/null || true"));
        assert!(!cmd.contains("silence-action any"));
        // Silence is watched per session by the app, never server-wide.
        assert!(!cmd.contains("monitor-silence"));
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
                    !text.contains(['\'', '$', '`', '!', '#', '~', '|', '&', '<', '>', '\n']),
                    "{text}"
                );
                // Outside double quotes the shell would expand a pattern.
                for bare in text.split('"').step_by(2) {
                    assert!(!bare.contains(['*', '?', '[']), "{text}");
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
        // Both texts sit in either command as generated, and come before
        // anything that looks at a session or attaches to one.
        for cmd in [
            ssh_persistent_wrapper_command("tethra-test1"),
            ssh_persistent_plain_command("tethra-test1"),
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
            assert!(written < settled && settled < touched, "{cmd}");
        }
    }

    /// Where the shell integration is switched off, the app changes nothing
    /// but how tmux behaves: no hook, no stamp, and no session is replaced.
    #[test]
    fn plain_command_brings_the_tmux_settings_and_nothing_else() {
        let cmd = ssh_persistent_plain_command("tethra-test1");
        assert!(cmd.contains(
            "\n  exec tmux -u -L tethra -f \"$_tc\" new-session -A -s 'tethra-test1'\nfi\n"
        ));
        for other in [
            "133;",
            "Ptmux",
            "base64",
            "@tethra_iv",
            "kill-session",
            "PATH=",
        ] {
            assert!(!cmd.contains(other), "{other}");
        }
        // No tmux, or no room for the file: the tab opens all the same.
        assert!(cmd.starts_with("if command -v tmux >/dev/null 2>&1; then\n"));
        assert!(cmd.ends_with("\nexec \"${SHELL:-/bin/sh}\" -l -i"));
        assert!(cmd.contains("2>/dev/null) || _tc=/dev/null\n"));
        assert!(!cmd.contains("exit 1"));
    }

    /// The two texts as tmux and the host's shell get them.
    #[test]
    fn tmux_settings_are_written_as_expected() {
        assert_eq!(
            tmux_conf_lines().join("\n"),
            r#"set -g status off
set -gq allow-passthrough on
set -g set-clipboard on
set -sg escape-time 0
set -g focus-events on
setw -g aggressive-resize on
set -g default-terminal "tmux-256color"
set -ga terminal-overrides ",*256col*:Tc"
set -ga terminal-overrides ",*:smcup@:rmcup@"
set -g history-limit 100000
set -sq extended-keys on
setw -gq monitor-bell on
set -g visual-bell off
set -g bell-action any
set -gq silence-action none
run-shell -b 'tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true'"#
        );
        assert_eq!(
            tmux_attach_lines().join("\n"),
            r#"tmux -L tethra set -g status off \; set -g set-clipboard on \; set -sg escape-time 0 \; set -g focus-events on \; setw -g aggressive-resize on \; set -g default-terminal "tmux-256color" \; set -g history-limit 100000 \; set -g visual-bell off \; set -g bell-action any 2>/dev/null || true
tmux -L tethra setw -gq monitor-bell on \; set -gq silence-action none 2>/dev/null || true
tmux -L tethra set -gq allow-passthrough on 2>/dev/null || true
tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q ':Tc' || tmux -L tethra set -ga terminal-overrides ",*256col*:Tc" 2>/dev/null || true
tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q 'smcup@' || tmux -L tethra set -ga terminal-overrides ",*:smcup@:rmcup@" 2>/dev/null || true
tmux -L tethra set -sq extended-keys on 2>/dev/null || true
tmux -L tethra set -g prefix None \; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \; bind-key C-b send-prefix 2>/dev/null || true"#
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
        let cmd = ssh_persistent_wrapper_command("tethra-test1");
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
