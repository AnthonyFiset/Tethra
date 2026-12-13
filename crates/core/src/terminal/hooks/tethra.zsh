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
# and, in a shell the app gave a key, after A what its line editor can do: see
# the parts about completion, about the Escape key, about lines and about what
# only the shell knows below.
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
[[ ${__tethra_row-} == [12] ]] && __tethra_rows=$__tethra_row
# A shell that takes the place of another one ends the command that did it.
[[ -n ${__tethra_takes-} ]] && __tethra_state=1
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
  __tethra_unwatch
  __tethra_unwrap
  if (( __tethra_state == 1 )); then
    # A program can exit with modes left on: line pieces in the place of
    # letters, mouse and focus reporting, a
    # keyboard protocol, bracketed paste, a hidden cursor, a colour. Only
    # modes are reset here. Nothing moves the cursor and nothing is erased,
    # because the shell cannot know what is on the screen around its prompt
    # (zsh clears below its prompt by itself).
    local reset=$'\033(B\017\033[0m\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[>4m\033[<u'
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
  local -a marks
  marks=("133;A;v=2;sh=zsh;bp=${+zle_bracketed_paste}$__tethra_k")
  if [[ -n $__tethra_op_token ]]; then
    __tethra_can
    marks+=("$REPLY")
    # An answer was about the line before. And where this one goes on, as it
    # does when a widget runs these functions, the app is told of it again.
    __tethra_c_sent=()
    __tethra_w_forget
  fi
  __tethra_marks $marks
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

# What the line editor can do, as a mark in REPLY.
__tethra_can() {
  local -i able=0
  __tethra_c_able
  [[ -n $REPLY ]] && able=1
  # What the plugins suggest is known behind all of them.
  local -a drawn
  if builtin zstyle -a zle-line-pre-redraw widgets drawn && [[ $drawn[-1] != *:__tethra_l_redraw ]]; then
    add-zle-hook-widget -d line-pre-redraw __tethra_l_redraw
    add-zle-hook-widget line-pre-redraw __tethra_l_redraw
  fi 2>/dev/null
  __tethra_e_keys
  REPLY="7701;I;v=1;s=zsh;sv=$ZSH_VERSION;c=$able;$REPLY;l=$__tethra_l_able;h=$(( __tethra_l_able && __tethra_h_able ))$__tethra_k"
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
  __tethra_h_note "$text"
  (( $#text > 8192 )) && text=${text[1,8192]} cut=';t=1'
  __tethra_encode "$text"
  __tethra_enclose C "cmdline_url=$REPLY$cut"
  __tethra_marks "$REPLY"
  __tethra_write "$REPLY"
  __tethra_state=1
  __tethra_watch "$3"
}

# A shell that takes the place of this one: `exec zsh`, a reload of the
# configuration. It starts the way this one did, so that the tab keeps what
# the hook gives it, through a function named exec. That function is there
# only while a line runs in which exec is seen to start a shell: the file that
# `exec 3<file` opens would be closed again when a function returns.
typeset -gi __tethra_watches=0

# Defines it, if the line $1 wants it. $1 has the aliases replaced, and what
# is looked through is that and the functions it calls; of oh-my-zsh, whose
# reload is the function of a function, that one too.
__tethra_watch() {
  builtin setopt local_options extended_glob
  local line=${1[1,8192]} text word before='(|*[[:space:];&|({])'
  word=${line%%[[:space:];|&]*}
  [[ $word == [[:alnum:]_.:-]## ]] || word=
  text=$line$'\n'${word:+${functions[$word]-}}
  [[ $word == omz ]] && text+=$'\n'${functions[_omz::${${line#omz[[:space:]]##}%%[[:space:];|&]*}]-}
  [[ $text == ${~before}exec[[:space:]]##[^\<\>\;\&\|$'\n']#(zsh|bash|\$)* ]] || return 0
  # Somebody else's, or one that opens a file for what comes after it.
  (( ${+functions[exec]} || ${+aliases[exec]} )) && return
  [[ $line == ${~before}(source|.|eval)[[:space:]]* ]] && return
  for word in ${(z)line}; do
    [[ $word == [[:alnum:]_.:-]## ]] && text+=$'\n'${functions[$word]-}
  done
  [[ $text == ${~before}exec[[:space:]]##([0-9]#|\{[^\}[:space:]]##\}|\&)[\<\>]* ]] && return
  functions[exec]='__tethra_exec "$@"'
  __tethra_watches=1
}
__tethra_unwatch() {
  (( __tethra_watches )) || return 0
  __tethra_watches=0
  [[ ${functions[exec]-} == *__tethra_exec* ]] && builtin unfunction exec
  return 0
}

# What exec is meanwhile. What the new shell is told is in its environment
# alone: these variables end with this function, whatever becomes of it.
__tethra_exec() {
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  local REPLY dir= login=
  local -a reply
  if __tethra_successor "$@"; then
    local -x TETHRA_TAKES_OVER=1
    [[ -n $__tethra_k ]] && local -x TETHRA_MARK_KEY=${__tethra_k#';k='}$__tethra_op_token
    (( __tethra_rows )) && local -x TETHRA_PROMPT_ROW=2
    (( $#__tethra_texts )) && local -x TETHRA_HOOK_RM=1
    if [[ $REPLY == zsh ]]; then
      [[ ${(t)ZDOTDIR-} == *export* ]] && local -x TETHRA_USER_ZDOTDIR=$ZDOTDIR
      local -x ZDOTDIR=$dir TETHRA_ZSH_HOOK=$dir/tethra.zsh
    else
      [[ -n $login ]] && local -x TETHRA_BASH_LOGIN=1
      local -x TETHRA_BASH_HOOK=$dir/tethra.bash
    fi
    builtin exec "$reply[@]"
    return
  fi
  builtin exec "$@"
}

# Whether `exec $@` puts a zsh or a bash here that a user types into, by its
# name and with no more than the options that say so. Then REPLY is which,
# reply is how to start it, and its files are in dir.
__tethra_successor() {
  local shell arg
  local -a first
  [[ $ZSH_SUBSHELL == 0 && -t 0 && -t 1 && -t 2 ]] || return
  while [[ ${1-} == -l ]]; do first=(-l) login=1; shift; done
  (( $# )) || return
  shell=$1; shift
  REPLY=${shell:t}
  [[ $REPLY == (zsh|bash) ]] || return
  [[ $shell == */* ]] || shell=${commands[$shell]-}
  [[ -f $shell && -x $shell ]] || return
  for arg; do
    case $arg in
      -l | --login | -li | -il) login=1 ;;
      -i) ;;
      *) return 1 ;;
    esac
  done
  __tethra_files || return
  case $REPLY in
    zsh) reply=($first "$shell" "$@") ;;
    bash) reply=("$shell" --rcfile "$dir/bashrc" -i) ;;
  esac
}

# The directory with the start-up files in dir. On a host they are written
# again, for the new shell alone, which removes them.
__tethra_files() {
  local name
  local -i at=0
  if (( ! $#__tethra_texts )); then
    dir=$__tethra_dir
    [[ -n $dir && -d $dir && -O $dir ]] || return
    for name in .zshenv tethra.zsh bashrc tethra.bash; do
      [[ -f $dir/$name && -O $dir/$name ]] || return
    done
    return 0
  fi
  dir=$(command mktemp -d "${TMPDIR:-/tmp}/tethra-si.XXXXXX" 2>/dev/null) || return
  for name in .zshenv tethra.zsh bashrc tethra.bash; do
    builtin print -r -- "$__tethra_texts[++at]" >|"$dir/$name" && continue
    command rm -rf -- "$dir"
    return 1
  done 2>/dev/null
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
  __tethra_l_on=0 __tethra_l_sign=0
  if (( ! drawn )); then
    __tethra_write ${${__tethra_B#'%{'}%'%}'}
    __tethra_wrap $percent
  fi
  return 0
}

# The candidates of the shell's own completion, for a list that the app draws.
#
# Nothing here runs unless the app asks, and Tab keeps its binding and its
# effect. The app asks with a key sequence that carries the second half of the
# key, and gets one answer each time, signed like a mark:
#
#   ESC [ 7701 ~ <token>;m BEL       do what Tab does, and say what there is to
#                                    choose from instead of printing it
#   ESC [ 7701 ~ <token>;p;<n> BEL   put candidate n of the last answer there
#
#   7701;I;v=1;s=zsh;sv=<version>;c=<0 or 1>;... at every prompt; c=1: ask me
#   7701;C;<total>;<start>;<end>;<cursor>;<line>[;<shown>;<word>;<about>;<tag>]...
#
# <tag> is the kind of a candidate in the words of zsh's completion system, and
# run-before for one that was on a command line at this place before.
#
# In a text \ is \\, ; is \x3b and a control character is \xHH.
#
# What is read from the terminal is compared and never evaluated. Candidates
# are names somebody else has chosen: they are passed on as they are, and
# written out encoded.
typeset -g __tethra_op_token=${__tethra_token-}
builtin unset __tethra_token

# The widget that completes on Tab in REPLY, or nothing where it cannot be
# asked: without a completion system, with one that draws its own list, with
# something else on Tab, in a zsh older than this was tested with. To ask for
# the binding costs a process, so at a prompt the last reply does until the
# widgets have changed. $1: look in any case.
__tethra_c_able() {
  builtin setopt local_options extended_glob
  local name known
  REPLY=
  [[ -n $__tethra_op_token && $ZSH_VERSION == (5.<9->|<6->.<->)* ]] || return
  known="${#widgets} ${widgets[expand-or-complete]-} ${+functions[_main_complete]}"
  if [[ -n ${1-} || $known != "${__tethra_c_known-}" ]]; then
    typeset -g __tethra_c_known=$known __tethra_c_tab=
    name=${"$(builtin bindkey '^I')"##* }
    if (( ${+functions[_main_complete]} && ! ${+functions[compadd]} )) &&
      [[ -z ${(M)${(k)functions}:#.autocomplete*} ]] && __tethra_c_completes "$name" 4; then
      __tethra_c_tab=$name
    fi
  fi
  REPLY=$__tethra_c_tab
}
# Whether the widget $1 is one of zsh's that complete, or one of the user's
# that calls such a one. Plugins put theirs around those of others, so $2
# more are looked through on the way there.
__tethra_c_completes() {
  local does='(expand-or-complete|complete-word|menu-complete|menu-expand-or-complete|expand-or-complete-prefix)'
  local text word
  [[ $1 != *fzf-tab* ]] || return 1
  case ${widgets[$1]-} in
    (completion:*) return 0 ;;
    (user:*)
      text=${functions[${widgets[$1]#user:}]-}
      [[ $1 == ${~does} || $text == *${~does}* ]] && return 0
      (( $2 )) || return 1
      for word in ${(u)${(z)text}}; do
        (( ${+widgets[$word]} )) && [[ $word != "$1" ]] && __tethra_c_completes "$word" $(( $2 - 1 )) && return 0
      done ;;
  esac
  return 1
}

# What follows ESC [ 7701 ~, up to the BEL, in REPLY. All of it is taken from
# the keyboard also where it is refused, or it would be typed into the line;
# but nothing is waited for longer than half a second.
__tethra_op_read() {
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  local char
  local -i count=0
  REPLY=
  while (( count++ < 16384 )) && builtin read -t 0.5 -rk 1 char; do
    [[ $char == $'\a' ]] && return $(( count > 1024 ))
    (( count < 1024 )) && REPLY+=$char
  done
  return 1
}

# The widget behind the sequence. The completion runs with the options of the
# user, as on Tab; the ones turned off here would print or export the token.
__tethra_op() {
  builtin setopt local_options local_traps no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  local REPLY __tethra_c_was=$BUFFER
  local -a __tethra_c_colours=("${region_highlight[@]}")
  __tethra_op_read || return 0
  if [[ "$REPLY" == "$__tethra_op_token;m" ]]; then
    __tethra_c_begin
    {
      case "$REPLY" in
        (tab) LBUFFER+=$'\t' ;;
        (?*)
          builtin zle .auto-suffix-retain
          builtin zle "$REPLY" ;;
      esac
    } always {
      __tethra_c_end
      __tethra_c_behind
      __tethra_c_answer
    }
  elif [[ "$REPLY" == "$__tethra_op_token;p;"* ]]; then
    if __tethra_c_choose "${REPLY#"$__tethra_op_token;p;"}"; then
      builtin zle .auto-suffix-retain
      BUFFER=$__tethra_c_line0
      CURSOR=$__tethra_c_cursor0
      builtin zle $__tethra_c_put
      __tethra_c_behind
    fi
    __tethra_c_answer
  elif [[ "$REPLY" == "$__tethra_op_token;e;"* ]]; then
    __tethra_l_edit "${REPLY#"$__tethra_op_token;e;"}"
    # zsh draws the line next, and tells it, also a single one.
    __tethra_l_on=1
  elif [[ "$REPLY" == "$__tethra_op_token;s" ]]; then
    builtin zle .auto-suffix-retain
    __tethra_h_further
  elif [[ "$REPLY" == "$__tethra_op_token;h;"* ]]; then
    builtin zle .auto-suffix-retain
    __tethra_h_list "${REPLY#"$__tethra_op_token;h;"}"
  fi
  return 0
}

# Forgets the last answer and gets ready for the next. In REPLY the widget to
# run, `tab` where Tab types one, or nothing.
__tethra_c_begin() {
  local -i numeric=0
  [[ -o numeric_glob_sort ]] && numeric=1
  builtin emulate -L zsh
  builtin setopt extended_glob no_aliases no_all_export no_err_exit no_err_return no_xtrace
  local tab=
  __tethra_c_forget
  typeset -g __tethra_c_line0=$BUFFER __tethra_c_put=__tethra_c_put
  typeset -gi __tethra_c_cursor0=$CURSOR __tethra_c_numeric=$numeric
  REPLY=
  # No key completes in the command mode of vi. A line this long is not sent,
  # so there is nothing to ask about it.
  [[ ${KEYMAP-} != (vicmd|visual|viopp) ]] && (( ${#BUFFER} <= 4096 )) || return
  __tethra_c_able again
  [[ -n $REPLY ]] || return
  # Where nothing has been typed yet Tab is a tab, unless a style says that it
  # completes. zsh goes by the key that was pressed, and here it is another.
  if [[ ${LBUFFER##*$'\n'} != *[^[:blank:]]* ]]; then
    zstyle -s ':completion::::' insert-tab tab || tab=yes
    [[ $tab == (|*[[:blank:]])(yes|true|on|1)(|[[:blank:]]*) ]] && { REPLY=tab; return }
  fi
  [[ ${widgets[$REPLY]-}$REPLY == *expand-or-complete-prefix* ]] && __tethra_c_put=__tethra_c_put_prefix
  # Until it is over, what it calls goes through the functions below.
  builtin autoload -Uz +X _main_complete _approximate 2>/dev/null
  functions -c _main_complete __tethra_c_main
  functions -c __tethra_c_around _main_complete
  functions -c __tethra_c_compadd compadd
  functions -c __tethra_c_compdescribe compdescribe
  # This one puts a compadd of its own before the builtin, and not where there
  # is one already: it gets its way, and ours is its builtin.
  if functions -c _approximate __tethra_c_approximate 2>/dev/null; then
    functions[__tethra_c_corrected]=${functions[_approximate]//builtin compadd/__tethra_c_compadd}
    _approximate() {
      builtin unfunction compadd
      {
        __tethra_c_corrected "$@"
      } always {
        functions -c __tethra_c_compadd compadd
      }
    }
  fi
}

# The last answer is none any more. What an asked completion notes: for each
# match its word, what the list shows for it, what is said about it and the
# call that added it; for each call how it puts a match into the line, and
# the rest, among it what it puts around a match; and the groups in the order
# zsh has met them.
__tethra_c_forget() {
  typeset -ga __tethra_c_word __tethra_c_show __tethra_c_text __tethra_c_call
  typeset -ga __tethra_c_opts __tethra_c_same __tethra_c_quote __tethra_c_tag __tethra_c_in __tethra_c_dir
  typeset -ga __tethra_c_groups __tethra_c_sent __tethra_c_lead
  typeset -gA __tethra_c_about
  __tethra_c_word=() __tethra_c_show=() __tethra_c_text=() __tethra_c_call=()
  __tethra_c_opts=() __tethra_c_same=() __tethra_c_quote=() __tethra_c_tag=() __tethra_c_in=() __tethra_c_dir=()
  __tethra_c_sent=() __tethra_c_about=() __tethra_c_lead=()
  # There before anything is added.
  __tethra_c_groups=(',, default')
  typeset -g __tethra_c_line=
  typeset -gi __tethra_c_cursor=0 __tethra_c_total=0 __tethra_c_start=-1 __tethra_c_tail=0
  typeset -gi __tethra_c_blank=0 __tethra_c_used=0
}

# Puts everything that is not ours back as it was.
__tethra_c_end() {
  builtin emulate -L zsh
  (( ${+functions[__tethra_c_main]} )) || return 0
  functions -c __tethra_c_main _main_complete
  builtin unfunction __tethra_c_main compadd compdescribe
  if (( ${+functions[__tethra_c_approximate]} )); then
    functions -c __tethra_c_approximate _approximate
    builtin unfunction __tethra_c_approximate __tethra_c_corrected
  fi
} 2>/dev/null

# Around the completion. With more than one match, the beginning that they
# have in common goes into the line, as Tab puts it there; no list is printed
# and no menu starts. With one match or none, all is as after Tab.
__tethra_c_around() {
  compstate[old_list]=
  __tethra_c_word_at
  __tethra_c_main "$@"
  __tethra_c_after $?
}
__tethra_c_after() {
  builtin emulate -L zsh
  __tethra_c_total=${compstate[nmatches]}
  (( __tethra_c_total > 1 )) || return $1
  (( __tethra_c_total -= __tethra_c_blank ))
  # A branch is among those of the repository and among those that were
  # visited last. Where all that there is puts the same text on the line, there
  # is nothing to choose from.
  __tethra_c_alike && __tethra_c_total=1
  compstate[list]=
  compstate[insert]=
  (( ${#compstate[unambiguous]} >= ${#PREFIX} )) &&
    compstate[insert]=unambiguous compstate[pattern_insert]=unambiguous
  return $1
}
__tethra_c_alike() {
  local -a words=("${(@u)__tethra_c_word}") same=("${(@u)__tethra_c_same}") kinds=("${(@u)__tethra_c_quote}")
  (( ${#__tethra_c_word} >= __tethra_c_total && $#words == 1 && $#same == 1 && $#kinds == 1 ))
}
# Where the word begins, and how much of the line is behind it. While zsh
# completes, neither the line nor the cursor say so: quotes are missing, and
# the cursor can stand before the end of the word. So the word is looked for in
# the line as it was, where it touches the cursor. One with quotes inside it
# has been written anew, and there it is the shell's word at the cursor.
__tethra_c_word_at() {
  builtin emulate -L zsh
  local line=$__tethra_c_line0 word token
  local -i cursor=$__tethra_c_cursor0 at from=-1 size=0
  for word in "$QIPREFIX$IPREFIX$PREFIX$SUFFIX$ISUFFIX$QISUFFIX" "$QIPREFIX$IPREFIX$PREFIX$SUFFIX$ISUFFIX"; do
    size=${#word} at=$(( cursor > size ? cursor - size : 0 ))
    for (( ; at <= cursor; at++ )); do
      [[ ${line[at+1,at+size]} == "$word" ]] || continue
      (( from < 0 )) && from=at
      # The one that begins as a word does, if there is.
      (( at )) && [[ ${line[at]} != [[:space:]\;\&\|\<\>\(\)=] ]] && continue
      from=at
      break
    done
    (( from >= 0 )) && break
  done
  if (( from < 0 )); then
    at=0
    for token in ${(z)line}; do
      while [[ ${line[at+1]} == [[:space:]] ]]; do (( at++ )); done
      [[ ${line[at+1,at+$#token]} == "$token" ]] || break
      (( at > cursor )) && break
      from=at size=$#token
      (( at += size ))
    done
    (( from < 0 || from + size < cursor )) && from=cursor size=0
  fi
  __tethra_c_start=$from
  __tethra_c_tail=$(( ${#line} - from - size ))
}

# In front of the builtin: notes what is about to be added. The words are
# matched by the builtin as well, so that what is noted is what it adds.
__tethra_c_compadd() {
  local -a __tethra_args __tethra_keep __tethra_hits __tethra_shown __tethra_same
  local -i __tethra_texts=0 __tethra_quoted=0
  local __tethra_group __tethra_dir __tethra_lead
  if __tethra_c_parse "$@"; then
    if (( __tethra_texts )); then
      builtin compadd -O __tethra_hits -D __tethra_shown "$__tethra_args[@]"
    else
      builtin compadd -O __tethra_hits "$__tethra_args[@]"
    fi
    (( $#__tethra_hits )) && __tethra_c_note
  fi
  builtin compadd "$@"
}

# Reads the options as the builtin does. Fails where the call adds nothing.
# __tethra_args gets the same call without what would show something,
# __tethra_keep the options with which the same match goes into the line when
# it is the only one and is not compared with anything (-U). Arrays are given
# by their names: no name in here can be one of them.
__tethra_c_parse() {
  builtin emulate -L zsh
  builtin setopt extended_glob
  local __tethra_o __tethra_l __tethra_v __tethra_name=default __tethra_sort=
  local __tethra_before=$IPREFIX __tethra_behind=$ISUFFIX __tethra_i= __tethra_j= __tethra_had=
  local -i __tethra_file=0 __tethra_asks=0
  while [[ ${1-} == -?* && $1 != -- ]]; do
    __tethra_o=${1#-}
    shift
    while [[ -n $__tethra_o ]]; do
      __tethra_l=${__tethra_o[1]} __tethra_o=${__tethra_o[2,-1]}
      case $__tethra_l in
        # Blanks that fill up columns: zsh counts them as matches.
        (E) (( __tethra_c_blank += ${__tethra_o:-$1} )); return 1 ;;
        ([FPSJVipIsWMXxrRdADO])
          if [[ -n $__tethra_o ]]; then
            __tethra_v=$__tethra_o __tethra_o=
          else
            (( $# )) || return 1
            __tethra_v=$1
            shift
          fi
          # Of an option given twice the first one counts, but for -M, and -J
          # and -V are one.
          [[ $__tethra_l != M && $__tethra_had == *${__tethra_l/V/J}* ]] && continue
          __tethra_had+=${__tethra_l/V/J}
          case $__tethra_l in
            (J) __tethra_name=$__tethra_v ;;
            (V) __tethra_name=$__tethra_v __tethra_sort+=,nosort ;;
            ([ADO]) __tethra_asks=1 ;;
            (d)
              __tethra_texts=1
              if [[ $__tethra_v == \(*\) ]]; then
                __tethra_shown=("${(@Q)${(z)__tethra_v[2,-2]}}")
              else
                __tethra_shown=("${(@P)__tethra_v}")
              fi ;;
            (i) __tethra_i=$__tethra_v ;;
            (I) __tethra_j=$__tethra_v ;;
            ([FM]) __tethra_args+=(-$__tethra_l "$__tethra_v") ;;
            ([PSpsWrR])
              __tethra_args+=(-$__tethra_l "$__tethra_v")
              __tethra_keep+=(-$__tethra_l "$__tethra_v")
              [[ $__tethra_l == W ]] && __tethra_dir=$__tethra_v
              [[ $__tethra_l == P ]] && __tethra_lead=$__tethra_v$__tethra_lead
              [[ $__tethra_l == p ]] && __tethra_lead+=$__tethra_v
              [[ $__tethra_l == [PSps] ]] && __tethra_same+=("$__tethra_l$__tethra_v") ;;
          esac ;;
        (o)
          if [[ -n $__tethra_o ]]; then
            __tethra_sort+=,$__tethra_o __tethra_o=
          elif [[ ${1-} == (match|nosort|numeric|reverse)(,*|) ]]; then
            __tethra_sort+=,$1
            shift
          fi ;;
        (U) __tethra_args+=(-U) __tethra_before= __tethra_behind= ;;
        (Q) __tethra_args+=(-Q) __tethra_keep+=(-Q) __tethra_quoted=1 ;;
        (f) __tethra_args+=(-f) __tethra_keep+=(-f) __tethra_file=1 ;;
        ([qe]) __tethra_args+=(-$__tethra_l) __tethra_keep+=(-$__tethra_l) ;;
        ([ak]) __tethra_args+=(-$__tethra_l) ;;
        ([12]) __tethra_sort+=,$__tethra_l ;;
      esac
    done
  done
  [[ ${1-} == (-|--) ]] && shift
  # Groups stand in the order in which they were first named, also where a
  # call names one and adds nothing to it. -V is -J with the order as it comes,
  # and without either the group is the default one, which is always sorted.
  [[ $__tethra_had == *J* ]] || __tethra_sort=
  __tethra_group=",${(j:,:)${(@ous:,:)__tethra_sort}}, $__tethra_name"
  (( ${__tethra_c_groups[(Ie)$__tethra_group]} )) || __tethra_c_groups+=("$__tethra_group")
  (( __tethra_asks )) && return 1
  __tethra_before+=$__tethra_i __tethra_behind+=$__tethra_j
  __tethra_keep+=(-U -i "$__tethra_before" -I "$__tethra_behind")
  __tethra_same+=("i$__tethra_before")
  __tethra_lead=$__tethra_before$__tethra_lead
  (( __tethra_file )) && __tethra_dir=${__tethra_dir:-./} || __tethra_dir=
  __tethra_args+=(- "$@")
  (( $# ))
}

__tethra_c_note() {
  builtin emulate -L zsh
  local word
  local -i call=$(( ${#__tethra_c_opts} + 1 ))
  __tethra_c_word+=("$__tethra_hits[@]")
  __tethra_c_call+=("${(@)__tethra_hits/*/$call}")
  # Where there are fewer texts than matches, the others show themselves.
  (( __tethra_texts )) || __tethra_shown=()
  __tethra_shown[$#__tethra_hits+1]=.
  __tethra_c_show+=("${(@)__tethra_shown[1,$#__tethra_hits]}")
  if (( ${#__tethra_c_about} && ${funcstack[(Ie)_describe]} )); then
    for word in "$__tethra_hits[@]"; do __tethra_c_text+=("${__tethra_c_about[$word]-}"); done
  else
    __tethra_c_text+=("${(@)__tethra_hits/*/}")
  fi
  __tethra_c_opts+=("${(j: :)${(@qq)__tethra_keep}}")
  __tethra_c_same+=("${(j: :)${(@qqo)__tethra_same}}")
  # Whether the match comes with its quotes; how many quotes the word is in,
  # which another function may have gone into; and the last of them.
  __tethra_c_quote+=("$__tethra_quoted ${#compstate[all_quotes]} ${compstate[quote]}")
  __tethra_c_tag+=("${curtag-}")
  __tethra_c_in+=("$__tethra_group")
  __tethra_c_dir+=("$__tethra_dir")
  __tethra_c_lead+=("$__tethra_lead")
}

# In front of the builtin that lays out lines with descriptions. Its lines are
# cut at the width of the window, and matches with the same description share
# one; what it is given is neither.
__tethra_c_compdescribe() {
  [[ ${1-} == -I ]] && __tethra_c_describe "${(@)argv[6,-1]}"
  builtin compdescribe "$@"
}
__tethra_c_describe() {
  builtin emulate -L zsh
  builtin setopt extended_glob
  local -a __tethra_both __tethra_names match mbegin mend
  local -i __tethra_n
  __tethra_c_about=()
  [[ ${1-} == -g ]] && shift
  while (( $# )); do
    if [[ $1 == \(*\) ]]; then
      __tethra_both=("${(@Q)${(z)1[2,-2]}}")
    else
      __tethra_both=("${(@P)1}")
    fi
    __tethra_names=("$__tethra_both[@]")
    shift
    if [[ ${1-} == [^-]* ]]; then
      if [[ $1 == \(*\) ]]; then
        __tethra_names=("${(@Q)${(z)1[2,-2]}}")
      else
        __tethra_names=("${(@P)1}")
      fi
      shift
    fi
    while (( $# )) && [[ $1 != -- ]]; do shift; done
    (( $# )) && shift
    __tethra_names=("${(@)${(@M)__tethra_names##([^:\\]|\\?)##}//\\(#b)(?)/$match[1]}")
    for (( __tethra_n = 1; __tethra_n <= $#__tethra_both && __tethra_n <= 4000; __tethra_n++ )); do
      [[ $__tethra_both[__tethra_n] == (#b)([^:\\]|\\?)##:(*) ]] &&
        __tethra_c_about[$__tethra_names[__tethra_n]]=$match[2]
    done
  done
}

# The first 200 matches as numbers, in __tethra_c_sent, what is most likely
# meant first: those that were on a command line at this place before, the
# latest of them first, and then the others in the order of the shell's own
# list. Only, that list sorts by name across all that stands in one group, and
# the function that completes offers it in kinds: git's everyday commands, and
# then those that its other commands are made of. Here the kinds stay together,
# in the order in which they were offered. What puts the same text on the line
# as another one is there once.
__tethra_c_sort() {
  local group kind tag id key
  local -a texts plain keys bare sorted tags
  # Where in the list what puts this on the line stands.
  local -A seen
  local -i i n c from to nth
  __tethra_c_before
  for group in "$__tethra_c_groups[@]"; do
    kind=${group%% *} tags=()
    for (( c = 1; c <= ${#__tethra_c_in}; c++ )); do
      [[ "$__tethra_c_in[c]" == "$group" ]] && (( ! ${tags[(Ie)$__tethra_c_tag[c]]} )) && tags+=("$__tethra_c_tag[c]")
    done
    # An order of its own is the order.
    [[ $kind == *,nosort,* ]] && tags=('')
    for tag in "$tags[@]"; do
      texts=() plain=() keys=() bare=()
      for (( c = 1; c <= ${#__tethra_c_in}; c++ )); do
        [[ "$__tethra_c_in[c]" == "$group" && ( $#tags == 1 || "$__tethra_c_tag[c]" == "$tag" ) ]] || continue
        from=${__tethra_c_call[(ie)$c]} to=${__tethra_c_call[(Ie)$c]}
        # Those that show a text of their own stand before the others, and are
        # sorted by it.
        if [[ $kind == *,match,* ]]; then
          plain+=({$from..$to}) bare+=("${(@)__tethra_c_word[from,to]}")
        elif [[ -n $__tethra_c_show[from] || $kind == *,nosort,* ]]; then
          texts+=({$from..$to}) keys+=("${(@)__tethra_c_show[from,to]}")
        else
          plain+=({$from..$to}) bare+=("${(@)__tethra_c_word[from,to]}")
        fi
      done
      __tethra_c_sort_part "$texts" "$keys[@]"
      __tethra_c_sort_part "$plain" "$bare[@]"
    done
  done
}
# One part of a group: the numbers $1, sorted by the texts behind it.
__tethra_c_sort_part() {
  local -a members=(${=1}) sorted
  shift
  (( $# )) || return 0
  if [[ $kind != *,nosort,* ]]; then
    # zsh leaves the backslashes out of account.
    argv=("${(@)argv//\\/}")
    if (( __tethra_c_numeric )) || [[ $kind == *,numeric,* ]]; then
      sorted=("${(@on)argv}")
    else
      sorted=("${(@o)argv}")
    fi
    [[ $kind == *,reverse,* ]] && sorted=("${(@Oa)sorted}")
  fi
  for (( n = 1; n <= $#members && ${#__tethra_c_sent} < 200; n++ )); do
    i=$members[n]
    if (( $#sorted )); then
      [[ $n -gt 1 && "$sorted[n]" == "$key" ]] && (( nth++ )) || nth=1
      key=$sorted[n]
      i=$members[${argv[(in:nth:e)$key]}]
    fi
    __tethra_c_send $i
  done
}
# Match $1 goes into the list, unless one is there that puts the same text on
# the line. Of two like that the one that says what it is stays.
__tethra_c_send() {
  id=$__tethra_c_word[$1]
  [[ $__tethra_c_quote[$__tethra_c_call[$1]] == 1* ]] || id=${(q)id}
  id="$__tethra_c_same[$__tethra_c_call[$1]] $id"
  if (( ! ${+seen[$id]} )); then
    __tethra_c_sent+=($1)
    seen[$id]=${#__tethra_c_sent}
  elif [[ -n $__tethra_c_text[$1]$__tethra_c_show[$1] && -z $__tethra_c_text[$__tethra_c_sent[$seen[$id]]]$__tethra_c_show[$__tethra_c_sent[$seen[$id]]] ]]; then
    __tethra_c_sent[$seen[$id]]=$1
  fi
}
# Begins the list with what has been on a command line at this place before:
# in this shell, and then in its history. __tethra_c_used is how many that are.
__tethra_c_before() {
  local front=${__tethra_c_line0[1,__tethra_c_start]} line word rest lead
  local -a lines words tokens reply
  local -i at
  __tethra_c_used=0
  # The command in front of this one has no say in it.
  front=${front##*[\;\&\|][[:blank:]]#}
  [[ $front != [[:blank:]]* && $front != *$'\n'* ]] || return 0
  lines=("${(@M)__tethra_h_own:#${(b)front}*}")
  if (( ! __tethra_h_able )); then
  elif [[ -n $front ]]; then
    lines+=("${(@)${(@)history[(R)${(b)front}*]}[1,300]}")
  else
    __tethra_h_newest 300
    lines+=("$reply[@]")
  fi
  for line in "$lines[@]"; do
    rest=${line#"$front"}
    [[ $rest == [^[:space:]]* ]] || continue
    tokens=("${(@z)${rest%%$'\n'*}}")
    words+=("$tokens[1]")
  done
  for word in "${(@u)words}"; do
    for (( c = 1; c <= ${#__tethra_c_opts}; c++ )); do
      lead=$__tethra_c_lead[c]
      [[ $word == "$lead"?* ]] || continue
      rest=${word#"$lead"}
      [[ $__tethra_c_quote[c] == 1* ]] || rest=${(Q)rest}
      from=${__tethra_c_call[(ie)$c]} to=${__tethra_c_call[(Ie)$c]}
      at=${${(@)__tethra_c_word[from,to]}[(ie)$rest]}
      # And what was in a directory that is named here.
      (( at > to - from + 1 )) && [[ $rest == ?*/* ]] && at=${${(@)__tethra_c_word[from,to]}[(ie)${rest%%/*}]}
      (( at > to - from + 1 )) && continue
      __tethra_c_send $(( from + at - 1 ))
      break
    done
    (( ${#__tethra_c_sent} < 20 )) || break
  done
  __tethra_c_used=${#__tethra_c_sent}
}

# $1 as it may stand in an answer, in REPLY. A byte that is no character
# counts as a control character. Where the locale has only bytes for
# characters the terminal goes on reading UTF-8, and so does this.
__tethra_c_encode() {
  local char
  local -a match mbegin mend
  local -i code
  REPLY=${${1//\\/\\\\}//;/\\x3b}
  [[ $REPLY == *[^\ -~]* ]] || return 0
  for char in ${(us::)${REPLY//[ -~]/}}; do
    (( code = #char ))
    if (( code > 126 )); then
      (( __tethra_c_wide && code < 256 )) && [[ $code -lt 160 || $char != [[:print:]] ]] || (( code == 127 )) || continue
    fi
    REPLY=${REPLY//"$char"/\\x${(L)${(l:2::0:)$(( [##16] code ))}}}
  done
  (( __tethra_c_wide )) && return
  while [[ $REPLY == *$'\xc2'(#b)([$'\x80'-$'\x9f'])* ]]; do
    char=$match[1]
    REPLY=${REPLY//$'\xc2'"$char"/\\x${(L)$(( [##16] #char ))}}
  done
}
# How many characters $1 has, in REPLY.
__tethra_c_count() {
  REPLY=${#1}
  (( __tethra_c_wide )) || REPLY=${#${1//[$'\x80'-$'\xbf']/}}
}

# The answer. Sent when the line is on the screen as it says, so that the
# cursor is where the list belongs.
# What a plugin shows behind the line is for the line as it was. And zsh moves
# the colours when it takes the word out and puts it back, so that this would
# look like a part of the line.
__tethra_c_behind() {
  if [[ $BUFFER != "$__tethra_c_was" ]]; then
    [[ -z ${POSTDISPLAY-} ]] || POSTDISPLAY=
  elif (( ${#__tethra_c_colours} )); then
    region_highlight=("$__tethra_c_colours[@]")
  fi
}
__tethra_c_answer() {
  builtin emulate -L zsh
  builtin setopt extended_glob no_all_export no_err_exit no_err_return no_xtrace
  local REPLY body item word plain shown about dir
  local -a quote
  local -i i call size
  if (( __tethra_c_start < 0 )); then
    __tethra_c_start=$CURSOR __tethra_c_tail=$(( ${#BUFFER} - CURSOR ))
  fi
  __tethra_c_line=$BUFFER __tethra_c_cursor=$CURSOR
  item=$'\xc3\xa9'
  local -i __tethra_c_wide=$(( ${#item} == 1 ))
  if (( ${#BUFFER} <= 4096 )); then
    for i in $__tethra_c_start $(( ${#BUFFER} - __tethra_c_tail )) $CURSOR; do
      __tethra_c_count "${BUFFER[1,i]}"; body+="$REPLY;"
    done
    __tethra_c_encode "$BUFFER"; body+=$REPLY
  else
    body='0;0;0;'
  fi
  __tethra_c_sent=()
  if (( __tethra_c_total > 1 )); then
    __tethra_c_sort
    # zsh has counted those that are there twice. Where all are here, these are
    # how many there are.
    (( ${#__tethra_c_sent} < 200 )) && __tethra_c_total=${#__tethra_c_sent}
  fi
  __tethra_c_bytes "$body"; size=$REPLY
  local -i sent=0
  local tag
  for i in $__tethra_c_sent; do
    word=$__tethra_c_word[i] call=$__tethra_c_call[i]
    quote=(${=__tethra_c_quote[call]})
    # `plain` is the name, `word` how the shell writes it there.
    plain=$word
    if (( quote[1] )); then
      plain=${quote[3]-}$word${quote[3]-}
      plain=${(Q)plain}
    else
      case ${quote[3]-} in
        ('') word=${(q)word} ;;
        (\') word=${${(qq)word}[2,-2]} ;;
        (\") word=${${(qqq)word}[2,-2]} ;;
      esac
    fi
    shown=$plain about=$__tethra_c_text[i]
    if [[ -z $about && -n $__tethra_c_show[i] ]]; then
      shown=${__tethra_c_show[i]##[[:blank:]]#}
      # `name   -- what it is`, and the lines of `kill`.
      if [[ $shown == "$plain"[[:blank:]]* ]]; then
        about=${${shown#"$plain"}##[[:blank:]]#}
        about=${${about#-- }%%[[:blank:]]#}
        shown=$plain
      elif [[ ${shown%%[[:blank:]]#} == "$plain" ]]; then
        shown=$plain
      fi
    fi
    dir=$__tethra_c_dir[call]
    [[ -n $dir && $shown != */ && -d $dir$plain ]] && shown+=/
    __tethra_c_encode "${shown[1,256]}"; item=";$REPLY;"
    [[ $word == "$shown" ]] || { __tethra_c_encode "$word"; item+=$REPLY }
    __tethra_c_encode "${about[1,256]}"; item+=";$REPLY"
    tag=${__tethra_c_tag[call][1,64]}
    (( sent < __tethra_c_used )) && tag=run-before
    __tethra_c_encode "$tag"; item+=";$REPLY"
    __tethra_c_bytes "$item"
    (( (size += REPLY) <= 16384 )) || break
    body+=$item
    (( sent++ ))
  done
  __tethra_c_sent=($__tethra_c_sent[1,sent])
  builtin zle -R
  __tethra_marks "7701;C;$__tethra_c_total;$body$__tethra_k"
  __tethra_write "$REPLY"
}
__tethra_c_bytes() {
  builtin setopt local_options no_multibyte
  REPLY=${#1}
}

# Whether candidate $1 can go into the line: there is one, and the line and
# the cursor are where the last answer left them.
__tethra_c_choose() {
  builtin emulate -L zsh
  local -i chosen=0
  __tethra_c_total=0 __tethra_c_start=-1
  if [[ -n $1 && $1 != *[^0123456789]* && ${#1} -le 6 ]] &&
    [[ $BUFFER == "$__tethra_c_line" ]] && (( CURSOR == __tethra_c_cursor )); then
    chosen=$(( 10#$1 ))
    (( chosen >= 1 && chosen <= ${#__tethra_c_sent} )) && chosen=$__tethra_c_sent[chosen] || chosen=0
  fi
  typeset -gi __tethra_c_chosen=$chosen
  (( chosen )) && return 0
  __tethra_c_forget
  return 1
}
# The completion that has one match, the chosen one. It goes into the line as
# it was when the app asked, with the options that came with it.
__tethra_c_only() {
  builtin emulate -L zsh
  builtin setopt no_all_export no_err_exit no_err_return no_xtrace
  local word=$__tethra_c_word[__tethra_c_chosen]
  local -i call=$__tethra_c_call[__tethra_c_chosen]
  local -a keep=("${(@Q)${(z)__tethra_c_opts[call]}}") quote=(${=__tethra_c_quote[call]})
  __tethra_c_word_at
  while (( ${#compstate[all_quotes]} < quote[2] )); do compset -q || return 1; done
  builtin compadd "$keep[@]" - "$word" && __tethra_c_total=1
  compstate[list]=
}

# What the Escape key does at the prompt. It is also the first character of
# what other keys send. Where nothing is bound to it, zsh waits for the rest of
# such a key for as long as that takes, and the app must not send it.
#
#   esc=<n>   0: nothing by itself. Otherwise it does something, and zsh has
#             waited long enough for a rest after n milliseconds.
#   two=1     something is bound to two of them
#
# zsh prints its key bindings and has no variable for them, and to catch what a
# builtin prints costs a process, at every prompt. So it prints into a file that
# is open here and has no name any more.
__tethra_e_open() {
  builtin emulate -L zsh
  local file=${TMPDIR:-/tmp}/tethra-$$-$RANDOM$RANDOM
  typeset -g __tethra_e_fd=
  zmodload -F zsh/system b:sysopen b:sysseek && zmodload -F zsh/files b:zf_rm || return
  sysopen -rw -m 600 -o creat,excl,nofollow,cloexec -u __tethra_e_fd -- $file || { __tethra_e_fd=; return }
  zf_rm -f -- $file
} 2>/dev/null
__tethra_e_keys() {
  local one two
  local -i wait=0
  [[ -n ${__tethra_e_fd-} ]] &&
    sysseek -u $__tethra_e_fd 0 && { builtin bindkey '^['; builtin bindkey '^[^[' } >&$__tethra_e_fd &&
    sysseek -u $__tethra_e_fd 0 && builtin read -r -u $__tethra_e_fd one && builtin read -r -u $__tethra_e_fd two || {
      one=$(builtin bindkey '^['; builtin bindkey '^[^[')
      two=${one#*$'\n'} one=${one%%$'\n'*}
    }
  [[ $one == (|*' '(undefined-key|self-insert*|beep)) ]] ||
    wait=$(( 10 * ${${KEYTIMEOUT:-40}//[^0-9]/} )) wait=$(( wait < 10 ? 10 : wait > 60000 ? 60000 : wait ))
  REPLY="esc=$wait;two=1"
  [[ $two == (|*' '(undefined-key|self-insert*|beep)) ]] && REPLY="esc=$wait;two=0"
} 2>/dev/null

# The line itself, while it has more than one line, a tab, or a sign of several
# characters. One line without them can be read off the terminal. Of several,
# it cannot be told from there which rows are theirs and which belong to a list
# that was drawn under them. And an emoji with a skin tone, a flag or a family
# is one character to tmux, with another width than zsh gives it. What zsh draws
# behind one then comes to stand in the wrong place, so once it is gone, and
# when the line is entered, all of the line is drawn again.
#
#   7701;L;<cursor>;<vi>;<line>;<behind>;<number>   the line, and what a plugin
#                       suggests behind it. vi=1: letters are commands. Sent
#                       each time that the line is drawn, also when no key has
#                       changed it, and once more when it has come to be a
#                       single one. The number is that of the last request.
#   7701;L;-            it is too long to be sent each time, or it has
#                       characters that nothing could show
#
#   ESC [ 7701 ~ <token>;e;<start>;<end>;<length>;<number> BEL
#                       delete from start up to end and put the cursor there,
#                       if the line has this length; l=1 at the prompt: ask me
#
# Texts are written as in an answer, and places are counted in characters.
typeset -gi __tethra_l_able=0 __tethra_l_on=0 __tethra_l_number=0 __tethra_l_sign=0

# Before each time that zsh draws the line. Often it is the one that it was, so
# nothing comes before that is found out, and it is one command: a trap for
# every command of the user's runs for it at each key. Whoever has xtrace on
# is not to see it either.
__tethra_l_redraw() {
  [[ $BUFFER == "$__tethra_w_line" && $BUFFER != *[$'\n\t']* && $__tethra_l_on == 0 ]] || __tethra_l_drawn
} 2>/dev/null
__tethra_l_drawn() {
  builtin emulate -L zsh
  builtin trap - DEBUG ZERR
  builtin setopt extended_glob no_all_export no_err_exit no_err_return no_xtrace
  local -i sign=0
  __tethra_l_signs && sign=1
  [[ $BUFFER != *[$'\n\t']* ]] && (( ! sign && ! __tethra_l_on )) || __tethra_l_report
  (( sign < __tethra_l_sign )) && builtin zle .redisplay
  __tethra_l_sign=$sign
  [[ $BUFFER == "$__tethra_w_line" ]] || __tethra_w_look
}
__tethra_l_finish() {
  [[ $__tethra_l_sign == 0 ]] || builtin zle .redisplay
} 2>/dev/null
# Whether the line has a sign of several characters.
__tethra_l_signs() {
  [[ $BUFFER == *[^$'\n\t'\ -~]* ]] || return
  # Where characters are bytes, the ones below are none.
  local text=$'\xc3\xa9'
  # A joiner, the emoji selector, the letters of flags, the skin tones, and the
  # ones that make the flags of England, Scotland and Wales.
  (( ${#text} == 1 )) &&
    [[ $BUFFER == *[$'\xe2\x80\x8d\xef\xb8\x8f\xf0\x9f\x87\xa6'-$'\xf0\x9f\x87\xbf\xf0\x9f\x8f\xbb'-$'\xf0\x9f\x8f\xbf\xf3\xa0\x80\xa0'-$'\xf3\xa0\x81\xbf']* ]]
}
__tethra_l_report() {
  [[ ${CONTEXT-start} == (start|cont) ]] || return 0
  local REPLY text body=- behind=${POSTDISPLAY-}
  local -i __tethra_c_wide=0 vi=0
  # Of the function that calls this one.
  __tethra_l_on=$sign
  [[ $BUFFER == *[$'\n\t']* ]] && __tethra_l_on=1
  text=$'\xc3\xa9'
  (( ${#text} == 1 )) && __tethra_c_wide=1
  # Where characters are bytes, zsh and the app count them differently.
  if (( ${#BUFFER} <= 16384 )) && { (( __tethra_c_wide )) || [[ $BUFFER != *[^$'\n\t'\ -~]* ]] }; then
    [[ ${KEYMAP-} == (vicmd|visual|viopp) ]] && vi=1
    (( ${#behind} <= 1024 )) || behind=
    if __tethra_l_encode "$BUFFER"; then
      body="$CURSOR;$vi;$REPLY;"
      __tethra_l_encode "$behind" && body+=$REPLY
      body+=";$__tethra_l_number"
    fi
  fi
  __tethra_marks "7701;L;$body$__tethra_k"
  __tethra_write "$REPLY"
}
# $1 as __tethra_c_encode writes it, in REPLY. It may be long, and is sent at
# each key: this one takes no character out to look at it. Fails where there
# is a control character that is no line end and no tab.
__tethra_l_encode() {
  REPLY=${${${${1//\\/\\\\}//;/\\x3b}//$'\n'/\\x0a}//$'\t'/\\x09}
  [[ $REPLY != *[$'\0'-$'\x1f'$'\x7f']* ]] || return
  (( ! __tethra_c_wide )) || [[ $REPLY != *[$'\xc2\x80'-$'\xc2\x9f']* ]]
}
__tethra_l_edit() {
  builtin emulate -L zsh
  local -a at=("${(@s:;:)1}")
  [[ $1 == <0-999999>\;<0-999999>\;<0-999999>\;<0-999999999> ]] || return 0
  __tethra_l_number=$at[4]
  (( at[3] == ${#BUFFER} && at[1] <= at[2] && at[2] <= at[3] )) || return 0
  (( at[1] < at[2] )) && BUFFER=${BUFFER[1,at[1]]}${BUFFER[at[2]+1,-1]}
  CURSOR=$at[1]
}

# What only the shell knows about a line while it is typed: the names that
# would be no command, and what is in its history.
#
#   7701;U;<name>...    the names in the line that stand where a command begins,
#                       and the shell would not find one. Told when they are
#                       others than before, also when there are none any more
#   7701;S;<command>    the newest command of the history that goes on from the
#                       line, when it is another one than was told last. Empty:
#                       the newest part of a long history has none, and the rest
#                       is looked through when the app asks
#
#   ESC [ 7701 ~ <token>;s BEL                    look through the rest
#   ESC [ 7701 ~ <token>;h;<number>;<text> BEL    the commands that have <text>
#                       in them; h=1 at the prompt: ask me
#   7701;H;<number>;<0 or 1>[;<command>]...       the newest 300 of them, each
#                       once, the newest first. 1: there are more
#
# No command that begins with a blank is told: that is how a shell is asked to
# forget one. Texts are written as in an answer. A line that has been looked at
# is not looked at again, and nothing here starts a program.
typeset -g __tethra_w_line= __tethra_w_told= __tethra_h_for= __tethra_h_found= __tethra_h_told=
typeset -gA __tethra_w_names
typeset -ga __tethra_h_own
typeset -gi __tethra_w_slow=0 __tethra_h_part=0 __tethra_h_able=0
# Asked once: to ask whether there is a history reads all of it.
zmodload -F zsh/parameter +p:history 2>/dev/null && __tethra_h_able=1

# A new prompt: what was told is forgotten, and may be other by now.
__tethra_w_forget() {
  __tethra_w_line= __tethra_w_told= __tethra_h_for= __tethra_h_found= __tethra_h_told= __tethra_h_part=0
  __tethra_w_names=()
}
# The line is another one than before.
__tethra_w_look() {
  __tethra_w_line=$BUFFER
  [[ ${CONTEXT-start} == start ]] && (( ${#BUFFER} <= 1000 )) || return 0
  local REPLY wide=$'\xc3\xa9'
  local -i __tethra_c_wide=$(( ${#wide} == 1 ))
  # Where characters are bytes, nobody can say what a name is made of.
  (( __tethra_c_wide )) || [[ $BUFFER != *[^$'\n\t'\ -~]* ]] || return 0
  local -a marks
  __tethra_w_commands
  __tethra_h_suggest
  (( $#marks )) || return 0
  __tethra_marks $marks
  __tethra_write "$REPLY"
}

# Tells the names of the line that are no command. The line is read by the
# shell's own parser, and only as far as it is sure what its words are. What a
# command in front may have changed is not looked at: a name that it was given
# (`brew install x && x`), and all names behind one that can define some.
__tethra_w_commands() {
  local word runner= takes tells told=
  local -a words=("${(@z)BUFFER}") given
  local -i i command=1 first=1 changes=0
  for (( i = 1; i <= $#words; i++ )); do
    word=$words[i]
    case $word in
      (\;|\||\|\&|\&\&|\|\||\&|\&\|)
        [[ $word == \|(\&|) ]] || first=0
        (( first || ! changes )) || break
        command=1 runner=
        continue ;;
      (\<\<(-|)|\[\[|\(\(*|\#*) break ;;
      ([\<\>=]\(*) given+=("$word"); continue ;;
      ([0-9]#[\<\>]*|\&\>*) (( i++ )); continue ;;
    esac
    (( command )) || { given+=("$word"); continue }
    case $word in
      ((PATH|path|FPATH|fpath|HASH|hash|CDPATH|cdpath)(+|)=*) break ;;
      ([[:IDENT:]]##(\[*\]|)(+|)=*)
        if [[ $word == *=\( ]]; then
          while (( i < $#words )) && [[ $words[i] != \) ]]; do (( i++ )); done
        fi
        continue ;;
      (\(|\{|if|then|elif|else|while|until|do|\!|time) continue ;;
      (\)|\}|fi|done) command=0; continue ;;
      (for|select|repeat)
        # What it goes through are no commands, and those begin behind the `do`.
        while (( ++i <= $#words )) && [[ $words[i] != do || $words[i-1] != (\;|*\)\)) ]]; do :; done
        continue ;;
      (foreach|case|function|coproc|end|esac) break ;;
      (-*)
        if [[ -n $runner ]]; then
          # Options that take the next word, also as the last of several in one
          # (-Hu), and those with which no command is run. Of a long one nobody
          # can say whether it takes a word.
          takes=- tells=-
          case $runner in
            (sudo) takes=CDRTUghprtu tells=KVeilv ;;
            (doas) takes=Cu tells=L ;;
            (env) takes=CPSu ;;
            (exec) takes=a ;;
            (nice) takes=n ;;
            (command) tells=Vv ;;
          esac
          [[ $word == (--[^=]##|-[^-$takes]#[$tells]*) ]] && { given+=("$word"); command=0 }
          [[ $word == -[^-$takes]#[$takes] ]] && (( i++ ))
          continue
        fi ;;
    esac
    # It is being defined.
    [[ ${words[i+1]-} == \(\) ]] && break
    command=0
    # The last word may go on. Where it takes long to look for one, only those
    # are looked for that are complete.
    if (( i == $#words && __tethra_w_slow > 2 )) && [[ $BUFFER != *[[:space:]] ]]; then
      break
    fi
    if (( ! ${given[(Ie)$word]} )) && __tethra_w_unknown "$word" "$runner"; then
      __tethra_c_encode "$word"; told+=";$REPLY"
    fi
    case $word in
      (sudo|doas|env|nice|nohup|command|exec|noglob|nocorrect) runner=$word command=1 ;;
      (.|source|eval|alias|autoload|hash|rehash|enable|disable|zmodload|export|typeset|declare|unset) changes=1 ;;
      (*) (( ${+functions[$word]} || ${+aliases[$word]} )) && changes=1 ;;
    esac
    # A path can lead somewhere else once the directory is another one.
    first=0
  done
  [[ $told == "$__tethra_w_told" ]] || marks+=("7701;U${told:-;}$__tethra_k")
  __tethra_w_told=$told
}
# Whether the shell would not find the command $1, behind $2 (sudo and the
# like). Not for a word that is made into another one before it is looked for.
# A directory is no command, but to go there it may be enough to name it.
__tethra_w_unknown() {
  [[ $1 == [[:alnum:]_./,:@+-]## && $1 != [-@]* ]] || return 1
  [[ -z ${__tethra_w_names[$1]-} ]] || return $__tethra_w_names[$1]
  local dir
  if [[ $1 == */* ]]; then
    (( first )) && [[ -z $2 && ! -e $1 && ! -h $1 ]] || return 1
    # With an option it is looked for in other places as well.
    if [[ $1 != (.|..|)/* ]]; then
      for dir in $cdpath $path; do [[ -e $dir/$1 ]] && return 1; done
      dir=${1%%/*}
      [[ $dir == [[:IDENT:]]## && -e ${(P)dir-}/${1#*/} ]] && return 1
    fi
    return 0
  fi
  local -F SECONDS=0
  # Known, until it turns out otherwise.
  __tethra_w_names[$1]=1
  builtin whence -- "$1" >/dev/null && return 1
  (( SECONDS > 0.004 )) && (( __tethra_w_slow++ ))
  for dir in . $cdpath; do [[ -d $dir/$1 ]] && return 1; done
  [[ $1 == [[:IDENT:]]## && -d ${(P)1-} ]] && return 1
  # Behind sudo there is more to look through than the user has.
  for dir in /{usr/local/,usr/,}{s,}bin /opt/homebrew/{s,}bin; do [[ -e $dir/$1 ]] && return 1; done
  __tethra_w_names[$1]=0
}

# Tells the newest command of the history that goes on from the line.
__tethra_h_suggest() {
  # One letter begins too much, and a plugin that suggests knows more.
  [[ $BUFFER == [^[:space:]]?* && $BUFFER != *[$'\n\t']* && -z ${POSTDISPLAY-} ]] &&
    (( __tethra_h_able && ! ${+functions[_zsh_autosuggest_start]} )) || return 0
  # More of the same line: what was found for the beginning is the newest for
  # this as well, and where nothing was, nothing is.
  if [[ -n $__tethra_h_for && $BUFFER == "$__tethra_h_for"* ]]; then
    [[ -z $__tethra_h_found || $__tethra_h_found == "$BUFFER"?* ]] && return 0
  fi
  __tethra_h_find
}
# $1: look through all of it, however long that takes.
__tethra_h_find() {
  local found= line
  local pattern="${(b)BUFFER}?*" hidden=$'*[\x01-\x1f\x7f]*'
  local -i size=$(( HISTCMD < HISTSIZE ? HISTCMD : HISTSIZE ))
  __tethra_h_for=$BUFFER __tethra_h_part=0
  if [[ -n ${1-} ]] || (( size <= 15000 )); then
    found=${history[(r)$~pattern]-}
    # One of several lines cannot be suggested, nor one that nobody could read.
    [[ $found == $~hidden || ${#found} -gt 1000 ]] &&
      found=${${(@)${(@)history[(R)$~pattern]}:#$~hidden}[(r)?(#c1,1000)]-}
  else
    # To go through 100,000 of them takes as long as several keys may.
    local -i at=$HISTCMD to=$(( HISTCMD - 600 ))
    while (( --at > to )); do
      line=${history[$at]-}
      [[ $line == $~pattern && $line != $~hidden && ${#line} -le 1000 ]] && { found=$line; break }
    done
    [[ -n $found ]] || __tethra_h_part=1
  fi
  __tethra_h_found=$found
  if (( __tethra_h_part )); then
    marks+=("7701;S;$__tethra_k")
  elif [[ -n $found && $found != "$__tethra_h_told" ]] && __tethra_l_encode "$found"; then
    __tethra_h_told=$found
    marks+=("7701;S;$REPLY$__tethra_k")
  fi
}
# The app asks for the rest of a long history.
__tethra_h_further() {
  builtin emulate -L zsh
  builtin setopt extended_glob no_all_export no_err_exit no_err_return no_xtrace
  local REPLY wide=$'\xc3\xa9'
  local -i __tethra_c_wide=$(( ${#wide} == 1 ))
  local -a marks
  (( __tethra_h_part )) && [[ $BUFFER == "$__tethra_h_for"* && $BUFFER != *[$'\n\t']* ]] || return 0
  __tethra_h_find all
  (( $#marks )) || return 0
  __tethra_marks $marks
  __tethra_write "$REPLY"
}

# The newest $1 commands of the history in `reply`, each once.
__tethra_h_newest() {
  local -a keys=(${(k)history})
  local -A seen
  local key line
  reply=()
  for key in $keys; do
    line=$history[$key]
    [[ $line == [^[:blank:]]* ]] && (( ! ${+seen[$line]} )) || continue
    seen[$line]=1
    reply+=("$line")
    (( $#reply < $1 )) || break
  done
}
# Answers for the list: $1 is the number of the question and the text.
__tethra_h_list() {
  builtin emulate -L zsh
  builtin setopt extended_glob no_all_export no_err_exit no_err_return no_xtrace
  local REPLY line body text=${1#*;} wide=$'\xc3\xa9'
  local -i __tethra_c_wide=$(( ${#wide} == 1 )) sent=0 more=0
  local -a reply
  [[ $1 == <0-999999999>\;* ]] && (( __tethra_h_able )) || return 0
  if [[ -z $text ]]; then
    __tethra_h_newest 302
  else
    text=${(g::)text}
    # Small letters stand for capital ones as well, as in the app's list.
    [[ $text == "${(L)text}" ]] && text="(#l)*${(b)text}*" || text="*${(b)text}*"
    reply=("${(@u)${(@)history[(R)$~text]}}")
  fi
  for line in "$reply[@]"; do
    [[ $line == [^[:blank:]]* ]] && (( ${#line} <= 4000 )) && __tethra_l_encode "$line" || continue
    (( sent++ < 300 && ${#body} + ${#REPLY} < 32768 )) || { more=1; break }
    body+=";$REPLY"
  done
  __tethra_marks "7701;H;${1%%;*};$more$body$__tethra_k"
  __tethra_write "$REPLY"
}
# What has just been run here, the latest first.
__tethra_h_note() {
  [[ -n $__tethra_k && $1 == [^[:space:]]* ]] && (( ${#1} <= 1000 )) || return 0
  __tethra_h_own=("$1" "${(@)__tethra_h_own:#"${(b)1}"}")
  (( ${#__tethra_h_own} <= 300 )) || __tethra_h_own[301,-1]=()
}

if [[ -n $__tethra_op_token && -o zle ]]; then
  __tethra_e_open
  # The paste widget that comes with zsh, which oh-my-zsh turns on, waits for a
  # key after each paste to show the text inverted until then, and the app would
  # be told nothing of the line. It does not where colours are set and none for
  # that. This one is what zsh uses without a setting.
  [[ -n ${zle_highlight-} ]] || zle_highlight=(region:standout)
  builtin zle -N __tethra_op
  builtin zle -C __tethra_c_put complete-word __tethra_c_only
  builtin zle -C __tethra_c_put_prefix expand-or-complete-prefix __tethra_c_only
  () {
    builtin emulate -L zsh
    local keymap
    for keymap in main emacs viins vicmd; do
      builtin bindkey -M $keymap '\e[7701~' __tethra_op
    done
  }
fi

typeset -ga precmd_functions preexec_functions
precmd_functions=(__tethra_precmd ${precmd_functions:#(__tethra_precmd|__tethra_prompt)} __tethra_prompt)
preexec_functions=(__tethra_preexec ${preexec_functions:#__tethra_preexec})
# zsh before 5.3 has no such function; the prompt's own mark has to do there.
[[ -o zle ]] && autoload -Uz add-zle-hook-widget 2>/dev/null &&
  add-zle-hook-widget line-init __tethra_line_init 2>/dev/null &&
  [[ -n $__tethra_op_token ]] && {
    # The function that calls several widgets one after the other costs more
    # than ours, at each key. It takes over a widget that is there before it.
    if builtin zle -l zle-line-pre-redraw; then
      add-zle-hook-widget line-pre-redraw __tethra_l_redraw 2>/dev/null
    else
      builtin zle -N zle-line-pre-redraw __tethra_l_redraw
    fi
    add-zle-hook-widget line-finish __tethra_l_finish 2>/dev/null
  } && __tethra_l_able=1

# Keys that edit a line. zsh does not know what a terminal sends for Option with
# an arrow to the side or with Delete, and Delete alone only where a file of the
# system has told it. It types the end of that, ";3D", and with the keys of vi it
# leaves the insert mode, where the letters typed next are commands. The app has
# two keys that no terminal has:
#
#   ESC [ 7702 ~   does again what was undone
#   ESC [ 7703 ~   deletes the word in front of the cursor
#
# A key that the user's files have bound stays theirs.
[[ -o zle ]] && () {
  builtin emulate -L zsh
  local keymap key widget
  local -a keymaps keys bound
  keymaps=(main emacs viins vicmd)
  keys=(
    '^[[1;3D' backward-word '^[[1;3C' forward-word
    '^[[3~' delete-char '^[[3;3~' kill-word '^[[7703~' backward-kill-word
    '^_' undo '^[[7702~' redo
  )
  # Asked in one subshell for all of them: each costs the first prompt time.
  bound=("${(@f)$(
    for keymap in $keymaps; do
      for key widget in $keys; do builtin bindkey -M $keymap $key; done
    done
    builtin bindkey -M viins '^[[Z'
  )}")
  for keymap in $keymaps; do
    for key widget in $keys; do
      [[ $bound[1] == *(undefined-key|self-insert) ]] && builtin bindkey -M $keymap $key $widget
      shift bound
    done
  done
  # Shift+Tab, which does nothing with the other keys, leaves it as well.
  [[ $bound[1] == *undefined-key ]] && builtin bindkey -M viins '^[[Z' reverse-menu-complete
} 2>/dev/null
:
