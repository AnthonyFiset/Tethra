#!/usr/bin/env bash
# Persistent-terminal QA: real sshd + real tmux in Docker.
# Run before shipping ANY terminal / tmux / shell-integration change.
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="crates/core/tests/docker-compose.yml"

cleanup() { docker compose -f "$COMPOSE" down -v >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "==> starting sshd containers (openssh + openssh-tmux)"
# The image registry sometimes refuses one pull. The containers are the
# whole of this job, so a refused pull is tried again.
started=0
for attempt in 1 2 3 4; do
  if docker compose -f "$COMPOSE" up -d --build; then
    started=1
    break
  fi
  echo "the containers did not start (attempt ${attempt}); trying again" >&2
  sleep $((attempt * 10))
done
if [[ "$started" -ne 1 ]]; then
  echo "the containers did not start" >&2
  exit 1
fi

echo "==> terminal QA (real tmux: marks, invisibility, persistence, migration, latency)"
cargo test -p core --test terminal_qa --locked -- --ignored --test-threads=1 --nocapture

echo "==> ssh integration (exec, pty, sftp, host keys)"
cargo test -p core --test ssh_integration --locked -- --ignored --test-threads=1

echo "==> all real-SSH QA passed"
