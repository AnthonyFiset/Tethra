# Tethra shell integration for zsh 5.0 and later.
#
# Tells the app where a prompt and a command start and end, what was typed,
# the directory and the git branch, with strings a terminal does not show:
#
#   precmd, first  133;D;<status>                       a command ended
#                  7;file://<host><path>                the directory
#                  133;G;<branch>[;d=1]                 d=1: a detached HEAD
#   precmd, last   an empty row, where the app asks for one
#                  133;A;v=2;sh=zsh;bp=<0 or 1>         bp: takes bracketed paste
#   in the prompt  133;B                                the command line starts
#   preexec        133;C;cmdline_url=<text>[;t=1]       t=1: cut
#
# A shell the app gave a key ends every mark with ;k=<key>, and G (with the
# directory behind the branch) and C enclose their text:
#
#   133;<G or C>;k=<key>;n=<length, 6 digits>;k=<key>;<text>;k=<key>
#
# Sourced by the app's start-up file when the user's files have run. No
# option is changed out here: that would change it for the user.
[[ -o interactive ]] || return 0
(( ${+__tethra_v} )) && return 0
typeset -g __tethra_v=2
export COLORTERM="${COLORTERM:-truecolor}"
export TETHRA_SHELL_INTEGRATION=2
# The key as a mark carries it. The start-up file has taken it out of the
# environment and has checked it; empty without one.
typeset -g __tethra_k=${__tethra_key:+;k=$__tethra_key}
builtin unset __tethra_key
# 1 while a command runs, 2 from its end until the prompt's mark is sent.
typeset -gi __tethra_state=0 __tethra_detached=0
# An empty row above a prompt: 0 never, 1 not yet, 2 from now on.
typeset -gi __tethra_rows=0
[[ ${__tethra_row-} == 1 ]] && __tethra_rows=1
typeset -g __tethra_B= __tethra_pwd= __tethra_gitdir= __tethra_gitat=

# Every function zsh calls starts with these three lines. The options and the
# traps are the user's again when it returns. all_export would put the key into
# the environment, xtrace would print it, and zsh runs traps in functions too.
#   builtin emulate -L zsh
#   builtin setopt no_all_export no_err_exit no_err_return no_xtrace
#   builtin trap - DEBUG ZERR

# To the terminal, not to standard output: `exec >file` must not collect
# marks, nor silence them. Opened for each write, so no program inherits it.
__tethra_write() {
  builtin print -rn -- "$1" >/dev/tty || builtin print -rn -- "$1"
} 2>/dev/null

# Whether this shell runs in the pane TMUX_PANE names. The variables do not
# say so: an app started from a tmux pane hands them to every shell it starts,
# each on a terminal of its own. tmux is asked for the pane's terminal, once;
# where it cannot be asked, the variables are believed.
__tethra_in_pane() {
  [[ -n ${TMUX-} ]] || return 1
  if [[ ${__tethra_asked-} != "$TMUX ${TMUX_PANE-}" ]]; then
    typeset -g __tethra_asked="$TMUX ${TMUX_PANE-}" __tethra_pane=1
    if [[ -n ${TTY-} ]] && whence -p "${TETHRA_TMUX:-tmux}" >/dev/null &&
      [[ $(command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE-}" '#{pane_tty}' 2>/dev/null) != "$TTY" ]]; then
      __tethra_pane=0
    fi
  fi
  [[ $__tethra_pane == 1 ]]
}

# The marks $@ as one string in REPLY. In a pane they share one passthrough
# envelope, which tmux takes off; anywhere else nothing would.
__tethra_marks() {
  local mark
  REPLY=
  if __tethra_in_pane; then
    for mark; do REPLY+=$'\e\e]'$mark$'\a'; done
    REPLY=$'\ePtmux;'$REPLY$'\e\\'
  else
    for mark; do REPLY+=$'\e]'$mark$'\a'; done
  fi
}

# $1 percent-encoded, byte by byte: what is left is printable ASCII without a
# separator, so its length is the number of its bytes.
__tethra_encode() {
  builtin setopt local_options extended_glob no_multibyte
  REPLY=${1//(#m)([^!-~]|[%\;\#\?])/%${(l:2::0:)$(( [##16] #MATCH ))}}
}

# Mark $1 (G or C) with the text $2, enclosed where there is a key.
__tethra_enclose() {
  if [[ -n $__tethra_k ]]; then
    REPLY="133;$1$__tethra_k;n=${(l:6::0:)#2}$__tethra_k;$2$__tethra_k"
  else
    REPLY="133;$1;$2"
  fi
}

# The first line of $1. Whoever made the directory chose what is there: only
# a regular file is opened, and no more than a name's length is read.
__tethra_first_line() {
  local head=
  REPLY=
  [[ -f $1 && ! -h $1 ]] || return 1
  builtin read -r -u 0 -k 1024 head <$1 2>/dev/null
  [[ $head == *$'\n'* || ${#head} -lt 1024 ]] || return 1
  REPLY=${head%%$'\n'*}
}

# Whether the directory $1 is the user's and nobody else can change it. A
# group that is the user's alone, which many systems give every user, is
# nobody else.
__tethra_private() {
  local -a ours
  ours=( "$1"(N-/U^IW) )
  (( ! $#ours && EUID == EGID )) && ours=( "$1"(N-/UG^W) )
  (( $#ours ))
}

# The git directory of the repository the shell is in, in __tethra_gitdir.
__tethra_repository() {
  local dir=$PWD git
  __tethra_pwd=$PWD __tethra_gitdir= __tethra_gitat=
  while [[ ! -e $dir/.git ]]; do
    [[ $dir == / || -z $dir ]] && return
    dir=${dir:h}
  done
  git=$dir/.git
  if [[ ! -d $git ]]; then
    # A worktree or a submodule: a file says where the directory is.
    [[ -O $git ]] && __tethra_first_line $git && [[ $REPLY == 'gitdir: '* ]] || return
    git=${REPLY#gitdir: }
    [[ $git == /* ]] || git=$dir/$git
  fi
  __tethra_private $git && __tethra_gitdir=$git __tethra_gitat=$dir
}
__tethra_head() {
  [[ -n $__tethra_gitdir && -O $__tethra_gitdir ]] && __tethra_first_line $__tethra_gitdir/HEAD
}

# The branch in REPLY, empty outside a repository; __tethra_detached is 1 when
# it is a commit instead. Read from .git/HEAD: git would cost 15 ms a prompt.
__tethra_branch() {
  __tethra_detached=0
  if [[ $PWD != "$__tethra_pwd" || ( $PWD != "$__tethra_gitat" && -e $PWD/.git ) ]]; then
    __tethra_repository
  fi
  REPLY=
  [[ -n $__tethra_gitdir ]] || return
  # Where there is none any more, the one around it may be it now.
  __tethra_head || { __tethra_repository; __tethra_head } || { REPLY=; return }
  case $REPLY in
    ('ref: refs/heads/.invalid') REPLY= ;;
    ('ref: refs/heads/'*) REPLY=${REPLY#ref: refs/heads/} ;;
    ('ref: '*) REPLY=${REPLY#ref: } ;;
    (*[^0123456789abcdef]*) REPLY= ;;
    (*)
      (( $#REPLY >= 40 )) && __tethra_detached=1
      REPLY=${REPLY[1,7*__tethra_detached]} ;;
  esac
}

# The first of the precmd functions: the end of a command is reported also
# when a prompt function of the user's is slow and gets interrupted.
__tethra_precmd() {
  local -i ec=$? cr=0
  [[ -o prompt_cr ]] && cr=1
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  local REPLY url text
  local -a marks
  __tethra_unwrap
  if (( __tethra_state == 1 )); then
    # A program can exit with modes left on: mouse and focus reporting, a
    # keyboard protocol, bracketed paste, a hidden cursor, a colour. Only
    # modes are reset here. Nothing moves the cursor and nothing is erased,
    # because the shell cannot know what is on the screen around its prompt
    # (zsh clears below its prompt by itself).
    local reset=$'\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[>4m\033[<u'
    if __tethra_in_pane; then
      # Only tmux knows whether the pane is in the alternate screen: leave it
      # when tmux says so, and says that the pane is this shell's terminal. A
      # terminal told to leave an alternate screen it is not in puts the
      # cursor back on an old position. tmux then redraws, and drops the marks
      # sent below unless a second round trip lets it finish first. The first
      # one also lets tmux write what the command printed before the marks.
      if [[ $(command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE-}" '#{pane_tty} #{alternate_on}' 2>/dev/null) == "${TTY-} 1" ]]; then
        __tethra_write $'\033[?1049l'
        command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE-}" '' >/dev/null 2>&1
      fi
    else
      # Outside tmux the terminal leaves a stuck alternate screen itself when
      # the prompt arrives. Synchronized output off belongs here only: inside
      # tmux it makes tmux drop the marks that follow.
      reset+=$'\033[?2026l'
    fi
    # Scroll region reset, with the cursor saved around it. Restoring the
    # cursor drops a pending wrap: a prompt drawn right behind a line that
    # fills its row would then land on the line's last cell. zsh draws its
    # prompt from column 0 when prompt_cr is on, so only then is it safe.
    (( cr )) && reset+=$'\0337\033[r\0338'
    __tethra_write "$reset"
    # Called late, from zle-line-init: the status is not known any more.
    marks+=("133;D${__tethra_late-;$ec}$__tethra_k")
  fi
  __tethra_state=2
  __tethra_encode "${HOST-}"; url=file://$REPLY
  __tethra_encode "$PWD"; url+=$REPLY
  marks+=("7;$url")
  __tethra_branch; __tethra_encode "$REPLY"; text=$REPLY
  (( __tethra_detached )) && text+=';d=1'
  [[ -n $__tethra_k ]] && text+=";cwd=$url"
  __tethra_enclose G "$text"; marks+=("$REPLY")
  __tethra_marks $marks
  __tethra_write "$REPLY"
  # Whatever assigned the lists or added to them: the first, the last, and
  # the one for commands are in their place at the next prompt.
  if [[ ${precmd_functions[1]-} != __tethra_precmd || ${precmd_functions[-1]-} != __tethra_prompt ]]; then
    precmd_functions=(__tethra_precmd ${precmd_functions:#(__tethra_precmd|__tethra_prompt)} __tethra_prompt)
  fi
  (( ${preexec_functions[(Ie)__tethra_preexec]:-0} )) || preexec_functions=(__tethra_preexec $preexec_functions)
  return $ec
}

# The last of the precmd functions: what the others print is above the prompt,
# and a theme has built PS1.
__tethra_prompt() {
  local -i ec=$? percent=0 subst=0 blanks=0
  [[ -o prompt_percent ]] && percent=1
  [[ -o prompt_subst ]] && subst=1
  [[ -o prompt_cr && -o prompt_sp ]] && blanks=1
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  local REPLY
  __tethra_marks "133;A;v=2;sh=zsh;bp=${+zle_bracketed_paste}$__tethra_k"
  # tmux passes a mark on at once, wherever it has left the cursor of its
  # terminal: often the first row, after the marks of __tethra_precmd. To
  # erase the cell that the prompt is about to take it goes to the cursor of
  # the pane.
  __tethra_in_pane && REPLY=$'\e[X'$REPLY
  # The row between two commands belongs to neither: it comes after the end of
  # the one and before the prompt of the other. Not while the line is being
  # edited, where the editor knows the rows below its prompt by number: it
  # runs these functions late, and so do widgets that change the directory.
  if (( __tethra_rows == 2 )) && ! builtin zle && ! __tethra_has_row $subst; then
    REPLY=$'\n'$REPLY
    # With these options zsh has just filled this row with blanks to find out
    # whether the output ended its line, and has gone back to the start of it.
    # A row of blanks would become two in a window made narrower.
    (( blanks )) && REPLY=$'\e[K'$REPLY
  fi
  (( __tethra_rows )) && __tethra_rows=2
  __tethra_write "$REPLY"
  __tethra_state=0
  __tethra_wrap $percent
  return $ec
}

# Whether there is an empty row above the prompt without us: the prompt begins
# with a line end, or something prints one before it. This reads the prompt and
# does not draw it, so it can be wrong. A row it does not see coming makes two
# of them, one that does not come makes none. $1: the prompt is substituted.
__tethra_has_row() {
  builtin setopt local_options extended_glob
  local text=$PS1 config MATCH MBEGIN MEND
  local -a match mbegin mend
  # What shows nothing: %{...%}, attributes and colours.
  while :; do
    case $text in
      (%\{*%\}*) text=${text#*%\}} ;;
      (%[FK]\{*\}*) text=${text#*\}} ;;
      (%[BbUuSsfk]*) text=${text[3,-1]} ;;
      (*) break ;;
    esac
  done
  [[ $text == $'\n'* ]] && return 0
  if (( $1 )); then
    [[ $text == (#b)\$(\{|)([[:IDENT:]]##)* && ${(P)match[2]} == $'\n'* ]] && return 0
    case $text in
      (*starship*)
        config=${STARSHIP_CONFIG:-${HOME-}/.config/starship.toml}
        if [[ $config != ${__tethra_starship-} ]]; then
          typeset -g __tethra_starship=$config __tethra_starship_row=1
          [[ -f $config && $'\n'$(<$config) == *$'\n'[[:blank:]]#add_newline[[:blank:]]#=[[:blank:]]#false* ]] &&
            __tethra_starship_row=0
        fi
        (( __tethra_starship_row )) && return 0 ;;
      (*spaceship*) [[ ${SPACESHIP_PROMPT_ADD_NEWLINE-true} == true ]] && return 0 ;;
    esac
  fi
  (( ${precmd_functions[(Ie)prompt_pure_precmd]} )) && return 0
  (( ${precmd_functions[(Ie)_p9k_precmd]} )) &&
    [[ ${POWERLEVEL9K_PROMPT_ADD_NEWLINE-} == (true|1|yes|on) ]] && return 0
  # `precmd() { echo }`, with a condition or without: read once for a list.
  local names="$precmd_functions ${functions[precmd]-}"
  if [[ $names != ${__tethra_printed-} ]]; then
    typeset -g __tethra_printed=$names __tethra_prints=0
    for text in precmd ${precmd_functions:#__tethra_*}; do
      [[ $'\n'${functions[$text]-}$'\n' == *[[:space:]](print|echo|printf)([[:blank:]]##(\'\'|\"\"|\'\\n\'|\"\\n\"))#[[:blank:]]#$'\n'* ]] &&
        __tethra_prints=1
    done
  fi
  (( __tethra_prints ))
}

# Puts the end-of-prompt mark at the end of PS1, where zsh writes it itself,
# at every redraw again. Not where prompt_percent is off, %{ would be shown;
# and not a key into a PS1 that every program gets (a widget starts programs
# while the prompt is there). zle-line-init sends the mark then.
__tethra_wrap() {
  __tethra_unwrap
  __tethra_marks "133;B$__tethra_k"
  __tethra_in_pane && REPLY=$'\e7\e[r\e8'$REPLY
  __tethra_B="%{$REPLY%}"
  (( $1 )) || return
  [[ -n $__tethra_k && ${(t)PS1}${(t)PROMPT}${(t)prompt} == *export* ]] && return
  PS1+=$__tethra_B
}
__tethra_unwrap() {
  [[ -n $__tethra_B && $PS1 == *"$__tethra_B"* ]] && PS1=${PS1//"$__tethra_B"/}
  return 0
}

__tethra_preexec() {
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  # $1 is the line as typed; it is empty when the history is off.
  local REPLY text=${1:-$3} cut=
  __tethra_unwrap
  (( $#text > 8192 )) && text=${text[1,8192]} cut=';t=1'
  __tethra_encode "$text"
  __tethra_enclose C "cmdline_url=$REPLY$cut"
  __tethra_marks "$REPLY"
  __tethra_write "$REPLY"
  __tethra_state=1
}

# zle-line-init: the prompt has been drawn, the cursor is at its end. Sends
# what the functions above could not. A list that was emptied (a start-up
# file sourced again) and Ctrl-C in a slow prompt function both leave a
# command that did not end, or a prompt without its marks.
__tethra_line_init() {
  [[ ${CONTEXT-start} == start ]] || return 0
  local -i percent=0 drawn=0
  [[ -o prompt_percent ]] && percent=1
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  [[ -n $__tethra_B && $PS1 == *"$__tethra_B" ]] && drawn=1
  if (( __tethra_state == 1 )); then
    local __tethra_late=
    __tethra_precmd
  fi
  (( __tethra_state == 2 )) && __tethra_prompt
  if (( ! drawn )); then
    __tethra_write ${${__tethra_B#'%{'}%'%}'}
    __tethra_wrap $percent
  fi
  return 0
}

typeset -ga precmd_functions preexec_functions
precmd_functions=(__tethra_precmd ${precmd_functions:#(__tethra_precmd|__tethra_prompt)} __tethra_prompt)
preexec_functions=(__tethra_preexec ${preexec_functions:#__tethra_preexec})
# zsh before 5.3 has no such function; the prompt's own mark has to do there.
[[ -o zle ]] && autoload -Uz add-zle-hook-widget 2>/dev/null &&
  add-zle-hook-widget line-init __tethra_line_init 2>/dev/null

# Option with an arrow to the side moves by a word, as in other terminals. zsh
# does not know what a terminal sends for it and types the end of that, ";3D".
# A key that the user's files have bound stays theirs.
[[ -o zle ]] && () {
  builtin emulate -L zsh
  local keymap
  local -a keymaps bound
  keymaps=(main emacs viins vicmd)
  # Asked in one subshell for all of them: each costs the first prompt time.
  bound=("${(@f)$(
    for keymap in $keymaps; do
      builtin bindkey -M $keymap '^[[1;3D'
      builtin bindkey -M $keymap '^[[1;3C'
    done
  )}")
  for keymap in $keymaps; do
    [[ $bound[1] == *undefined-key ]] && builtin bindkey -M $keymap '^[[1;3D' backward-word
    [[ $bound[2] == *undefined-key ]] && builtin bindkey -M $keymap '^[[1;3C' forward-word
    shift 2 bound
  done
} 2>/dev/null
:
