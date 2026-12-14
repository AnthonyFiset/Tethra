#!/usr/bin/env bash
# SSH hosts for testing, on this Mac and without Docker: the system's own sshd,
# run as you, on two ports of 127.0.0.1. Behind the first the login shell is
# zsh, behind the second bash; tmux is the one you have installed.
#
#   scripts/host-rig.sh up           start it, and say how to reach it
#   scripts/host-rig.sh env          say it again as shell variables:
#                                    eval "$(scripts/host-rig.sh env)"
#   scripts/host-rig.sh status       each rig there is, with its ports, its
#                                    connections and its tmux sessions
#   scripts/host-rig.sh drop [PID]   cut every connection, or the one that PID
#                                    serves, without a goodbye: what a client
#                                    sees of a host that goes down
#   scripts/host-rig.sh down         stop it with all that was started in it,
#                                    and delete its directory
#
# The host is your own Mac, so the rig is kept apart from what is yours:
#   - It listens on 127.0.0.1 only, and lets in one key, made for it.
#   - Its sessions have HOME, TMPDIR and TMUX_TMPDIR in the rig's directory.
#     They do not read your dotfiles, and "tmux -L tethra" is another server
#     there than the one your own Tethra uses, and one for each port. `up` asks
#     through both ports whether that is so, and takes the rig down again when
#     it is not.
#   - sshd is kept out of ~/.ssh: see write_config.
#   - Nothing is ended by name. `down` ends what came from this rig's sshd and
#     from the tmux servers in its directory. A program that has cut itself
#     loose from both, but still works in the directory, is only named.
# What this does not cover: a program that asks the system where your home is,
# and not $HOME, gets your real one. ssh is such a program: do not run it in
# the rig.
set -euo pipefail

# Paths are measured in bytes and the output of programs is taken apart,
# whatever the language of the caller is.
export LC_ALL=C
# Where Homebrew puts tmux, for a caller with a short PATH.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SSHD=/usr/sbin/sshd
SFTP_SERVER=/usr/libexec/sftp-server
LSOF=/usr/sbin/lsof
# What tells a rig's directory from any other. `down` deletes no directory
# without it. It holds the number of the last call of `up` or `down`.
MARKER=.tethra-host-rig
# The path of a Unix socket has 104 bytes on macOS, a closing zero included.
SOCKET_PATH_LIMIT=103
# How many pairs of ports `up` tries.
PORT_PAIRS=5

say() { echo "host-rig: $*"; }

die() {
  say "$1" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
usage: scripts/host-rig.sh up | env | status | drop [PID] | down
                           [--dir DIR] [--port N]

  up            start an SSH host on this Mac (127.0.0.1 only) with zsh behind
                its first port and bash behind its second
  env           print how to reach it, as shell variables to eval
  status        list the rigs, with their ports, connections and tmux sessions
  drop [PID]    cut every connection, or the one PID serves (see status)
  down          stop it with all that was started in it, delete its directory

  --dir DIR     the rig's directory (also TETHRA_RIG_DIR); without it every
                checkout has its own in $TMPDIR
  --port N      the first pair of ports to try is N and N+1 (also
                TETHRA_RIG_FIRST_PORT); without it every checkout has its own.
                A pair that is taken is passed over: ask env for the ports.
USAGE
}

usage_error() {
  {
    say "$1"
    echo
    usage
  } >&2
  exit 2
}

# ----------------------------------------------------------------- processes

# The rig's sshd; fails when it is not running. The number in the file may
# belong to anybody by now, so it counts only for a process that was started
# with this rig's configuration.
listener() {
  local pid command
  pid="$(cat "$dir/sshd.pid" 2>/dev/null)" || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  command="$(ps -ww -o command= -p "$pid" 2>/dev/null)" || return 1
  [[ "$command" == *"$SSHD -D -e -f $dir/etc/sshd_config"* ]] || return 1
  echo "$pid"
}

