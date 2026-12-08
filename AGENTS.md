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
   public. `AZURE-PLAN.md` is local-only and gitignored.
4. Report honestly: say what you verified by running it versus only reading it.
