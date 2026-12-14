# Tethra shell integration for bash 3.2 and later.
#
# Tells the app where a prompt and a command start and end, what was typed,
# the directory and the git branch, with strings a terminal does not show:
#
#   PROMPT_COMMAND, first  133;D;<status>                a command ended
#                          7;file://<host><path>         the directory
#                          133;G;<branch>[;d=1]          d=1: a detached HEAD
#   PROMPT_COMMAND, last   an empty row, where the app asks for one
#   head of the prompt     133;A;v=2;sh=bash;bp=<0 or 1> bp: takes bracketed paste
#   behind A               7701;I;v=1;s=bash;c=0;esc=<n> with a key: see __tethra_keys
#   end of the prompt      133;B                         the command line starts
#   DEBUG trap             133;C;cmdline_url=<text>[;t=1][;p=1][;late=1]
#                          t=1: cut. p=1: only a part of the line. late=1:
#                          sent when the command has ended.
#
# A shell the app gave a key ends every mark with ;k=<key>, and G (with the
# directory behind the branch) and C enclose their text:
#
#   133;<G or C>;k=<key>;n=<length, 6 digits>;k=<key>;<text>;k=<key>
#
# bash has nothing that runs before a command but the DEBUG trap, which runs
# before every simple command: those of PROMPT_COMMAND, of a completion, of a
# loop. So the hook follows where bash is, in __tethra_state:
#
#   0 a command runs    1 PROMPT_COMMAND runs    2 it is done, our part last
#   3 the prompt has been drawn: the next command is the user's
#
# Where it cannot tell, it sends nothing: a command without a mark is better
# than a mark without a command.
case $- in *i*) ;; *) return 0 2>/dev/null ;; esac
[ -n "${__tethra_v:-}" ] && return 0
__tethra_v=2
export COLORTERM="${COLORTERM:-truecolor}"
export TETHRA_SHELL_INTEGRATION=2
# The key as a mark carries it. The start-up file has taken it out of the
# environment and has checked it; empty without one.
__tethra_k=${__tethra_key:+;k=$__tethra_key}
unset __tethra_key
__tethra_state=1 __tethra_seen=0 __tethra_detached=0 __tethra_number=0
__tethra_pwd= __tethra_gitdir= __tethra_gitat= __tethra_r= __tethra_opts=
__tethra_start= __tethra_tail= __tethra_A= __tethra_B=
__tethra_none=()
# An empty row above a prompt: 0 never, 1 not yet, 2 from now on.
__tethra_rows=0
case ${__tethra_row:-} in 1 | 2) __tethra_rows=$__tethra_row ;; esac

# The user's options, off while a function of the hook works. allexport would
# put the key into the environment, xtrace would print it, errexit would end
# the shell at the first test that says no, errtrace would run the user's ERR
# trap for it.
__tethra_enter() {
  __tethra_opts=$-
  set +aeuxE
}
__tethra_leave() {
  case $__tethra_opts in *a*) set -a ;; esac
  case $__tethra_opts in *u*) set -u ;; esac
  case $__tethra_opts in *E*) set -E ;; esac
  case $__tethra_opts in *e*) set -e ;; esac
  case $__tethra_opts in *x*) set -x ;; esac
}

# To the terminal, not to standard output: `exec >file` must not collect
# marks, nor silence them. Opened for each write, so no program inherits it.
__tethra_write() {
  builtin printf '%s' "$1" >/dev/tty || builtin printf '%s' "$1"
} 2>/dev/null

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
    if [ -n "$__tethra_tty" ] && type -P "${TETHRA_TMUX:-tmux}" >/dev/null &&
      [ "$(command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE:-}" '#{pane_tty}' 2>/dev/null)" != "$__tethra_tty" ]; then
      __tethra_pane=0
    fi
  fi
  [ "$__tethra_pane" = 1 ]
}

# The marks $@ as one string in __tethra_r. In a pane they share one
# passthrough envelope, which tmux takes off; anywhere else nothing would.
__tethra_marks() {
  local mark
  __tethra_r=
  if __tethra_in_pane; then
    for mark in "$@"; do __tethra_r+=$'\033\033]'$mark$'\a'; done
    __tethra_r=$'\033Ptmux;'$__tethra_r$'\033\\'
  else
    for mark in "$@"; do __tethra_r+=$'\033]'$mark$'\a'; done
  fi
}

# $1 percent-encoded, byte by byte: what is left is printable ASCII without a
# separator, so its length is the number of its bytes.
__tethra_encode() {
  local LC_ALL=C text=$1 out= piece part byte code at
  text=${text//%/%25}; text=${text// /%20}; text=${text//;/%3B}
  text=${text//\#/%23}; text=${text//\?/%3F}; text=${text//$'\n'/%0A}
  case $text in *[!\!-~]*)
    # Piece by piece: each step on a string costs bash the length of it.
    while [ -n "$text" ]; do
      piece=${text:0:128} text=${text:128}
      case $piece in *[!\!-~]*) ;; *) out+=$piece; continue ;; esac
      at=0 part=
      while [ "$at" -lt "${#piece}" ]; do
        byte=${piece:at:1}
        case $byte in
          [!\!-~])
            builtin printf -v code %d "'$byte"
            builtin printf -v code %%%02X "$((code & 255))"
            part+=$code ;;
          *) part+=$byte ;;
        esac
        at=$((at + 1))
      done
      out+=$part
    done
    text=$out ;;
  esac
  __tethra_r=$text
}

# Mark $1 (G or C) with the text $2, enclosed where there is a key.
__tethra_enclose() {
  local length
  if [ -n "$__tethra_k" ]; then
    builtin printf -v length %06d "${#2}"
    __tethra_r="133;$1$__tethra_k;n=$length$__tethra_k;$2$__tethra_k"
  else
    __tethra_r="133;$1;$2"
  fi
}

# The first line of $1. Whoever made the directory chose what is there: only
# a regular file is opened, and no more than a name's length is read.
__tethra_first_line() {
  local line=
  __tethra_r=
  [ -f "$1" ] && [ ! -h "$1" ] || return 1
  IFS= builtin read -r -n 1024 line <"$1"
  [ "${#line}" -lt 1024 ] || return 1
  __tethra_r=$line
} 2>/dev/null

# Whether the directory $1 is the user's and nobody else can change it. A
# group that is the user's alone, which many systems give every user, is
# nobody else.
__tethra_private() {
  [ -d "$1" ] && [ -O "$1" ] || return 1
  case $(command ls -ldn "$1/." 2>/dev/null) in
    d???????w*) return 1 ;;
    d????w*) [ -G "$1" ] && [ "${GROUPS[0]}" = "$EUID" ] ;;
    d*) return 0 ;;
    *) return 1 ;;
  esac
}

