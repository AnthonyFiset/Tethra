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
   every check of CI's `lint-test` job, as named steps: formatting, clippy,
   IPC export, Tauri import confinement, frontend build, the two checks of the
   built stylesheet, a search of the built frontend for the test harness,
   frontend unit tests, the recorded terminal sessions (that they hold nothing
   private, that the production parser reads them as they say, and on macOS a
   replay into the UI), `cargo test -p tethra`,
   `cargo test -p platform-desktop`,
   `cargo test -p core --lib --bins --features sync-http`,
   `cargo test -p core --test ssh_integration`,
   `cargo test -p tethra-sync-server`, `cargo test -p tethra-update-service`,
   `cargo test -p terminal-metal`, on
   macOS clippy, the tests and a build of the app that `scripts/dev-app.mjs`
   starts, `cargo test -p core --test shell_local` (the shell hooks in real
   zsh and bash), on macOS `scripts/qa-rig.sh` (terminal tabs over the Mac's
   own sshd), and the core-must-not-depend-on-Tauri guard.
   `scripts/ci-check.sh --list` prints the steps;
   `scripts/ci-check.sh --step <name>` runs one.
6. **Install git hooks once per clone:** `scripts/install-git-hooks.sh` wires
   the pre-push hook so `scripts/ci-check.sh` runs automatically before a push
   to `main` or of a `v*` tag. A push of any other branch runs nothing: rule 5
   is yours to keep. Commit hooks live in `.githooks/`.
7. Report honestly: say what you verified by running it versus only reading it.
