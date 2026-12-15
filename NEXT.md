# NEXT — candidate tasks (prioritized)

> **v0.6.0 released 2026-12-13** (the terminal overhaul — see `CHANGELOG.md`;
> PR #7, merge `8784d00`, tagged). The owner confirmed these defaults: Shift+Cmd+N
> opens a new local tab, Cmd+R lists commands, Shift+Cmd+O opens links, Option
> is Meta, a tab closes when its shell exits, the lock drops connections, the
> clipboard is write-only, and a folder download stops at 128 levels or
> 1,000,000 entries. Blocks stay on by default; the Metal engine runs only
> with blocks off (decision of 2026-12-08). Open faults and the defaults still
> unconfirmed: `docs/TERMINAL-STATUS.md`.
>
> **v0.5.1 released 2026-12-08** (native Metal terminal + terminal fixes — see
> `CHANGELOG.md`; PR #5, merged and tagged).
>
> **v0.5.0 shipped 2026-08-31** (visual overhaul — see `CHANGELOG.md`,
> `ROADMAP.md` rev 8, archived brief `docs/archive/NEXT-v0.5.0.md`).
> **Latest fix:** 2026-11-14 sync-server fix for empty device-auth records on Azure Files.

---

## Already in progress elsewhere

Other agents are on these at the same time. Do not start a second branch for one of them, and do not rewrite its section here:

- Redis and Postgres in the sync server (task a, and the hosted-sync note under "Not on this list")
- An update service for the `tethra-accounts` App Service
- Web PubSub agent alerts (task b)
- Terminal and SSH fixes
- tmux control mode (task d)

## Candidate next tasks (PR-sized, in priority order)

> The WebdriverIO real-app harness brief from Aug 31 was never started. It
> remains an option (see below), but other work has higher priority. The
> Phase 2 hosted multi-user sync on PostgreSQL plus the accounts API waits on
> an owner decision about per-vault namespacing and enrollment. **The server
> must never see plaintext vault data.**

### (a) Move sync-server SessionStore and AuthRateLimiter to Redis

**Done in code.** `crates/sync-server` uses Redis when `TETHRA_SYNC_REDIS_URL`
is set (`MemorySessionStore` / `MemoryAuthRateLimiter` otherwise, including on
the current production container until that variable is set). Sessions and
rate limits then survive a restart and are shared across replicas. The URL
belongs on `tethra-sync` as a Key Vault reference; see `docs/AZURE.md`. Do not
turn off `TETHRA_SYNC_ALLOW_ENROLL`.

### (b) Cross-device "agent needs you" alerts over Azure Web PubSub (design + first slice)

**Design first, then implement one slice.** When an agent on `tethra-vm`
enters the "waiting" state, the user's other devices should receive a
notification — "Claude on tethra-vm · api-refactor is waiting for approval."
The payloads must be metadata-only (session ID, state), never terminal
contents, and **end-to-end encrypted** so the server learns nothing. Use
Azure Web PubSub (`tethra-pubsub`, Standard S1) for realtime push; it is
provisioned but not wired yet. The first slice covers one device pushing an
alert and another device receiving it; full multi-device fan-out comes later.

### (c) Live sync notifications after push via Redis pub/sub

**Done in code.** After a push, the sync server publishes a metadata-only
vault-changed event (cursor and item count) on Redis pub/sub when
`TETHRA_SYNC_REDIS_URL` is set, and on an in-process broadcast when it is not.
`GET /v1/events` is a device-authenticated server-sent event stream. The
desktop app pulls as soon as it hears one, and keeps the 5-minute poll when
the stream is missing. Vault plaintext is not in the event.

### (d) tmux control mode for persistent and project tabs

tmux draws a screen for its client, and the app puts back what that leaves out
(`HANDOFF.md`, "Holes in fast output"). In control mode (`tmux -CC`) every byte
of the pane reaches the app, so there are no holes to fill, and the shell's
marks need no passthrough. It replaces how a tab attaches, is resized and comes
back. Until then these are known:

- The native engine has the holes, and says nothing about them.
- Rows that a program cleared from the screen are in tmux's history and not in
  the app's. They are not put in.
- A program that scrolls only a part of the screen below its first row loses
  rows as before; they belong to no scrollback.
- A wrapped line of wide characters, in a terminal with an odd number of
  columns, is copied as several lines: tmux does not say that it goes on.
- `clear; some-command` in one line leaves a block without its output.
- A command whose end tmux threw away ends without its exit status.
- A project's tab changes its size while it starts. Much output in that moment
  can lose rows, and nothing says so (about one new tab in ten, with 3,000
  lines at once).
- A program that takes the whole screen and gives it back within a tenth of a
  second leaves a screen of blank rows. The pages of a pager stay when the
  connection is lost while it is open.

### (e) WebdriverIO real-app harness (deferred from v0.5.0)

> **Head start:** `node scripts/app-qa.mjs` starts a copy of the app with data
> and a vault of its own, checks it and stops it; `scripts/dev-app.mjs` and
> `scripts/app-drive.mjs` drive that copy by hand: eval, buffer snapshots,
> pictures of the page (`apps/ui/src/dev/bridge.ts`, docs/QA.md §1a). The
> first form of this caught every terminal bug the mock harness missed during
> v0.5.0. What is left of this brief is the flow checklist of the design
> review and a CI job; build on these scripts.
>
> `dev:web` stays for fast Chromium iteration. **Nothing is called done
> on browser-harness evidence alone.** Acceptance for UI work that
> touches sessions, fonts, rendering, IPC-backed lists, or native chrome
> requires a pass in the real app (`node scripts/app-qa.mjs` / packaged
> build) — preferably automated.

**Goal:** Automate the design-review flow checklist against a live Tauri
window (WKWebView on macOS), so Chromium-only false greens cannot ship again.

**Scope:**

1. **WebdriverIO + Tauri** driver (or Appium for the webview) that:
   - launches `tethra` from `target/debug` or `tauri dev`
   - unlocks a fixture vault (or uses a dedicated test vault path)
   - runs the design-review skill flows: home→session→home, tabs on home,
     RUNNING with a live session, Arrange-by reorder, hover lifts,
     dialogs at a small window, way-back from every surface
2. **Assert** terminal cells paint (not empty black), host sort reorders
   on `lastConnectedAt`, Projects section is present and palette-reachable
3. **CI job** (macOS) optional-but-preferred; local `npm run test:e2e:app`
   must be the default pre-merge gate for UI PRs that touch those surfaces
4. Keep Playwright/`dev:web` for unit-speed UI checks — dual harness

**Non-goals:** Rewriting the mock IPC harness; replacing design-review
screenshots; Windows/Linux drivers in v1 (macOS first — that's where
WKWebView bites).

---

### (f) Command blocks on the native Metal engine

The biggest difference left from Warp. **Design first, and ask the owner:** "Metal only with blocks off" is their
decision of 2026-12-08. Compare drawing headers and dividers in the native renderer (`crates/terminal-metal/src/`) with
drawing them in the page over the native view: how rows are reserved, how headers keep their place while scrolling and
at a resize, where the prompt box goes, input methods (the engine has none), tmux tabs, the cost per frame. Then small
slices: headers of finished commands in a local tab, the header that stays and the block menu, the prompt box, host tabs.
Done when the recorded sessions give the same blocks in both engines and `scripts/app-qa.mjs` passes on the native one.

## Not on this list

**Hosted multi-user sync on PostgreSQL + accounts API** waits on an owner
decision about per-vault namespacing and enrollment. `tethra-pg` now has one
optional table, `device_auth`, used by the sync server when
`TETHRA_SYNC_DATABASE_URL` is set: a single verifier, imported once from
`device-auth.json`. That is not an accounts schema. The accounts API
(`tethra-accounts` web app, App Service plan `tethra-api-plan`, B3, East US)
serves the update service, which is deployed and live. The accounts API is not
built. Phase 2 work (ROADMAP.md) is blocked until
the namespace/enrollment design is settled. **The vault promise is
non-negotiable: the server must never see plaintext vault data or keys.**