# The git directory of the repository the shell is in, in __tethra_gitdir.
__tethra_repository() {
  local dir=$PWD git
  __tethra_pwd=$PWD __tethra_gitdir= __tethra_gitat=
  while [ ! -e "$dir/.git" ]; do
    case $dir in / | '') return ;; esac
    dir=${dir%/*}
    [ -n "$dir" ] || dir=/
  done
  git=$dir/.git
  if [ ! -d "$git" ]; then
    # A worktree or a submodule: a file says where the directory is.
    [ -O "$git" ] && __tethra_first_line "$git" || return
    git=${__tethra_r#gitdir: }
    [ "gitdir: $git" = "$__tethra_r" ] || return
    case $git in /*) ;; *) git=$dir/$git ;; esac
  fi
  __tethra_private "$git" && __tethra_gitdir=$git __tethra_gitat=$dir
}
__tethra_head() {
  [ -n "$__tethra_gitdir" ] && [ -O "$__tethra_gitdir" ] && __tethra_first_line "$__tethra_gitdir/HEAD"
}

# The branch in __tethra_r, empty outside a repository; __tethra_detached is 1
# when it is a commit instead. Read from .git/HEAD: git would cost 15 ms a
# prompt.
__tethra_branch() {
  __tethra_detached=0
  if [ "$PWD" != "$__tethra_pwd" ] || { [ "$PWD" != "$__tethra_gitat" ] && [ -e "$PWD/.git" ]; }; then
    __tethra_repository
  fi
  __tethra_r=
  [ -n "$__tethra_gitdir" ] || return
  # Where there is none any more, the one around it may be it now.
  __tethra_head || { __tethra_repository; __tethra_head; } || { __tethra_r=; return; }
  case $__tethra_r in
    'ref: refs/heads/.invalid') __tethra_r= ;;
    'ref: refs/heads/'*) __tethra_r=${__tethra_r#ref: refs/heads/} ;;
    'ref: '*) __tethra_r=${__tethra_r#ref: } ;;
    *[!0123456789abcdef]*) __tethra_r= ;;
    *)
      [ "${#__tethra_r}" -ge 40 ] && __tethra_detached=1
      __tethra_r=${__tethra_r:0:7*__tethra_detached} ;;
  esac
}

# Number and text of the newest entry of the history. A time in front of the
# text cannot be told from it, so where the host has locked the variable that
# asks for one there is no entry.
__tethra_newest() {
  local entry
  entry=$({ [ -z "${HISTTIMEFORMAT:-}" ] || builtin unset HISTTIMEFORMAT || builtin exit; builtin history 1; } 2>/dev/null)
  entry=${entry#"${entry%%[! ]*}"}
  __tethra_entry=${entry%%[!0-9]*}
  entry=${entry#"$__tethra_entry"}
  __tethra_text=${entry:2}
}

# First in PROMPT_COMMAND. The status goes on to what follows; not where it
# would end the shell.
__tethra_precmd() {
  local status=$?
  __tethra_enter
  __tethra_ended "$status" ";$status"
  __tethra_leave
  case $__tethra_opts in *e*) return 0 ;; esac
  return "$status"
}

# Reports the end of a command with the status $1, written $2, and where the
# shell is now.
__tethra_ended() {
  local IFS=$' \t\n' was=$__tethra_state url text reset ran= late=
  local -a marks
  marks=()
  __tethra_state=1 __tethra_seen=0
  __tethra_unwatch
  # A shell that took the place of another one ends the command that did it.
  [ -n "${__tethra_takes:-}" ] && was=0 && set -- 0 ';0'
  unset __tethra_takes
  __tethra_strip
  if [ "$was" = 3 ]; then
    # No command was seen since the prompt. If the history has the entry the
    # prompt promised, there was one: bash runs no DEBUG trap for a line that
    # is a subshell, ( ... ).
    __tethra_newest
    if [ "$__tethra_number" != 0 ] && [ "$__tethra_entry" = "$__tethra_number" ]; then
      case ${__tethra_text#"${__tethra_text%%[! ]*}"} in
        '#'*) ;;
        *) __tethra_command "$__tethra_text" '' ';late=1'; late=$__tethra_r ran=1 ;;
      esac
    fi
  fi
  [ "$was" = 0 ] && ran=1
  if [ -n "$ran" ] || [ "$was" = 3 ]; then
    # A program can exit with modes left on: line pieces in the place of
    # letters, mouse and focus reporting, a
    # keyboard protocol, bracketed paste, a hidden cursor, a colour. Only
    # modes are reset here. Nothing moves the cursor and nothing is erased,
    # because the shell cannot know what is on the screen around its prompt.
    # Also when no command was seen: there are lines the hook learns nothing of.
    reset=$'\033(B\017\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[>4m\033[<u'
    if __tethra_in_pane; then
      # Only tmux knows whether the pane is in the alternate screen: leave it
      # when tmux says so, and says that the pane is this shell's terminal. A
      # terminal told to leave an alternate screen it is not in puts the
      # cursor back on an old position. tmux then redraws, and drops the marks
      # sent below unless a second round trip lets it finish first. The first
      # one also lets tmux write what the command printed before the marks.
      if [ -n "$ran" ] &&
        [ "$(command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE:-}" '#{pane_tty} #{alternate_on}' 2>/dev/null)" = "$__tethra_tty 1" ]; then
        __tethra_write $'\033[?1049l'
        command "${TETHRA_TMUX:-tmux}" display-message -p -t "${TMUX_PANE:-}" '' >/dev/null 2>&1
      fi
    else
      # Outside tmux the terminal leaves a stuck alternate screen itself when
      # the prompt arrives. Synchronized output off belongs here only: inside
      # tmux it makes tmux drop the marks that follow.
      reset+=$'\033[?2026l'
    fi
    # readline never clears below its prompt. After a command that died from
    # a signal, and only then, erase from the cursor down: a program killed
    # while drawing leaves rows there that later output would land in.
    [ -n "$ran" ] && [ "$1" -gt 128 ] && reset+=$'\033[J'
    __tethra_write "$reset"
    [ -n "$ran" ] && marks=(${late:+"$late"} "133;D$2$__tethra_k")
  fi
  __tethra_encode "${HOSTNAME:-}"; url=file://$__tethra_r
  __tethra_encode "$PWD"; url+=$__tethra_r
  __tethra_branch; __tethra_encode "$__tethra_r"; text=$__tethra_r
  [ "$__tethra_detached" = 1 ] && text+=';d=1'
  [ -n "$__tethra_k" ] && text+=";cwd=$url"
  __tethra_enclose G "$text"
  __tethra_marks ${marks[0]+"${marks[@]}"} "7;$url" "$__tethra_r"
  __tethra_write "$__tethra_r"
}

# Last in PROMPT_COMMAND. Its own status is nobody's: bash gives the prompt
# and the next command that of the last command again.
__tethra_prompt_end() {
  __tethra_enter
  __tethra_prompt
  __tethra_order
  __tethra_leave
  return 0
}

# Puts the marks of the prompt into PS1, after whatever has rebuilt it: A in
# front of its first character, because bash says what it has to say of jobs
# and of mail after PROMPT_COMMAND, and B behind the last one.
#
# PS1 names variables and does not hold the marks: a prompt that starts
# programs, or a key that does, would hand the key to them in an exported PS1.
# The subscript is arithmetic, done when bash draws the prompt: it notes the
# number the next command gets in the history and that the prompt is there.
# The scroll region is reset here, where the cursor has a place: restoring
# one that waits to wrap would put the prompt on the last cell of the row
# above. In a pane it also makes tmux write the prompt's text before the mark.
__tethra_prompt() {
  local IFS=$' \t\n' pasted=0 settings=
  __tethra_strip
  # The row between two commands belongs to neither: it comes after the end of
  # the one and before the prompt of the other. It is written here and not in
  # PS1, where readline would count it. A program that died may have left a
  # scroll region, and a line end on its last row would lose its first one.
  # Behind output that does not end its line this ends it, and no more.
  if [ "$__tethra_rows" = 2 ] && [ -z "${READLINE_LINE+x}" ] && ! __tethra_has_row; then
    __tethra_write $'\0337\033[r\0338\n'
  fi
  [ "$__tethra_rows" = 0 ] || __tethra_rows=2
  if [ "${BASH_VERSINFO[0]}" -ge 5 ] || [ "${BASH_VERSINFO[0]}${BASH_VERSINFO[1]}" = 44 ]; then
    settings=$(builtin bind -v 2>/dev/null)
    case $settings in *'enable-bracketed-paste on'*) pasted=1 ;; esac
  fi
  __tethra_keys
  __tethra_marks "133;A;v=2;sh=bash;bp=$pasted$__tethra_k" ${__tethra_r:+"$__tethra_r"}; __tethra_A=$__tethra_r
  # tmux passes a mark on at once, wherever it has left the cursor of its
  # terminal: often the first row, after the marks of __tethra_ended. To erase
  # the cell that the prompt is about to take it goes to the cursor of the
  # pane. Behind a row that is full to the last cell it erases none.
  __tethra_in_pane && __tethra_A=$'\033[X'$__tethra_A
  __tethra_marks "133;B$__tethra_k"; __tethra_B=$'\0337\033[r\0338'$__tethra_r
  __tethra_state=2
  if shopt -q promptvars; then
    __tethra_start='\[${__tethra_A-}\]'
    __tethra_tail='\[${__tethra_none[__tethra_number=\!,__tethra_state+=__tethra_state==2]-}${__tethra_B-}\]'
  else
    # No variables and no arithmetic in this prompt: it holds the marks
    # themselves, unless it is exported and they hold the key.
    __tethra_state=3 __tethra_number=0
    if [ -n "$__tethra_k" ]; then
      case $(declare -p PS1 2>/dev/null) in 'declare -'*x*' PS1='*) __tethra_A= __tethra_B= ;; esac
    fi
    __tethra_start="\\[${__tethra_A//\\/\\\\}\\]"
    __tethra_tail="\\[${__tethra_B//\\/\\\\}\\]"
  fi
  PS1=$__tethra_start${PS1-}$__tethra_tail
}

# What the Escape key does at the prompt, as a mark in __tethra_r, for an app
# that has given a key. It is also the first character of what other keys send.
# Only the vi mode has a use for it by itself: elsewhere readline waits for the
# rest of such a key for as long as that takes, and the app must not send it.
# esc=0 says that, and another number after how many milliseconds readline has
# waited long enough. $settings is what `bind -v` says, where it was asked.
__tethra_keys() {
  local wait=0
  __tethra_r=
  [ -n "$__tethra_k" ] || return 0
  case :${SHELLOPTS:-}: in *:vi:*)
    wait=${settings##*keyseq-timeout }
    wait=${wait%%[!0-9]*}
    [ "${#wait}" -le 5 ] && [ "${wait:-0}" -gt 0 ] || wait=500 ;;
  esac
  __tethra_r="7701;I;v=1;s=bash;c=0;esc=$wait$__tethra_k"
}

# Whether there is an empty row above the prompt without us: the prompt begins
# with a line end, or PROMPT_COMMAND prints one. This reads them and runs
# neither, so it can be wrong. A row it does not see coming makes two of them,
# one that does not come makes none.
__tethra_has_row() {
  local text=${PS1-} word rest
  while :; do
    case $text in '\['*'\]'*) text=${text#*'\]'} ;; *) break ;; esac
  done
  case $text in '\n'* | $'\n'*) return 0 ;; esac
  # Functions are read once for each text of the variable.
  if [ "${PROMPT_COMMAND[*]:-}" != "${__tethra_printed-}" ]; then
    __tethra_printed="${PROMPT_COMMAND[*]:-}" __tethra_prints=
    __tethra_theirs "$__tethra_printed"
    text=$__tethra_r rest=$__tethra_r$'\n'
    while [ -n "$rest" ]; do
      word=${rest%%[!A-Za-z0-9_]*} rest=${rest#*[!A-Za-z0-9_]}
      [ -n "$word" ] && builtin declare -F "$word" >/dev/null && text+=$'\n'$(builtin declare -f "$word")
    done
    # As a regular expression: to take anything out of a text of some
    # thousand characters costs bash 3.2 seconds.
    word=$'[\n;&{][ \t]*(echo([ \t]+(""|\'\'))*|printf[ \t]+("\\\\n"|\'\\\\n\'))[ \t]*[\n;}]'
    [[ $'\n'$text$'\n' =~ $word ]] && __tethra_prints=1
  fi
  [ -n "$__tethra_prints" ]
}

# The user's own PS1 again: for the user's commands and the programs they start.
__tethra_strip() {
  [ -n "$__tethra_tail" ] || return 0
  case ${PS1-} in *"$__tethra_start"*) PS1=${PS1//"$__tethra_start"/} ;; esac
  case ${PS1-} in *"$__tethra_tail"*) PS1=${PS1//"$__tethra_tail"/} ;; esac
}

# The mark that a command starts, in __tethra_r: the line, the flag of a part
# of it, and the flag of a late report.
__tethra_command() {
  local text=$1 cut=
  [ "${#text}" -gt 8192 ] && text=${text:0:8192} cut=';t=1'
  __tethra_encode "$text"
  __tethra_enclose C "cmdline_url=$__tethra_r$cut$2$3"
}

# Before every simple command. With a trap of the user's behind this one the
# status goes on to it; the last one's status may tell bash to skip the
# command (extdebug), so where there is none, this one's is never the last.
# `&& :` in front of theirs is for their ERR trap, as in PROMPT_COMMAND.
__tethra_debug() {
  local status=$?
  # Not in a subshell and not for what a function runs (functrace).
  [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "${#FUNCNAME[@]}" -le 1 ] || return "$status"
  __tethra_seen=1
  case $BASH_COMMAND in
    exec[[:blank:]]*) __tethra_watch ;;
    *) [ -z "${__tethra_watches:-}" ] || __tethra_unwatch ;;
  esac
  case ${PROMPT_COMMAND[*]:-} in
    *"$__tethra_first"*) [ "$__tethra_state" -ge 2 ] || return "$status" ;;
  esac
  __tethra_enter
  __tethra_before "$status"
  __tethra_leave
  case $__tethra_opts in *e*) return 0 ;; esac
  return "$status"
}

# Says that a command starts, if $BASH_COMMAND is one of the user's.
__tethra_before() {
  local IFS=$' \t\n' parts=$'\n'"${PROMPT_COMMAND[*]:-}"$'\n' part=
  case $parts in
    *"$__tethra_first"*) ;;
    *)
      # Our parts are gone from PROMPT_COMMAND: a start-up file was sourced
      # again, a tool or the user has set it. They are back for the next
      # prompt. If a command has not ended and this is what now runs before a
      # prompt, that has begun without us: its marks are still in time.
      __tethra_order
      if [ "$__tethra_state" = 0 ] && [ "$parts" != $'\n\n' ]; then
        case $parts in *"$BASH_COMMAND"*)
          __tethra_ended "$1" ''
          __tethra_prompt
          return ;;
        esac
      fi ;;
  esac
  case $__tethra_state in
    3) ;;
    # Something has put a PS1 of its own in the place of ours.
    2) case ${PS1-} in *"$__tethra_tail"*) return ;; esac
       case $parts in *"$BASH_COMMAND"*) return ;; esac ;;
    *) return ;;
  esac
  # The next prompt after an empty line, a completion, a key bound to a command.
  [ "$BASH_COMMAND && :" = "$__tethra_first" ] && return
  [ -n "${COMP_LINE:-}" ] || [ -n "${READLINE_LINE+x}" ] && return
  __tethra_newest
  if [ "$__tethra_number" != 0 ] && [ "$__tethra_entry" = "$__tethra_number" ]; then
    # The line the user has entered, as the history has it. bash 3 leaves the
    # text of a here-document out.
    case ${BASH_VERSINFO[0]}$__tethra_text in 3*'<<'*) part=';p=1' ;; esac
  elif [ "${BASH_VERSINFO[0]}" = 3 ] && [ "$__tethra_number" != 0 ] && [ -n "$__tethra_entry" ] &&
    [ -z "${HISTCONTROL:-}${HISTIGNORE:-}" ]; then
    # Every line would be in the history. This is a key bound to a command,
    # which bash 3 does not say.
    return
  elif [ "$__tethra_text" != "$BASH_COMMAND" ]; then
    # Not in the history: all there is is the first command of the line.
    __tethra_text=$BASH_COMMAND part=';p=1'
  fi
  __tethra_strip
  __tethra_state=0
  __tethra_command "$__tethra_text" "$part" ''
  __tethra_marks "$__tethra_r"
  __tethra_write "$__tethra_r"
  part=${BASH_COMMAND%%[[:space:];|&]*}
  builtin declare -F "$part" >/dev/null 2>&1 && __tethra_watch "$(builtin declare -f "$part")"
}

# A shell that takes the place of this one: `exec bash`, a reload of the
# configuration. It starts the way this one did, so that the tab keeps what
# the hook gives it, through a function named exec. That function is there
# only for a command in which exec is seen to start a shell, or that calls a
# function in which it does: the file that `exec 3<file` opens would be closed
# again when a function returns.
__tethra_watches=
__tethra_watch() {
  local text=${1:-$BASH_COMMAND} before='(^|[[:space:];&|({])exec[[:space:]]+'
  local starts="$before"'[^<>;&|]*(zsh|bash|\$)' opens="$before"'([0-9]*|\{[^}[:space:]]+\}|&)[<>]'
  if [[ $text =~ $starts ]] && ! [[ $text =~ $opens ]]; then
    [ -n "$__tethra_watches" ] && return
    # Somebody else's. And a shell that keeps to POSIX has none.
    builtin declare -F exec >/dev/null || shopt -qo posix && return
    exec() { __tethra_exec "$@"; }
    export -nf exec
    __tethra_watches=1
  else
    __tethra_unwatch
  fi
}
__tethra_unwatch() {
  [ -n "${__tethra_watches:-}" ] || return 0
  __tethra_watches=
  case $(builtin declare -f exec) in *__tethra_exec*) unset -f exec ;; esac
}

# What exec is meanwhile. What the new shell is told is in its environment
# alone: these variables end with this function, whatever becomes of it.
__tethra_exec() {
  local __tethra_opts IFS=$' \t\n' dir= login= status
  local -a start
  __tethra_enter
  if __tethra_successor "$@"; then
    local -x TETHRA_TAKES_OVER=1
    [ -n "$__tethra_k" ] && local -x TETHRA_MARK_KEY=${__tethra_k#';k='}$__tethra_rest
    [ "$__tethra_rows" != 0 ] && local -x TETHRA_PROMPT_ROW=2
    [ -n "${__tethra_texts[0]-}" ] && local -x TETHRA_HOOK_RM=1
    if [ "$__tethra_r" = zsh ]; then
      case $(declare -p ZDOTDIR 2>/dev/null) in 'declare -'*x*' ZDOTDIR='*)
        local -x TETHRA_USER_ZDOTDIR=$ZDOTDIR ;;
      esac
      local -x ZDOTDIR=$dir TETHRA_ZSH_HOOK=$dir/tethra.zsh
    else
      [ -n "$login" ] && local -x TETHRA_BASH_LOGIN=1
      local -x TETHRA_BASH_HOOK=$dir/tethra.bash
    fi
    builtin exec "${start[@]}"
    status=$?
    # It was for that shell, and rm is another program.
    unset TETHRA_MARK_KEY
    [ -n "${__tethra_texts[0]-}" ] && command rm -rf -- "$dir"
    __tethra_leave
    return "$status"
  fi
  __tethra_leave
  builtin exec "$@"
}

# Whether `exec $@` puts a zsh or a bash here that a user types into, by its
# name and with no more than the options that say so. Then __tethra_r is
# which, start is how to start it, and its files are in dir.
__tethra_successor() {
  local shell arg
  [ "${BASH_SUBSHELL:-0}" = 0 ] && [ -t 0 ] && [ -t 1 ] && [ -t 2 ] || return
  start=()
  while [ "${1-}" = -l ]; do start=(-l) login=1; shift; done
  [ $# -gt 0 ] || return
  shell=$1; shift
  __tethra_r=${shell##*/}
  case $__tethra_r in zsh | bash) ;; *) return 1 ;; esac
  case $shell in */*) ;; *) shell=$(type -P "$shell") ;; esac
  [ -f "$shell" ] && [ -x "$shell" ] || return
  for arg in "$@"; do
    case $arg in
      -l | --login | -li | -il) login=1 ;;
      -i) ;;
      *) return 1 ;;
    esac
  done
  # Where the system's own file moves ZDOTDIR or reads no others, zsh would
  # not read ours, and would keep the variables that it takes away.
  [ "$__tethra_r" = zsh ] &&
    command grep -Eq '^[^#]*(ZDOTDIR|[Rr][Cc][Ss])' /etc/zshenv /etc/zsh/zshenv 2>/dev/null && return 1
  __tethra_files || return
  case $__tethra_r in
    zsh) start=(${start[0]+"${start[@]}"} "$shell" "$@") ;;
    bash) start=("$shell" --rcfile "$dir/bashrc" -i) ;;
  esac
}

# The directory with the start-up files in dir. On a host they are written
# again, for the new shell alone, which removes them.
__tethra_files() {
  local name at=0
  if [ -z "${__tethra_texts[0]-}" ]; then
    dir=${__tethra_dir:-}
    [ -n "$dir" ] && [ -d "$dir" ] && [ -O "$dir" ] || return
    for name in .zshenv tethra.zsh bashrc tethra.bash; do
      [ -f "$dir/$name" ] && [ -O "$dir/$name" ] || return
    done
    return 0
  fi
  dir=$(command mktemp -d "${TMPDIR:-/tmp}/tethra-si.XXXXXX" 2>/dev/null) || return
  for name in .zshenv tethra.zsh bashrc tethra.bash; do
    if ! builtin printf '%s\n' "${__tethra_texts[at]}" >|"$dir/$name"; then
      command rm -rf -- "$dir"
      return 1
    fi
    at=$((at + 1))
  done 2>/dev/null
}

# Puts the hook into the DEBUG trap, in front of one that is there. These are
# commands and no function: a function does not see the trap it is called
# with, and bash 3.2 puts that one back when the function returns. They run
# from PROMPT_COMMAND. The backslashes keep the user's aliases out.
__tethra_arm='__tethra_trap=$(\builtin trap -p DEBUG)
__tethra_join
\builtin eval "$__tethra_trap"
__tethra_trap='
__tethra_join() {
  case $__tethra_trap in
    *__tethra_debug*) __tethra_trap= ;;
    "trap -- '"*) __tethra_trap="\\builtin trap -- '__tethra_debug \"\$_\" && : \"\$_\""$'\n'${__tethra_trap#"trap -- '"} ;;
    *) __tethra_trap="\\builtin trap -- '__tethra_debug \"\$_\" || : \"\$_\"' DEBUG" ;;
  esac
}

# The two parts of PROMPT_COMMAND. A bash started from here may inherit the
# variable and not the functions: there they do nothing at all. The trap runs
# before the first line of the last part. If that was not seen, something has
# put another trap in its place. `&& :` keeps the status that the first part
# hands on and keeps the user's ERR trap from taking it for a failure.
__tethra_first='${__tethra_v:+__tethra_precmd} && :'
__tethra_last='[ "${__tethra_seen-1}" = 1 ] || eval "$__tethra_arm"
${__tethra_v:+__tethra_prompt_end}'

# Whether the variable $1 cannot be changed, as on a host with rules for
# audits. The hook stays out then: to try would print a message each time.
__tethra_locked() {
  ! (builtin unset "$1") 2>/dev/null
}

# The text $1 of PROMPT_COMMAND without the two parts, in __tethra_r. What
# joined them to the user's goes too: a start-up file that adds to the variable
# writes "$PROMPT_COMMAND; more", and a line that begins with the semicolon is
# an error.
__tethra_theirs() {
  local text=$1 ours head rest blank=$' \t\n;'
  for ours in "$__tethra_first" "$__tethra_last"; do
    while :; do
      case $text in *"$ours"*) ;; *) break ;; esac
      head=${text%%"$ours"*} rest=${text#*"$ours"}
      head=${head%"${head##*[!$blank]}"} rest=${rest#"${rest%%[!$blank&|]*}"}
      text=$head${head:+${rest:+$'\n'}}$rest
    done
  done
  __tethra_r=$text
}

# Keeps them first and last, whatever else is there. New lines between the
# parts: one of the user's may end in a semicolon or in a comment.
__tethra_order() {
  local nl=$'\n' parts
  if [ "${BASH_VERSINFO[0]}" -gt 5 ] || { [ "${BASH_VERSINFO[0]}" = 5 ] && [ "${BASH_VERSINFO[1]}" -ge 1 ]; }; then
    # An array since 5.1, but only when something made it one. A shell that
    # never set it, and one that still holds a string (what this function
    # writes, and what most start-up files write), must not be asked for
    # ${#PROMPT_COMMAND[@]}. `set -u` calls that unbound and the shell exits
    # before the first prompt.
    local part
    local -a kept
    kept=()
    case $(declare -p PROMPT_COMMAND 2>/dev/null) in 'declare -a'*)
      if [ "${#PROMPT_COMMAND[@]}" -ge 2 ] && [ "${PROMPT_COMMAND[0]}" = "$__tethra_first" ] &&
        [ "${PROMPT_COMMAND[${#PROMPT_COMMAND[@]} - 1]}" = "$__tethra_last" ]; then
        return 0
      fi
      # An array, as systemd's OSC 3008 prompt leaves on Ubuntu 26.04, still
      # has to stay out when PS1 cannot be changed: assigning it would print
      # a message at every prompt.
      __tethra_locked PROMPT_COMMAND || __tethra_locked PS1 && return 0
      for part in "${PROMPT_COMMAND[@]}"; do
        __tethra_theirs "$part"
        [ -z "$__tethra_r" ] || kept+=("$__tethra_r")
      done
      PROMPT_COMMAND=("$__tethra_first" ${kept[0]+"${kept[@]}"} "$__tethra_last")
      return 0 ;;
    esac
  fi
  parts=${PROMPT_COMMAND:-}
  case $parts in "$__tethra_first$nl"*"$__tethra_last") return 0 ;; esac
  __tethra_locked PROMPT_COMMAND || __tethra_locked PS1 && return 0
  __tethra_theirs "$parts"; parts=$__tethra_r
  PROMPT_COMMAND=$__tethra_first$nl${parts:+$parts$nl}$__tethra_last
}

__tethra_order

# Tab: cycle candidates inline (zsh menu-select feel) instead of
# bash's default bell + reprint-the-list-on-every-press.
bind 'set show-all-if-ambiguous on' 2>/dev/null
bind 'set menu-complete-display-prefix on' 2>/dev/null
bind '"\t": menu-complete' 2>/dev/null
bind '"\e[Z": menu-complete-backward' 2>/dev/null
# Where no word has begun, that would put the first of all commands on the line.
shopt -s no_empty_cmd_completion 2>/dev/null
# Match the local zsh feel: colored candidate lists (dirs/types) and a
# colored completion prefix. Readline has no moving highlight bar.
bind 'set colored-stats on' 2>/dev/null
bind 'set colored-completion-prefix on' 2>/dev/null
bind 'set visible-stats on' 2>/dev/null

# Option with an arrow to the side moves by a word, and with Delete it deletes
# one, as in other terminals. readline does not know what a terminal sends for
# it and types the end of that, ";3D", or leaves the insert mode of vi, where
# the letters typed next are commands. Two are keys of the app's own: ESC [ 7703 ~
# deletes the word in front of the cursor, and ESC [ 7704 ~ draws the line anew.
# A key that the user's inputrc has bound stays as it is.
__tethra_words() {
  unset -f __tethra_words
  local keymap bound key back=menu-complete-backward
  # Functions and macros, one subshell for all of them: it costs the first
  # prompt time. The escape is written as \e or as \M-.
  bound=$(
    for keymap in emacs vi-insert vi-command; do
      builtin bind -m $keymap -p
      builtin bind -m $keymap -s
    done
  )
  for key in '1;3D": backward-word' '1;3C": forward-word' '3;3~": kill-word' \
    '7703~": backward-kill-word' '7704~": redraw-current-line'; do
    case $bound in *"[${key%: *}: "*) continue ;; esac
    for keymap in emacs vi-insert vi-command; do builtin bind -m $keymap "\"\\e[$key"; done
  done
  # Shift+Tab above is for the mode that bash starts in. Before 4.0 it has no
  # way back to the last candidate.
  [ "${BASH_VERSINFO[0]}" -ge 4 ] || back=complete
  builtin bind -m vi-insert "\"\\e[Z\": $back"
} 2>/dev/null
__tethra_words
