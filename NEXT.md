# NEXT — macOS native Metal terminal engine (in review)

> **Status:** PR open from `cursor/metal-terminal-pr-6a01` (branched from
> `feat/mac-terminal-engine`, 5 commits by Dec 8 agent + merge from main).
> Ready for owner review. The Metal engine has not been built or tested on a
> real Mac yet (Linux CI only); see QA checklist in PR description.
>
> **v0.5.0 shipped 2026-08-31** (visual overhaul — see `CHANGELOG.md`,
> `ROADMAP.md` rev 8, archived brief `docs/archive/NEXT-v0.5.0.md`).
> **PRs #3 & #4 merged 2026-12-08/09** (Azure + docs + IP scrub).
> **Latest fix:** 2026-11-14 sync-server fix for empty device-auth records on Azure Files.

## What's in the Metal engine PR

- **New crate `crates/terminal-metal`:** macOS-only Metal GPU + CoreText + AppKit
  terminal engine with alacritty_terminal VT backend, instanced rendering,
  dynamic glyph atlas, native keyboard/IME/pasteboard. Stubs to no-op on Windows/Linux.
- **Settings → Terminal → Engine:** Auto / Native Metal / xterm.js picker. Auto
  selects Metal on macOS, falls back to xterm elsewhere.
- **Command bar & block headers now OFF by default on ALL platforms** (thin status bar).
- **15 new `native_terminal_*` IPC commands:** attach, resize, input, clipboard, search, etc.
- **tmux integration v4:** attaching kills sessions stamped v3 (including running agents).
- **Output pump tuning:** 256 KiB→1 MiB buffer, 8ms→6ms flush.
- **Removed v0.5 terminal fixes:** post-attach scrollback sweep, ED2 rewrite,
  scrollOnEraseInDisplay change, project tmux alternate-screen disable.

## Owner review checklist

- [ ] Mac build passes (`cargo check -p terminal-metal`, `cargo check -p tethra`)
- [ ] Real-app QA on macOS (copy/paste, shortcuts, agent exit/reattach, existing tmux sessions)
- [ ] Decide: merge as-is (Auto currently defaults to Metal on macOS), or gate behind a feature flag, or change Auto to default to xterm.js on macOS until QA'd
- [ ] Decide: version bump (0.5.1 vs 0.6.0) — blocked UI default change may warrant 0.6.0

---

# Candidate next tasks (prioritized)

> The WebdriverIO real-app harness brief from Aug 31 was never started. It
> remains an option (see below), but other work has higher priority. The
> Phase 2 hosted multi-user sync on PostgreSQL plus the accounts API waits on
> an owner decision about per-vault namespacing and enrollment. **The server
> must never see plaintext vault data.**

## Candidate next tasks (PR-sized, in priority order)

### (a) Add sync-server tests to CI

`crates/sync-server` has unit tests today (`cargo test -p tethra-sync-server`
runs locally). They are not in `.github/workflows/ci.yml`. Add a CI job that
runs the sync-server tests. No Docker SSH required; plain `cargo test`.

### (b) Move sync-server SessionStore and AuthRateLimiter to Redis

The sync server currently holds sessions and rate-limit state in memory
(`MemorySessionStore`, `MemoryAuthRateLimiter`). Move both to Azure Cache for
Redis (`tethra-redis`), so sessions and rate limits survive a container
restart and work across replicas. The `tethra-redis` resource (Azure Cache for
Redis, Standard C0) is provisioned but not wired into code yet (see `docs/AZURE.md`).

### (c) Cross-device "agent needs you" alerts over Azure Web PubSub (design + first slice)

**Design first, then implement one slice.** When an agent on `tethra-vm`
enters the "waiting" state, the user's other devices should receive a
notification — "Claude on tethra-vm · api-refactor is waiting for approval."
The payloads must be metadata-only (session ID, state), never terminal
contents, and **end-to-end encrypted** so the server learns nothing. Use
Azure Web PubSub (`tethra-pubsub`, Standard S1) for realtime push; it is
provisioned but not wired yet. The first slice covers one device pushing an
alert and another device receiving it; full multi-device fan-out comes later.

### (d) Live sync notifications after push via Redis pub/sub

After a successful `sync push`, publish a Redis pub/sub message so other
connected devices can pull the new vault items immediately, rather than
waiting for the next periodic sync. This is a natural follow-on to task (b).
The message is metadata-only (cursor, item count), never vault plaintext.

### (e) WebdriverIO real-app harness (deferred from v0.5.0)

> **Head start:** `scripts/app-drive.mjs` + the DEV-only bridge
> (`apps/ui/src/dev/bridge.ts`, docs/QA.md §1a) already drive the live
> WKWebView — eval, buffer snapshots, native keys, window captures. It
> caught every terminal bug the mock harness missed during v0.5.0. This
> brief formalizes that into a repeatable pre-merge gate; build on the
> bridge rather than starting from zero.
>
> `dev:web` stays for fast Chromium iteration. **Nothing is called done
> on browser-harness evidence alone.** Acceptance for UI work that
> touches sessions, fonts, rendering, IPC-backed lists, or native chrome
> requires a pass in the real app (`npm run tauri dev` / packaged build)
> — preferably automated.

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

## Not on this list

**Hosted multi-user sync on PostgreSQL + accounts API** waits on an owner
decision about per-vault namespacing and enrollment. `tethra-pg` (PostgreSQL
Flexible Server 18, Canada Central, Standard_B2s) is provisioned but has no
Tethra schema yet. The accounts API (`tethra-accounts` web app, App Service
plan `tethra-api-plan`, B3, East US) runs a placeholder container today.
Phase 2 work (ROADMAP.md) is blocked until the namespace/enrollment design
is settled. **The vault promise is non-negotiable: the server must never see
plaintext vault data or keys.**
