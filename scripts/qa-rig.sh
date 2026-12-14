#!/usr/bin/env bash
# Terminal QA on this Mac, without Docker: the persistent-terminal tests
# (crates/core/tests/rig_qa.rs) against the Mac's own sshd, zsh, bash and tmux,
# and before them the tests of the rig that makes those hosts. Run it for any
# change to the terminal, to the use of tmux or to the shell integration.
#
#   scripts/qa-rig.sh                everything
#   scripts/qa-rig.sh <filter>...    only the terminal tests whose name contains
#                                    one of these: "zsh::", "password"
#
# bash 5, Ubuntu and a host that is another machine need Docker:
# scripts/qa-terminal.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

# Compiled before there is a host, so that Ctrl-C in a long build has nothing
# to clean up.
cargo test -p core --test rig_qa --locked --no-run
if [[ $# -gt 0 ]]; then
  # The test runner is content with a filter that matches nothing.
  cargo test -q -p core --test rig_qa --locked -- --ignored --list "$@" | grep ': test$' || {
    echo "qa-rig: no test has a name with: $*" >&2
    exit 2
  }
fi

# The real path: finish looks for processes by it, and $TMPDIR goes by a link.
base="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
# A rig of its own for the terminal tests. They end its tmux servers, and the
# one of this checkout may be in use with the app.
rig="$base/rig-qa-$$"
# Where the rig's own tests have theirs, once there is such a directory.
theirs=""

# However this ends, no rig is left.
finish() {
  local code=$? tries marker
  # Another Ctrl-C would leave the rest of them.
  trap '' INT TERM HUP
  trap - EXIT
  if [[ -n "$theirs" ]]; then
    # When the tests were ended halfway, the script that they had called last
    # may still be at work on a rig.
    for ((tries = 0; tries < 300; tries++)); do
      pgrep -f "host-rig\.sh .*--dir $theirs/" >/dev/null || break
      sleep 0.1
    done
    for marker in "$theirs"/*/.tethra-host-rig; do
      [[ ! -e "$marker" ]] || scripts/host-rig.sh down --dir "${marker%/*}" || code=1
    done
    rm -rf -- "$theirs"
  fi
  # It fails when something is left of the rig, and then so does this.
  [[ ! -e "$rig" ]] || scripts/host-rig.sh down --dir "$rig" || code=1
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

if [[ $# -eq 0 ]]; then
  echo "==> the rig: what it keeps apart, and what it leaves behind"
  # A short name: a tmux socket in there has to fit into 103 bytes.
  theirs="$(mktemp -d "$base/hr-XXXXXX")"
  # They take a minute, and more than the usual two when the Mac is busy.
  TETHRA_TEST_RIG="$theirs" npm --prefix apps/ui test -- --filter host-rig --timeout 600
  # Each of these starts an sshd of its own, set up for what it asks.
  echo "==> how a terminal ends, and what its connection is used for"
  cargo test -p core --lib --locked real_server -- --ignored --test-threads=1
fi

echo "==> the terminal, through ssh and tmux"
scripts/host-rig.sh up --dir "$rig"
eval "$(scripts/host-rig.sh env --dir "$rig")"
cargo test -p core --test rig_qa --locked -- --ignored --test-threads=1 "$@"