# The sshd processes with a connection to one of the rig's ports. There are two
# for each connection, and the first started the second.
connection_servers() {
  local ports=() port
  for port in "$(known TETHRA_RIG_PORT)" "$(known TETHRA_RIG_BASH_PORT)"; do
    [[ -z "$port" ]] || ports+=("-iTCP@127.0.0.1:$port")
  done
  [[ ${#ports[@]} -gt 0 ]] || return 0
  # -a joins what differs (this user, and these ports); the ports are "or".
  "$LSOF" -nP -a -u "$(id -u)" "${ports[@]}" -Fpcn 2>/dev/null |
    awk -v zsh="n127.0.0.1:$(known TETHRA_RIG_PORT)->" -v bash="n127.0.0.1:$(known TETHRA_RIG_BASH_PORT)->" '
      /^p/ { pid = substr($0, 2); sshd = 0 }
      /^c/ { sshd = /^csshd/ }
      /^n/ && sshd && (index($0, zsh) == 1 || index($0, bash) == 1) && !seen[pid]++ { print pid }
    ' || true
}

# One process per connection of this rig: of each two, the first. It outlives
# the sshd that let it in, and has no parent of its own then. One with any other
# parent belongs to a rig that has these ports now.
connections() {
  local servers parent
  servers="$(connection_servers)"
  [[ -n "$servers" ]] || return 0
  parent="$(listener)" || parent=1
  ps -axo pid=,ppid= | awk -v list="$(tr '\n' ' ' <<<"$servers")" -v parent="$parent" '
    BEGIN { n = split(list, pids, " "); for (i = 1; i <= n; i++) serves[pids[i]] = 1 }
    serves[$1] && $2 == parent { print $1 }
  '
}

# What sshd started for each session, as far as it is still there. Every
# session leaves a file with its number (see write_session). A process that is
# younger than the file was given the number later and is none of ours.
session_programs() {
  local file pid started written
  for file in "$dir"/sessions/*; do
    pid="${file##*/}"
    kill -0 "$pid" 2>/dev/null || continue
    started="$(ps -o lstart= -p "$pid" 2>/dev/null)" || continue
    started="$(date -j -f '%a %b %d %T %Y' "$started" +%s 2>/dev/null)" || continue
    written="$(stat -f %m "$file" 2>/dev/null)" || continue
    [[ "$started" =~ ^[0-9]+$ && "$written" =~ ^[0-9]+$ ]] || continue
    [[ "$started" -gt "$written" ]] || echo "$pid"
  done
}

# The sockets of the tmux servers in the rig, the app's and any other.
tmux_sockets() {
  local socket
  for socket in "$dir"/{zsh,bash}/tmux-"$(id -u)"/*; do
    [[ ! -S "$socket" ]] || echo "$socket"
  done
}

# The servers behind those sockets: what is in their panes came from them. The
# system is asked, because a server that hangs would never answer.
tmux_servers() {
  "$LSOF" -nP -a -u "$(id -u)" -U -Fpn 2>/dev/null |
    awk -v zsh="n$dir/zsh/tmux-" -v bash="n$dir/bash/tmux-" '
      /^p/ { pid = substr($0, 2) }
      /^n/ && (index($0, zsh) == 1 || index($0, bash) == 1) && !seen[pid]++ { print pid }
    ' || true
}

# The names of the sessions behind one of those sockets. Fails when the server
# does not answer within three seconds.
tmux_sessions() {
  local client tries said="$dir/tmux-said.$$"
  # Not into a pipe: a client hands its output on to the server, and so the
  # pipe of one that is waiting in vain would stay open after its end.
  tmux -S "$1" list-sessions -F '#{session_name}' >"$said" 2>/dev/null &
  client=$!
  for ((tries = 0; tries < 60; tries++)); do
    kill -0 "$client" 2>/dev/null || break
    sleep 0.05
  done
  if kill -KILL "$client" 2>/dev/null; then
    wait "$client" 2>/dev/null || true
    rm -f "$said"
    return 1
  fi
  cat "$said"
  rm -f "$said"
}

# The given processes and all that came from them, one "number start-time" per
# line. The start time tells such a process from a later one with its number.
families() {
  [[ $# -gt 0 ]] || return 0
  ps -axo pid=,ppid=,lstart= | awk -v roots="$*" '
    { pid = $1; parent[pid] = $2; $1 = $2 = ""; sub(/^ +/, ""); start[pid] = $0; all[++n] = pid }
    END {
      count = split(roots, queue, " ")
      for (i = 1; i <= count; i++) {
        pid = queue[i]
        if (!(pid in start) || done[pid]++) continue
        print pid, start[pid]
        for (j = 1; j <= n; j++) if (parent[all[j]] == pid) queue[++count] = all[j]
      }
    }'
}

# Of the lines of `families`, those whose process is still there.
still_there() {
  local list
  list="$(cat)"
  [[ -n "$list" ]] || return 0
  { ps -axo pid=,lstart=; echo; echo "$list"; } | awk '
    !asked && NF == 0 { asked = 1; next }
    { $1 = $1 }
    !asked { now[$0] = 1; next }
    $0 in now'
}

# Holds the given processes still, with all that came from them, and prints them
# as `families` does. What is held still starts nothing, so the list is complete
# when a look finds nothing that was not there before.
hold_still() {
  local found held="" looks
  found="$(families "$@")"
  for ((looks = 0; looks < 20; looks++)); do
    [[ "$found" != "$held" ]] || break
    held="$found"
    signal STOP <<<"$held"
    found="$(families $(cut -d' ' -f1 <<<"$held"))"
  done
  echo "$found"
}

# Ends the processes in the lines of `families`: asks first, then insists.
# Fails when one is there after that.
end_processes() {
  local left tries
  left="$(still_there)"
  for ((tries = 0; tries < 50; tries++)); do
    [[ -n "$left" ]] || return 0
    case $tries in
      # What a shell gets when its terminal closes, and what ends a program
      # that has no terminal. A stopped one takes neither before it goes on.
      0) signal HUP TERM CONT <<<"$left" ;;
      25)
        left="$(hold_still $(cut -d' ' -f1 <<<"$left"))"
        signal KILL <<<"$left"
        ;;
    esac
    sleep 0.05
    # With what they have started since: a loop starts a program each time
    # around.
    left="$(families $(still_there <<<"$left" | cut -d' ' -f1))"
  done
  say "could not be ended:" >&2
  describe $(cut -d' ' -f1 <<<"$left") >&2
  return 1
}

# Sends each of the named signals to the processes in the lines of `families`.
signal() {
  local pids name
  pids="$(cut -d' ' -f1)"
  # One may end while the others are being told: that is no failure.
  for name in "$@"; do kill -s "$name" $pids 2>/dev/null || true; done
}

# One line for a person about each of these processes.
describe() {
  ps -ww -o pid=,command= -p "$(tr ' ' ',' <<<"$*")" | sed 's/^ */  /'
}

# Programs of this user that work in the rig's directory, this script and what
# it was called from left out.
working_there() {
  local at=$$ callers=""
  while [[ "$at" =~ ^[0-9]+$ && "$at" -gt 1 ]]; do
    callers+=" $at"
    at="$(ps -o ppid= -p "$at" 2>/dev/null | tr -d ' ')" || break
  done
  "$LSOF" -nP -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null |
    awk -v dir="n$dir/" -v callers="$callers" '
      BEGIN { n = split(callers, pids, " "); for (i = 1; i <= n; i++) caller[pids[i]] = 1 }
      /^p/ { pid = substr($0, 2) }
      /^n/ && index($0 "/", dir) == 1 && !caller[pid] { print pid }
    ' || true
}

# -------------------------------------------------------------------- a rig

is_rig() {
  [[ -d "$dir" && ! -L "$dir" && -O "$dir" && -f "$dir/$MARKER" ]] || return 1
  need_ps
}

# In a sandbox ps does not run. A rig that is up would pass for one that is down,
# and `down` would delete its directory and leave its sshd.
# A signal to this process group can end ps before it answers. That is not a
# sandbox. ps is started in a session of its own, where that signal does not
# arrive, and asked again if one still does. A ps that runs and fails is a
# sandbox.
need_ps() {
  local attempt status=1
  for attempt in 1 2 3 4 5 6 7 8; do
    status=0
    if command -v perl >/dev/null 2>&1; then
      perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or exit 127' \
        ps -o pid= -p $$ >/dev/null 2>&1 || status=$?
    else
      ps -o pid= -p $$ >/dev/null 2>&1 || status=$?
    fi
    [[ $status -eq 0 ]] && return 0
    # 128+n is the signal. Anything else means ps ran and refused.
    if (( status <= 128 )); then
      break
    fi
    sleep 0.02
  done
  if (( status > 128 )); then
    exit "$status"
  fi
  die "ps does not run here, and without it nothing can be said of a rig: is this a sandbox?"
}

# Whether another call is still at work on this rig. The number that it has left
# may belong to anybody by now.
in_other_hands() {
  local pid call='host-rig\.sh .*(up|down)'
  pid="$(cat "$dir/$MARKER" 2>/dev/null)" && [[ "$pid" =~ ^[0-9]+$ && "$pid" -ne $$ ]] || return 1
  [[ "$(ps -ww -o command= -p "$pid" 2>/dev/null)" =~ $call ]]
}

# The value of one of the variables that describe the rig, or nothing.
known() { [[ ! -f "$dir/env" ]] || sed -n "s/^export $1='\\(.*\\)'\$/\\1/p" "$dir/env"; }

# Ends everything that came from the rig and deletes its directory.
take_down() {
  local listeners pid programs strays looks ended=0
  # It would end itself halfway.
  [[ "${HOME-}" != "$dir/home" ]] || die "this is a session of the rig: call it outside of $dir"
  # Another Ctrl-C would leave the rest of it, and less to find that by.
  trap '' INT TERM HUP
  { echo $$ >"$dir/$MARKER"; } 2>/dev/null || true
  # Programs started from here would otherwise count as working in the rig.
  cd /
  # With the one that `up` itself has started: it may not have written its number
  # down yet.
  listeners="$(jobs -p) $(listener || true)"
  programs="$(hold_still $listeners $(connections) $(session_programs) $(tmux_servers))"
  for pid in $listeners; do
    kill -KILL "$pid" 2>/dev/null || true
    # When it was started from here, bash would report its end otherwise.
    wait "$pid" 2>/dev/null || true
  done
  end_processes <<<"$programs" || ended=1
  # One may have been started while its parent was being ended, and end in a
  # moment as well.
  for ((looks = 0; looks < 4; looks++)); do
    strays="$(working_there)"
    [[ -n "$strays" ]] || break
    sleep 0.25
  done
  if ! rm -rf -- "$dir"; then
    say "could not delete $dir" >&2
    ended=1
  fi
  if [[ -n "$strays" ]]; then
    # It may be a shell that somebody has open there.
    say "still running in the rig's directory, not stopped:" >&2
    describe $strays >&2
    ended=1
  fi
  return $ended
}

# ----------------------------------------------------------------------- up

# From 50 to 949, always the same for a checkout: it keeps the rigs of two
# checkouts apart.
checkout_slot() {
  local digest
  digest="$(printf '%s' "$ROOT" | shasum -a 256)"
  echo $((16#${digest:0:8} % 900 + 50))
}

write_home() {
  # Prompts without the name of this account or this Mac, for pictures. A
  # history would carry over from one test to the next.
  cat >"$dir/home/.zshrc" <<'EOF'
unset HISTFILE
PROMPT='rig@rig %1~ %# '
EOF
  cat >"$dir/home/.bashrc" <<'EOF'
unset HISTFILE
PS1='rig@rig:\w\$ '
EOF
  echo '. "$HOME/.bashrc"' >"$dir/home/.bash_profile"
}

# The command that sshd runs for every session, whatever the client asks for.
# Without it sshd starts all of them in the real home, with a TMPDIR of its own
# choosing and, for a command, with the shell of this account.
write_session() {
  cat >"$dir/bin/session" <<EOF
# /tmp loses its empty directories after some days. tmux takes the one in /tmp
# when its own is not there, and that is yours.
mkdir -p "$dir"/{sessions,tmp,zsh,bash}
: >"$dir/sessions/\$\$"
case "\${SSH_CONNECTION##* }" in
  $1) SHELL=/bin/zsh ;;
  $2) SHELL=/bin/bash ;;
  *) echo "this rig has no shell behind port \${SSH_CONNECTION##* }" >&2; exit 1 ;;
esac
# Two tmux servers: one gives every pane the shell it was itself started with.
export TMUX_TMPDIR="$dir/\${SHELL##*/}"
export SHELL TETHRA_RIG=1 HOME="$dir/home" TMPDIR="$dir/tmp"
export PATH="$(dirname "$(command -v tmux)"):/usr/bin:/bin:/usr/sbin:/sbin"
umask 022
cd "\$HOME" || exit 1
# As on a host that has no such script in the way. The bash that read this
# file is not a shell the person started, so its level does not count.
asked="\${SSH_ORIGINAL_COMMAND-}"
unset SSH_ORIGINAL_COMMAND MAIL SHLVL
if [[ -n "\$asked" ]]; then exec -a "\${SHELL##*/}" "\$SHELL" -c "\$asked"; fi
exec -a "-\${SHELL##*/}" "\$SHELL"
EOF
}

write_config() {
  cat >"$dir/etc/sshd_config" <<EOF
# Written by scripts/host-rig.sh.
ListenAddress 127.0.0.1:$1
ListenAddress 127.0.0.1:$2
PidFile $dir/sshd.pid
LogLevel VERBOSE

HostKey $dir/etc/host_ed25519
AuthorizedKeysFile $dir/etc/authorized_keys
AuthenticationMethods publickey
AllowUsers $(id -un)
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
# Do not ask who can write to the directories above the key: \$TMPDIR may be
# inside /tmp. The rig's own directory is open to its owner alone.
StrictModes no

# With the key file above, this is all that sshd would read in ~/.ssh, run
# from there or put there. The last is the sockets of forwarded agents, which
# it makes in ~/.ssh/agent.
PermitUserEnvironment no
PermitUserRC no
AllowAgentForwarding no

# sshd starts the command with the shell of this account, and that shell must
# not read the start-up files in the real home. The file is read and never run:
# see stay_whole.
SetEnv HOME=$dir/home
ForceCommand /bin/bash $dir/bin/session
AcceptEnv LANG LC_*
Subsystem sftp $SFTP_SERVER

# sshd shuts out an address for a while after broken connections, and all
# connections come from the same one here.
PerSourcePenalties no
MaxStartups 100:30:200
MaxSessions 64
UseDNS no
X11Forwarding no
PrintMotd no
PrintLastLog no
EOF
}

write_env() {
  local fingerprint
  fingerprint="$(ssh-keygen -lf "$dir/etc/host_ed25519.pub" | cut -d' ' -f2)"
  cat >"$dir/env" <<EOF
export TETHRA_RIG_DIR='$dir'
export TETHRA_RIG_PORT='$1'
export TETHRA_RIG_BASH_PORT='$2'
export TETHRA_RIG_USER='$(id -un)'
export TETHRA_RIG_KEY='$dir/etc/client_ed25519'
export TETHRA_RIG_FINGERPRINT='$fingerprint'
EOF
}

# Whether something takes connections on this port. sshd itself would not
# always say so: it can share a port with a server that listens on every
# address, and take that server's local connections.
is_taken() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Starts sshd on these two ports. Fails when one of them went to somebody else
# in the meantime; anything else that goes wrong ends the script.
start_listener() {
  local pid tries bound
  write_session "$1" "$2"
  write_config "$1" "$2"
  # Known from here on, so that connections are found whatever happens next.
  write_env "$1" "$2"
  rm -f "$dir/sshd.pid"
  "$SSHD" -D -e -f "$dir/etc/sshd_config" </dev/null >"$dir/sshd.log" 2>&1 &
  pid=$!
  # sshd writes its number down after it has tried both ports.
  for ((tries = 0; tries < 200; tries++)); do
    [[ ! -s "$dir/sshd.pid" ]] || break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.05
  done
  bound="$(grep -c '^Server listening on 127\.0\.0\.1 port ' "$dir/sshd.log" || true)"
  if [[ "$bound" -eq 2 && -s "$dir/sshd.pid" ]]; then return 0; fi
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  grep -q 'Address already in use' "$dir/sshd.log" && return 1
  sed 's/^/  /' "$dir/sshd.log" >&2
  die "sshd did not start: see above"
}

# Runs a command behind one of the ports, with a client that looks at nothing
# of yours either.
ask_rig() {
  /usr/bin/ssh -n -F /dev/null -i "$dir/etc/client_ed25519" \
    -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o UserKnownHostsFile="$dir/etc/known_hosts" -o GlobalKnownHostsFile=/dev/null \
    -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o LogLevel=ERROR \
    -p "$1" 127.0.0.1 "$2"
}

# Tools act on what "tmux -L tethra" and $HOME are in the rig. If that were
# yours, they would act on yours.
check_sessions() {
  local port shell seen want
  for shell in zsh bash; do
    port="$1"
    [[ "$shell" == zsh ]] || port="$2"
    want="1 $shell /bin/$shell $dir/home $dir/home $dir/tmp $dir/$shell"
    seen="$(ask_rig "$port" 'echo "$TETHRA_RIG ${ZSH_VERSION:+zsh}${BASH_VERSION:+bash} $SHELL $HOME $PWD $TMPDIR $TMUX_TMPDIR"' 2>&1)" || true
    if [[ "$seen" != "$want" ]]; then
      sed 's/^/  /' "$dir/sshd.log" >&2
      die "a session behind port $port is not inside the rig.
  expected: $want
  it says:  $seen"
    fi
  done
}

# Every night macOS deletes the files in $TMPDIR that are three days old by their
# times. Reading one does not renew them, nor does it spoil what is set here;
# running one does. A rig may be up for longer, and without these nobody could
# use it or take it down. (Not those in sessions: their times say something.)
stay_whole() {
  find "$dir"/{"$MARKER",env,sshd.pid,bin,etc,home} -type f -exec touch -t 203712312359 {} +
}

up_is_done=0

up() {
  local first port try key at_work="another call is at work in $dir"
  if [[ -e "$dir" || -L "$dir" ]] && ! is_rig; then
    # An empty one may have been made for this.
    [[ -d "$dir" && ! -L "$dir" && -O "$dir" && -z "$(ls -A "$dir")" ]] ||
      die "$dir is not a rig, nor an empty directory of yours: choose another with --dir"
  fi
  # Both sshd and the shells read this path in files where a space or a quote
  # means something.
  [[ "$dir" =~ ^[A-Za-z0-9/._+-]+$ ]] ||
    die "the path of a rig may have only letters, digits and / . _ + - in it: $dir"
  [[ $((${#dir} + ${#TMUX_SOCKET})) -le $SOCKET_PATH_LIMIT ]] ||
    die "$dir is too long for a tmux socket in it, by $((${#dir} + ${#TMUX_SOCKET} - SOCKET_PATH_LIMIT)) bytes: set TMPDIR to a shorter one, or use --dir"
  [[ "$(uname -s)" == Darwin ]] || die "this uses the sshd of macOS; elsewhere there is scripts/qa-terminal.sh, with Docker"
  [[ "$(id -u)" -ne 0 ]] || die "run it as yourself: an sshd of root could let in every account"
  need_ps
  command -v tmux >/dev/null || die "tmux is not installed: brew install tmux"

  if is_rig; then
    ! in_other_hands || die "$at_work"
    if listener >/dev/null; then
      say "already up in $dir"
      print_how_to_reach_it
      return
    fi
    take_down || true
  fi

  umask 077
  mkdir -p "$dir"
  chmod 700 "$dir"
  # Fails when there is one by now: of two calls, one goes on.
  (set -o noclobber && echo $$ >"$dir/$MARKER") || die "$at_work"
  # From here on a failure, and a Ctrl-C, takes away what there is of it.
  trap '[[ $up_is_done -eq 1 ]] || take_down || true' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  mkdir "$dir"/{bin,etc,home,sessions,tmp,zsh,bash}
  write_home
  ssh-keygen -q -t ed25519 -N '' -C 'tethra host rig' -f "$dir/etc/host_ed25519"
  ssh-keygen -q -t ed25519 -N '' -C 'tethra host rig client' -f "$dir/etc/client_ed25519"
  cp "$dir/etc/client_ed25519.pub" "$dir/etc/authorized_keys"
  key="$(cut -d' ' -f1,2 "$dir/etc/host_ed25519.pub")"

  first="${first_port:-$((17000 + 2 * $(checkout_slot)))}"
  for ((try = 0; try < PORT_PAIRS; try++)); do
    port=$((first + 2 * try))
    ! is_taken "$port" && ! is_taken $((port + 1)) || continue
    start_listener "$port" $((port + 1)) || continue
    printf "[127.0.0.1]:%s $key\n" "$port" $((port + 1)) >"$dir/etc/known_hosts"
    check_sessions "$port" $((port + 1))
    stay_whole
    up_is_done=1
    break
  done
  [[ $up_is_done -eq 1 ]] ||
    die "no two free ports from $first to $((first + 2 * PORT_PAIRS - 1)): choose others with --port"
  say "up in $dir"
  print_how_to_reach_it
}

print_how_to_reach_it() {
  cat <<EOF
  zsh        127.0.0.1 port $(known TETHRA_RIG_PORT)
  bash       127.0.0.1 port $(known TETHRA_RIG_BASH_PORT)
  user       $(known TETHRA_RIG_USER)
  key        $(known TETHRA_RIG_KEY)
  host key   $(known TETHRA_RIG_FINGERPRINT)
To stop it:  scripts/host-rig.sh down --dir $dir
EOF
}

# ------------------------------------------------------------ other commands

need_rig() { is_rig && listener >/dev/null || die "no rig is up in $dir: scripts/host-rig.sh up"; }

print_status() {
  local list socket shell
  if ! listener >/dev/null; then
    echo "$dir: down, but not cleaned up: scripts/host-rig.sh down --dir $dir"
    return 1
  fi
  echo "$dir: up"
  echo "  zsh on 127.0.0.1:$(known TETHRA_RIG_PORT), bash on 127.0.0.1:$(known TETHRA_RIG_BASH_PORT)"
  list="$(connections | paste -sd, - | sed 's/,/, /g')"
  echo "  connections: $(tr ',' '\n' <<<"$list" | grep -c . || true)${list:+ ($list)}"
  while read -r socket; do
    list="$(tmux_sessions "$socket" | paste -sd, - | sed 's/,/, /g')" || list="does not answer"
    shell="${socket#"$dir/"}"
    [[ -z "$list" ]] || echo "  tmux -L ${socket##*/} behind ${shell%%/*}: $list"
  done < <(tmux_sockets)
}

status() {
  local up=0 candidates=("$dir") base
  # Without a directory given: every rig that is where they are by default, and
  # what is left of those that the tests in scripts/qa-rig.sh have started.
  base="$(dirname "$dir")"
  [[ $dir_given -eq 1 ]] || candidates=("$base"/* "$base"/hr-*/*)
  for dir in "${candidates[@]}"; do
    if is_rig && print_status; then up=1; fi
  done
  [[ $up -eq 1 ]] && return
  echo "no rig is up" >&2
  return 1
}

drop() {
  local servers chosen
  need_rig
  chosen="$(connections)"
  if [[ -n "$operand" ]]; then
    grep -qx "$operand" <<<"$chosen" || die "process $operand serves no connection of this rig: see status"
    chosen="$operand"
  fi
  # Both of each two, and not what they started: that learns of it as it would
  # on any host. The second goes first, because it is the one that talks to the
  # client, and must not see the first one go.
  servers="$(families $chosen | cut -d' ' -f1 | grep -Fx "$(connection_servers)" | tail -r)" || true
  if [[ -z "$servers" ]]; then
    say "there is no connection"
    return
  fi
  # One may have ended by itself in the meantime.
  kill -KILL $servers 2>/dev/null || true
  say "cut" $chosen
}

down() {
  local tries
  if [[ ! -e "$dir" && ! -L "$dir" ]]; then
    say "there is no rig in $dir"
    return
  fi
  is_rig || die "$dir is not a rig: nothing was touched"
  # An `up` that is at work would start an sshd for a directory that is gone.
  for ((tries = 0; tries < 300; tries++)); do
    in_other_hands || break
    sleep 0.1
  done
  if is_rig; then take_down || exit 1; fi
  say "down: $dir is gone"
}

# ---------------------------------------------------------------- arguments

action=""
operand=""
dir="${TETHRA_RIG_DIR:-}"
first_port="${TETHRA_RIG_FIRST_PORT:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir | --port)
      [[ $# -ge 2 && -n "$2" ]] || usage_error "$1 needs a value"
      if [[ "$1" == --dir ]]; then dir="$2"; else first_port="$2"; fi
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) usage_error "unknown option \"$1\"" ;;
    up | env | status | drop | down)
      [[ -z "$action" ]] || usage_error "\"$action\" and \"$1\": one at a time"
      action="$1"
      shift
      ;;
    *)
      [[ "$action" == drop && -z "$operand" && "$1" =~ ^[0-9]+$ ]] || usage_error "unknown argument \"$1\""
      operand="$1"
      shift
      ;;
  esac
done
[[ -n "$action" ]] || usage_error "no command"
if [[ -n "$first_port" ]]; then
  # Ports below are the system's own.
  [[ "$first_port" =~ ^[0-9]{1,5}$ && "$first_port" -ge 1024 && "$first_port" -le $((65536 - 2 * PORT_PAIRS)) ]] ||
    usage_error "\"$first_port\" is no port to start from: 1024 to $((65536 - 2 * PORT_PAIRS))"
fi

# Where the app's tmux socket is in a rig's directory, behind the port with the
# longer name.
TMUX_SOCKET="/bash/tmux-$(id -u)/tethra"
dir_given=1
if [[ -z "$dir" ]]; then
  dir_given=0
  base="${TMPDIR:-/tmp}"
  dir="${base%/}/tethra-rig-$(checkout_slot)"
fi
[[ ! "$(basename "$dir")" =~ ^(/|\.|\.\.)$ ]] || usage_error "\"$dir\" is no name for a rig's directory"
# The real path, as programs see it that ask where they are.
parent="$(cd "$(dirname "$dir")" 2>/dev/null && pwd -P)" || die "there is no directory $(dirname "$dir")"
dir="${parent%/}/$(basename "$dir")"

case "$action" in
  env)
    need_rig
    cat "$dir/env"
    ;;
  *) "$action" ;;
esac
