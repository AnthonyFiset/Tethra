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
# the parts about completion, about the Escape key and about lines below.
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
  local -a marks
  marks=("133;A;v=2;sh=zsh;bp=${+zle_bracketed_paste}$__tethra_k")
  if [[ -n $__tethra_op_token ]]; then
    __tethra_can
    marks+=("$REPLY")
    # An answer was about the line before. And where this one goes on, as it
    # does when a widget runs these functions, the app is told of it again.
    __tethra_c_sent=()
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
  REPLY="7701;I;v=1;s=zsh;sv=$ZSH_VERSION;c=$able;$REPLY;l=$__tethra_l_able$__tethra_k"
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
  __tethra_l_on=0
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
    [[ $char == $'\a' ]] && return $(( count > 64 ))
    (( count < 64 )) && REPLY+=$char
  done
  return 1
}

# The widget behind the sequence. The completion runs with the options of the
# user, as on Tab; the ones turned off here would print or export the token.
__tethra_op() {
  builtin setopt local_options local_traps no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  local REPLY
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
      __tethra_c_answer
    }
  elif [[ "$REPLY" == "$__tethra_op_token;p;"* ]]; then
    if __tethra_c_choose "${REPLY#"$__tethra_op_token;p;"}"; then
      builtin zle .auto-suffix-retain
      BUFFER=$__tethra_c_line0
      CURSOR=$__tethra_c_cursor0
      builtin zle $__tethra_c_put
    fi
    __tethra_c_answer
  elif [[ "$REPLY" == "$__tethra_op_token;e;"* ]]; then
    __tethra_l_edit "${REPLY#"$__tethra_op_token;e;"}"
    # zsh draws the line next, and tells it, also a single one.
    __tethra_l_on=1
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
  typeset -ga __tethra_c_groups __tethra_c_sent
  typeset -gA __tethra_c_about
  __tethra_c_word=() __tethra_c_show=() __tethra_c_text=() __tethra_c_call=()
  __tethra_c_opts=() __tethra_c_same=() __tethra_c_quote=() __tethra_c_tag=() __tethra_c_in=() __tethra_c_dir=()
  __tethra_c_sent=() __tethra_c_about=()
  # There before anything is added.
  __tethra_c_groups=(',, default')
  typeset -g __tethra_c_line=
  typeset -gi __tethra_c_cursor=0 __tethra_c_total=0 __tethra_c_start=-1 __tethra_c_tail=0
  typeset -gi __tethra_c_blank=0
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
  compstate[list]=
  compstate[insert]=
  (( ${#compstate[unambiguous]} >= ${#PREFIX} )) &&
    compstate[insert]=unambiguous compstate[pattern_insert]=unambiguous
  return $1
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
  local __tethra_group __tethra_dir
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

# The first 200 matches in the order of the shell's own list, as numbers, in
# __tethra_c_sent. One that was added twice is there once.
__tethra_c_sort() {
  local group kind id key
  local -a texts plain keys bare sorted
  local -A seen
  local -i i n from to nth
  for group in "$__tethra_c_groups[@]"; do
    kind=${group%% *} seen=() texts=() plain=() keys=() bare=()
    for (( i = 1; i <= ${#__tethra_c_in}; i++ )); do
      [[ "$__tethra_c_in[i]" == "$group" ]] || continue
      from=${__tethra_c_call[(ie)$i]} to=${__tethra_c_call[(Ie)$i]}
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
    # zsh drops a match that puts the same on the line as another one: a name
    # that is a command and a builtin is there once. In a sorted group it looks
    # at the one before, and what the list says about them does not count.
    id=$__tethra_c_word[i]
    [[ $__tethra_c_quote[$__tethra_c_call[i]] == 1* ]] || id=${(q)id}
    id="$__tethra_c_same[$__tethra_c_call[i]] $id"
    if [[ $kind != *,2,* ]]; then
      (( ${+seen[$id]} )) && continue
      [[ $kind == *,1,* || $#sorted -gt 0 ]] && seen=()
      seen[$id]=1
    fi
    __tethra_c_sent+=($i)
  done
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
  (( __tethra_c_total > 1 )) && __tethra_c_sort
  __tethra_c_bytes "$body"; size=$REPLY
  local -i sent=0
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
    __tethra_c_encode "${__tethra_c_tag[call][1,64]}"; item+=";$REPLY"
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

# The line itself, while it has more than one line, or a tab. One line without
# a tab can be read off the terminal. Of several, it cannot be told from there
# which rows are theirs and which belong to a list that was drawn under them.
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
typeset -gi __tethra_l_able=0 __tethra_l_on=0 __tethra_l_number=0

# Before each time that zsh draws the line. Nearly always there is nothing to
# say, so nothing comes before that is found out, and it is one command: a trap
# for every command of the user's runs for it at each key. Whoever has xtrace on
# is not to see it either.
__tethra_l_redraw() {
  [[ $BUFFER != *[$'\n\t']* && $__tethra_l_on == 0 ]] || __tethra_l_report
} 2>/dev/null
__tethra_l_report() {
  builtin emulate -L zsh
  builtin setopt extended_glob no_all_export no_err_exit no_err_return no_xtrace
  builtin trap - DEBUG ZERR
  [[ ${CONTEXT-start} == (start|cont) ]] || return 0
  local REPLY text body=- behind=${POSTDISPLAY-}
  local -i __tethra_c_wide=0 vi=0
  __tethra_l_on=0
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

if [[ -n $__tethra_op_token && -o zle ]]; then
  __tethra_e_open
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
  } && __tethra_l_able=1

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
