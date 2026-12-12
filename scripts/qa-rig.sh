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
else
  echo "==> the rig: what it keeps apart, and what it leaves behind"
  TETHRA_TEST_RIG=1 npm --prefix apps/ui test -- --filter host-rig
fi

# A rig of its own. The tests end its tmux servers, and the one of this
# checkout may be in use with the app.
rig="${TMPDIR:-/tmp}"
rig="${rig%/}/rig-qa-$$"
finish() {
  local code=$?
  trap - EXIT
  # It fails when something is left of the rig, and then so does this.
  scripts/host-rig.sh down --dir "$rig" || code=1
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "==> the terminal, through ssh and tmux"
scripts/host-rig.sh up --dir "$rig"
eval "$(scripts/host-rig.sh env --dir "$rig")"
cargo test -p core --test rig_qa --locked -- --ignored --test-threads=1 "$@"
