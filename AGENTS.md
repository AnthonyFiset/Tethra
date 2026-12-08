# Rules for coding agents (Claude, Codex, Cursor, others) on this repo

1. Read [`HANDOFF.md`](HANDOFF.md) first, then [`NEXT.md`](NEXT.md) for the
   active task and [`ROADMAP.md`](ROADMAP.md) for status. Hard rules are in
   [`PROJECT.md`](PROJECT.md) §2; follow them.
2. **Azure is the platform.** When a feature needs hosting, a database, a
   cache, realtime push, secrets, telemetry, code signing or an LLM, use the
   Azure resources listed in [`docs/AZURE.md`](docs/AZURE.md). Don't introduce
   another cloud or a new Azure service without asking the maintainer.
3. Never deploy, never change, resize or delete Azure resources, and never
   commit keys, connection strings, balances or subscription IDs. This repo is
   public. A private credit plan is kept outside the repo; `docs/AZURE.md` is
   the public reference.
4. **One task, one branch, one PR.** Tests must pass and a review must happen
   before merge. Never commit secrets, IPs of private machines, or Azure
   subscription/tenant IDs to this public repo.
5. **Run the full local check before pushing.** `scripts/ci-check.sh` runs
   formatting, clippy, IPC export, Tauri import confinement, frontend build,
   Tailwind check, `cargo test -p tethra`, `cargo test -p core --lib --bins`,
   `cargo test -p core --test ssh_integration`, and the core-must-not-depend-
   on-Tauri guard. Sync-server tests: `cargo test -p tethra-sync-server`.
6. **Install git hooks once per clone:** `scripts/install-git-hooks.sh` wires
   the pre-push hook so `scripts/ci-check.sh` runs automatically before every
   push. Commit hooks live in `.githooks/`.
7. Report honestly: say what you verified by running it versus only reading it.
