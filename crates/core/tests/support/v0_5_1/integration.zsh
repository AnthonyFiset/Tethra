
# Tethra shell integration (zsh) — OSC 133 + OSC 7
export COLORTERM="${COLORTERM:-truecolor}"
typeset -g __tethra_has_cmd=0
typeset -g __tethra_was_tui=0
__tethra_osc() {
  if [[ -n "${TMUX:-}" ]]; then
    printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else
    printf '\033]%s\007' "$1"
  fi
}
__tethra_osc_batch() {
  local _item
  if [[ -n "${TMUX:-}" ]]; then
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
  local _w _expect=1
  for _w in ${(z)1}; do
    case "$_w" in
      ';'|'&&'|'||'|'|'|'&') _expect=1; continue ;;
    esac
    (( _expect )) || continue
    case "$_w" in
      ""|*=*|sudo|env|command|time|npx|bunx|pnpx|exec|-*) continue ;;
      *)
        case "${_w:t}" in
          claude|claude-code|codex|opencode|aider|goose|amp|gemini|vim|nvim|vi|nano|less|more|man|htop|btop|top|lazygit|k9s|tig|ranger|yazi|mc|fzf)
            __tethra_was_tui=1; return 0 ;;
        esac
        _expect=0 ;;
    esac
  done
}
__tethra_preexec() {
  __tethra_has_cmd=1
  __tethra_detect_tui "$1"
  __tethra_osc '133;C'
}
__tethra_precmd() {
  local __ec=$?
  local -a _oscs
  _oscs=()
  if (( __tethra_has_cmd )); then
    if (( __tethra_was_tui )); then
      printf '\033[?1049l\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u\0337\033[r\0338\r\033[J\033[?2026l'
    else
      printf '\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[>4m\033[<u\0337\033[r\0338\033[J'
    fi
    _oscs+=("133;D;${__ec}")
    __tethra_has_cmd=0
    __tethra_was_tui=0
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
