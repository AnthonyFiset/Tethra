
# Tethra shell integration (bash) — OSC 133 + OSC 7
export COLORTERM="${COLORTERM:-truecolor}"
__tethra_has_cmd=0
__tethra_was_tui=0
# Inside tmux, wrap OSC in the passthrough envelope so marks reach the
# outer terminal (needs tmux allow-passthrough on — our conf sets it).
__tethra_osc() {
  if [ -n "${TMUX:-}" ]; then
    printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else
    printf '\033]%s\007' "$1"
  fi
}
# Batch multiple OSCs into one tmux passthrough envelope so tmux only emits
# a single tty_reset() instead of homing the cursor between 133;D and 133;A.
__tethra_osc_batch() {
  local _item
  if [ -n "${TMUX:-}" ]; then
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
__tethra_detect_tui() {
  __tethra_was_tui=0
  local _rest="$1" _w
  while [ -n "$_rest" ]; do
    _rest="${_rest#"${_rest%%[![:space:]]*}"}"
    _w="${_rest%%[[:space:]]*}"
    _rest="${_rest#"$_w"}"
    case "$_w" in
      ""|*=*|sudo|env|command|time|npx|bunx|pnpx|exec|-*) continue ;;
      *)
        case "${_w##*/}" in
          claude|claude-code|codex|opencode|aider|goose|amp|gemini|vim|nvim|vi|nano|less|more|man|htop|btop|top|lazygit|k9s|tig|ranger|yazi|mc|fzf)
            __tethra_was_tui=1 ;;
        esac
        return 0 ;;
    esac
  done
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
  __tethra_detect_tui "$BASH_COMMAND"
  __tethra_osc '133;C'
}
__tethra_precmd() {
  local __ec=$?
  local -a _oscs=()
  if [ "$__tethra_has_cmd" -eq 1 ]; then
    # Restore terminal sanity after command exit so coding-agent TUIs
    # (Claude Code, Codex, Ink/Ratatui apps) cannot leave stale TUI lines
    # overlapping PS1 or leave mouse/focus/keyboard/sync modes stuck.
    # For non-TUI commands, CSI J preserves partial output (e.g. `printf hi`)
    # and triggers zero full-screen tmux redraws. For known TUIs, \r before
    # CSI J clears mid-row cursor exits too and ?2026l unfreezes stuck sync.
    if [ "$__tethra_was_tui" -eq 1 ]; then
      printf '\033[?1049l\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u\0337\033[r\0338\r\033[J\033[?2026l'
    else
      printf '\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u\0337\033[r\0338\033[J'
    fi
    _oscs+=("133;D;${__ec}")
    __tethra_has_cmd=0
    __tethra_was_tui=0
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
