# Tethra handoff

_Paste this into a new agent session with [`ROADMAP.md`](ROADMAP.md) / [`PROJECT.md`](PROJECT.md) if needed._

**As of:** 2026-12-14  
**Repo:** https://github.com/AnthonyFiset/Tethra (public)  
**Branch / commit:** `main` (v0.6.0: the terminal overhaul, released 2026-12-13)  
**Latest tag:** `v0.6.0` (2026-12-13)  
**Latest release:** v0.6.0 (2026-12-13)  
**Shipped:** the terminal overhaul that was on `claude/terminal-warp-parity` (PR #7, merge `8784d00`). It is on `main` and in the v0.6.0 installers.  
**Its state, open faults and the defaults still unconfirmed:** [`docs/TERMINAL-STATUS.md`](docs/TERMINAL-STATUS.md)  
**Current task:** [`NEXT.md`](NEXT.md)  
**Status / plan:** [`ROADMAP.md`](ROADMAP.md) — **only** place milestone status lives

> **v0.5.0 hard-won terminal facts** (don't relearn these):
> - Real-app verification is mandatory for terminal/TUI work — the mock
>   harness shipped invisible regressions twice. Use `node scripts/app-qa.mjs`,
>   or `node scripts/dev-app.mjs up` and `scripts/app-drive.mjs` (docs/QA.md
>   §1a); zoom pixel crops when judging glyphs.
> - xterm 6's core renderer has NO custom-glyph drawing; box drawing, block
>   elements and powerline shapes come from the font. `Tethra Blocks` (leads the
>   stack in `terminalFontStack()`) draws U+2500–259F, U+E0A0–E0A3 and
>   U+E0B0–E0B7. Lines and blocks join at every cell edge and line height;
>   diagonals and separators are only as tall as a row at 1.0. To change a
>   shape, edit `scripts/gen-blocks-font.py`, run it and commit both files.
>   Its two `@font-face` rules name one file and must not get a `unicode-range`.
>   TrueType LSB must equal each glyph's xMin or WebKit shifts the outline.
>   Lines are drawn far past their row and rely on the grid cutting its rows
>   off, so no other text may have this family in its font list.
> - A plain row is ONE element in xterm's DOM renderer, and a browser reorders
>   right-to-left text inside an element: `terminal/font/fence.ts` divides such
>   rows at their lines. It names ranges to the DOM renderer only. The WebGL
>   addon (0.19) mishandles character-joiner ranges: after one that has not
>   changed, the rest of the screen goes blank.
> - Columns are straight because of `terminal/font/widths.ts`. Alone, xterm
>   measures characters in whole pixels and makes cells of any fraction of one,
>   while a browser rounds every element up to 1/64 pixel: lines jog from row to
>   row, and the corners of wide boxes miss their sides. Cells are now whole
>   sixteenths of a pixel; `--term-row-bias` in styles.css goes with that
>   number. It hooks into the elements xterm measures in and into
>   `_core._renderService.dimensions`. After an xterm upgrade its tests say
>   whether both are still there.
> - WebGL addon is unusable in WKWebView: only the first context after page
>   load ever paints. Don't retry; `shouldTryWebgl()` blocks it on purpose.
> - FitAddon subtracts padding only from the `.xterm` element — terminal
>   padding lives in CSS on `.xterm`, never on the host div (clips rows).
> - xterm's hidden `.xterm-helper-textarea` is not a form field: the menu's Copy and Paste have to reach the terminal.

> **v0.5.1 terminal engine (Dec 2026 — shipped as PR #5):**
> - New `crates/terminal-metal`: macOS-only Metal GPU + CoreText + AppKit engine
>   with alacritty_terminal VT backend, instanced cell/glyph rendering, dynamic
>   glyph atlas, native keyboard and pasteboard. No input methods: it reads keys
>   straight from the key events, so Japanese or a dead key does not reach it.
>   Stubs to no-op on other platforms.
> - Settings → Terminal → Engine: Auto / Native Metal / xterm.js. **Auto picks Metal
>   on macOS only when blocks UI is disabled**; with blocks enabled (the default),
>   Auto uses xterm.js to render the block chrome.
> - **Blocks UI back ON by default** on all platforms (owner decision after Mac QA).
> - 15 new `native_terminal_*` IPC commands (attach, resize, input, clipboard, etc).
> - **tmux integration v4** — attaching kills sessions stamped v3 (inc running agents).
> - Output pump: 256 KiB→1 MiB buffer, 8ms→6ms flush.
> - **Removed v0.5 fixes:** post-attach scrollback sweep, ED2 rewrite, scrollOnEraseInDisplay
>   change, project tmux alternate-screen disable.
> - **Verified on real macOS hardware** (MacBook Pro): copy/paste, shortcuts, rendering OK.

> **The terminal in v0.6.0 (shipped 2026-12-13): how it works**
>
> - **The shell says what runs, nobody reads it off the screen.** The hooks in `crates/core/src/terminal/hooks/`
>   (zsh, bash) write OSC 133 marks with the command's text, its exit status, the directory and the branch. Each
>   mark ends in a key that only that shell and the app know (`mark_key.rs`); a mark without it counts for nothing.
>   A session without a key (an old tmux session, a foreign shell, a nested one) has **no** headers, no command text
>   and no Re-run. That is on purpose: never guess a command from the rows again.
> - The key and the token beside it never reach JavaScript, an event, the native engine or a program's environment
>   (`key_cutter.rs` takes the key out of the output). `shell_line.rs` is the one place that types the token, and
>   only while the shell's line editor reads.
> - `apps/ui/src/lib/shellMarks.ts` is the same parser for replays and the native engine. `mark-parity` in
>   `scripts/ci-check.sh` keeps both the same.
> - **Blocks** (`terminal/blocks.ts`, `blockModel.ts`, `blockStore.ts`, `blockOverlay.ts`): a block begins at the
>   first row of its prompt. Only the row with the typed line is covered by a header; the rows of the prompt above
>   it stay readable. Where the app cannot tell which rows a command has (tmux redrew the pane), it draws no header.
> - **A header and the rows it covers have the same cells.** `headerText` breaks the command into rows itself, and its text
>   begins in column 2. So a cell of the terminal is a character of the header, and xterm's own selection works over both:
>   `shownRows.ts` says what is seen on a covered row, `selectedText.ts` copies that and `find.ts` looks in it. The header
>   draws the marks of both behind its text. Ask `selectedText`, never `terminal.getSelection()`, for text that leaves the
>   terminal.
> - **Not there for output:** filtering the rows of a command by a text, and bookmarks on commands.
> - **The prompt box** (`terminal/input/`) shows the shell's line and cursor; the shell stays the owner of both.
>   `sessionLine.ts` is the model, `editorSurface.ts` the text field, `caretLayer.ts` what is drawn. What is typed
>   goes through one lane (`terminal/inputLane.ts`) in order, pastes and drops included (`terminal/paste.ts`).
> - **Directory and branch** come from one place, `terminal/sessionPlace.ts`. `~` stands for the home of the
>   session's own account and no other.
> - **Tabs** (`sessions/`): `tabState.ts` is the reducer, `reconnect.ts` puts a lost connection back into its tab,
>   `closeDecision.ts` says what closing one does. A clean end of the shell closes the tab, whatever its status.
> - **Output is never thrown away.** The pump (`output_pump.rs`, `output_pump/flow.rs`) waits for the page, and the
>   page says how far it is (`terminal/outputFlow.ts`).
> - **The lock**: `Vault::locked_itself()` tells the app at once. Everything that reaches a host asks
>   `SessionManager::is_locked()`; a new menu command is refused while locked until `vault/lockedCommands.ts` has it.
> - **tmux** is an invisible keeper: prefix off, settings in `TMUX_SERVER_OPTIONS` (copied to `projects/tmuxConf.ts`,
>   a test compares them). Two clients of different sizes on one tmux session make tmux redraw instead of scroll,
>   for both: lines never reach the scrollback.
> - **A tab that comes back** (`ssh/kept_history.rs`, `sessions/reattach.ts`): tmux draws one screen for a new client
>   and nothing else, so the rows above it are asked for beside the terminal and put in front of that drawing.
>   After a lost connection the page keeps its own rows and compares the two screens (`sessions/resync.ts`).
>   The native engine has the same rule in `crates/terminal-metal/src/resync.rs`: **change both or neither.**
> - **Holes in fast output** (`terminal/missingRows.ts`): tmux draws once for all it has read, and only scrolls for
>   the rows in between. `pure/scrollRuns.ts` finds in the bytes where more rows went up than were drawn. Once the
>   output is calm the host is asked once what tmux has kept (`mux_kept_rows`), a terminal that is never on the page
>   parses it, and `pure/missingRows.ts` says which rows go where. A row goes in only where no other place is
>   possible. Rows that the same output has printed prove nothing, it can have printed them twice: only rows from
>   before it do, what tmux told last time, or an answer as long as the scrollback, which is asked for then. What
>   stays open after three tries gets a notice, and is tried again with later output if the host never told. `scrollbackRows.ts` writes into xterm.js's own
>   buffer, so **look at it with every update of xterm.js.** Where tmux threw output away, the shell's marks went
>   with it: `lostMarks.ts`. The native engine has none of this.
> - **A program with the other screen** (`terminal/takenScreen.ts`, `pure/givenBack.ts`): tmux never tells its client that
>   `less` or vim has the alternate screen, and the pages go through the terminal's own rows. Only the host's answer to
>   `mux_kept_rows` says so (`alternate_on`). Once the program has ended, the rows from before are looked up among what
>   tmux has kept and put back, with the headers of their commands. A screen that is taken for less than a tenth of a
>   second is not noticed in time.
> - **What Ctrl+L and `clear` take off the screen** tmux keeps, and the terminal does not. Both rules above compare with
>   those rows in their places (`cleared` in `terminal/missingRows.ts`) and never put them back. They stay known until
>   the width changes. Whatever else makes the rows here differ from those of tmux has to be told to both rules as well.
> - **Clear** has to reach tmux, which draws again from its own copy: `muxClear.ts` asks the host first
>   (`mux_clear`), and the terminal follows. Where nobody answers only the terminal is emptied. Keys wait in the
>   input lane until the host has answered (3.5 seconds at most), so what is run next is not taken along.
> - **When tmux's client ends** it empties the screen before it says `[exited]`. `terminal/clientExit.ts` leaves what stood
>   there, the last words of an agent for example. After `[detached` the screen is emptied as tmux wants it.
> - **Scripts beside the terminal** run in the login shell of the account, which can be csh, tcsh or fish. They travel in
>   `stage0_encode`, and their answer stands behind a mark, because a start-up file may print something first. No
>   answer means "not known", never "no".
> - **What a host sends is not trusted.** `sftp.rs` takes only plain names from a listing and stops at 128 levels or a million
>   entries. `countLimits.ts` cuts the counts that xterm.js would carry out one by one, `links.rs` gives up a host
>   that does not greet within 30 seconds or lets nobody in within another 60 (the time somebody looks at its key does
>   not count). Its keepalive must not be shorter than the first of these: before the login russh goes round without a
>   pause once that clock has run out. Two questions may stay without an answer: with one, half a minute without a
>   network ended every shell outside tmux. All addresses of a name are called, each a second after the one before it.
> - **One client per computer:** what a lost connection leaves behind at the host is ended by the tab that comes back
>   (`ssh/mux_client.rs`). A host without tmux has no such client, and nobody may be told one.
> - **The tabs of a window** are noted in `localStorage` (`sessions/workspaceRecord.ts`): order, splits, directories,
>   never a command or output. Events of a session that the page does not know yet wait in `sessions/sessionEvents.ts`.
> - Real shells, a real sshd and tmux are tested without Docker: `scripts/qa-rig.sh`, `scripts/host-rig.sh`. The
>   real app is tested with `scripts/app-qa.mjs` in an invisible copy with a vault and a home of its own.
> - **Completion** in zsh 5.9 and later: Tab asks the shell (`completeLine`, `input/completion.ts`), the shell answers with
>   its own candidates, and the shell puts the chosen one on the line. Everywhere else Tab is the shell's own.
> - Recorded sessions (`apps/ui/tests/replay/`, `scripts/replay.mjs`) are the fastest way to see a header in the
>   wrong place. After a change of a hook: `node scripts/replay.mjs capture --all`, then look at the difference.

---

## One-line product

Tethra is an E2E-encrypted SSH/SFTP vault client that **hosts coding agents** across your machines — not an agent itself.

**Wedge:** tmux/zellij persistence + vault sync reattach. Not “another AI chat.”

---

## How to work here

1. Read [`NEXT.md`](NEXT.md) for the active task. Completed briefs live in `docs/archive/`.
2. Read [`ROADMAP.md`](ROADMAP.md) for what’s done / what’s next — **do not invent milestones.**
3. Respect hard rules in [`PROJECT.md`](PROJECT.md). Especially: `core` ≠ Tauri, secrets ≠ JS, `ipc.ts` only.
   For hosting, data, realtime, secrets or LLMs, use the Azure resources in [`docs/AZURE.md`](docs/AZURE.md).
4. Do not widen terminal input suppress windows to “fix” focus bugs — see landmines.
5. Ship desktop changes as tagged releases (GitHub Releases). See [`docs/UPDATES.md`](docs/UPDATES.md).

---

## Architecture (summary)

```
crates/core           portable product logic — MUST NOT depend on Tauri
crates/platform*      traits + desktop/ios adapters
crates/sync-server    HTTP vault sync (optional; not the updater)
crates/terminal-metal macOS Metal GPU + CoreText + AppKit terminal (macOS-only, stub elsewhere)
apps/tauri/src-tauri  IPC glue only
apps/ui               React; apps/ui/src/lib/ipc.ts is the ONLY invoke() surface
```

Full hard rules: [`PROJECT.md`](PROJECT.md).

Closing a tab, by its ×, ⌘W or the menu (`apps/ui/src/sessions/closeDecision.ts`):

- A project's or an agent's tab **detaches**. Kill in the list of running ones ends its session.
- A plain host tab at its prompt ends its tmux session, ten seconds later. Until then ⇧⌘T brings it back.
  The host looks once more then: a session with another window or a program in it goes on.
- Where a program runs, Tethra asks first, or does what Settings → Terminal says. What it cannot see
  (no connection, no answer within 1.5 s) is **never ended**: the session is kept.
- What a host has kept is counted on its card, with Reattach and End. The host is asked only then.

---

## Critical UI paths (regression-sensitive)

| Concern | Files |
|---|---|
| Terminal create / onData / theme / scroll filter | `apps/ui/src/terminal/registry.ts`, `syncFilter.ts` |
| Everything that is typed, in order | `apps/ui/src/terminal/inputLane.ts`, `apps/tauri/src-tauri/src/pty_input.rs` |
| **Paste and drop into PTY** | `apps/ui/src/terminal/paste.ts` (cleans, asks), `crates/terminal-metal/src/paste.rs` |
| **Insert into PTY** | `apps/ui/src/terminal/inject.ts` — `injectShellText`, `armShellInjectGate` |
| The prompt box | `apps/ui/src/components/PromptPanel.tsx`, `apps/ui/src/terminal/input/` |
| Shell marks, command blocks, Re-run | `crates/core/src/terminal/hooks/`, `shell_marks.rs`; `apps/ui/src/terminal/blocks.ts`, `blockModel.ts` |
| A lost connection, closing a tab, the lock | `apps/ui/src/sessions/reconnect.ts`, `closeDecision.ts`, `lockState.ts` |
| Project scrollback | `apps/ui/src/terminal/scrollback.ts` |
| Tools / Assist insert | `ToolsHintDialog.tsx`, `AssistBar.tsx` → App |
| Clipboard / menus | `apps/ui/src/lib/ipc.ts`; `TerminalView.tsx`; `webview_chrome.rs`; `app_menu.rs` |
| SSH connect | `crates/core/src/ssh/session.rs` |
| Agent / provider catalogs | `crates/core/data/*.json`, `agents/`, `assist/` |
| Project launch / tmux | `apps/ui/src/projects/launch.ts`, `tmuxConf.ts` |

---

## Known landmines

1. **Device-report filter and insert gates.** xterm answers DA / OSC 10–11 via `onData`. **Paste and insert are different operations.** Insert buttons arm gates (`armGates()` → `blurAll()` + suppress); **paste must not** — `pasteIntoTerminal` calling `armGates()` was the v0.2.11 bug: it stole focus and dropped the first Enter for both ⌘V and right-click. `looksLikeDeviceReport` must never classify lone C0 (`\r` / `\t` / `\x03`) as a report. See v0.2.8–v0.2.11.
2. **Secrets sync.** Hosts, passwords, and private keys are ciphertext on the server. **Sync this device** in Vault settings is the only off switch, and it is per computer.
3. **Modal → PTY focus** — dialog close can focus xterm and fire DA/color replies; insert path uses suppress + click shield + Ctrl-U. Don’t “simplify” Insert to raw `sendTerminalInput`.
4. **Edit → Copy/Paste on Mac** — xterm’s hidden textarea is not a form field; selection cleared by menu-bar focus (selection cache).
5. **Titlebar drag overlay** — full-width decoration drag steals clicks on Mac.
6. **`window-vibrancy`** — pin compatible with Tauri (historically `=0.6.0`).
7. **Node 22** — older Node skips Tailwind oxide → empty CSS utilities.
8. **Updater key rotation (2026-08-20)** — installs before the post-rotation build cannot auto-update; they need a one-time manual reinstall. Do not regenerate the keypair without cause.
9. **A shell inside a shell has no blocks and no box.** `exec zsh`, `exec bash` and `omz reload` put another shell in the place of the tab's own and keep both (`__tethra_exec` in `crates/core/src/terminal/hooks`). A shell that is typed as a command (`bash`, `sudo -i`, `ssh host`, `docker exec -it`) runs inside the block of that command, as any program does. This is the larger gap, and what stands in the way differs:
   - `bash` and `zsh`: the start-up files and the function named `exec` would do for them too, under the name of the shell. What is missing is a level in the marks. The outer command is still open, so the inner shell's `C` and `D` must not close it, its `exit` has to bring the outer prompt back, and the key has to tell the two apart.
   - `sudo -i` and `su -`: sudo starts with an empty environment, so neither the key nor the directory of the start-up files arrives, and another user cannot read files of mode 600. It needs `sudo --preserve-env=…` (often not allowed) or a file descriptor that the first line of the new shell reads.
   - `ssh host`: the line that a host's tab is opened with (`stage0_encode`) could go behind the host's name, with `-t`. But it needs a key of its own, because that host must not learn the one of this session, and the user's own options of `ssh` and `RemoteCommand` have to stay what they are.
   - A shell that cannot be told (fish, dash, cmd, a container without files) stays a plain terminal, with one hint that blocks are unavailable. PowerShell 7 and Windows PowerShell 5.1 have a hook: [`docs/SHELLS.md`](docs/SHELLS.md). Fish is not hooked; it reads `config.fish` before any command the app can pass.
10. **Answers to programs.** What a program asks about the terminal is answered by `apps/ui/src/terminal/programReplies.ts` and nowhere else; xterm's own answers are dropped in `registry.ts`. The app's tmux may be told colours at any time, and takes those off its input. It must not be told DA1, DA2 or XTVERSION: tmux 3.7b types what comes later than five seconds after its question into the shell. An answer that nobody reads is typed at the next prompt. For a local tab `local_pty.rs` drops it while the terminal hands on whole lines, as it does under `cat` or a build; on a host without tmux the app cannot see that, and one to a command that goes on running still gets there.

---

## Verify (smoke)

```bash
scripts/ci-check.sh
cargo test -p core --lib agents::
cargo check -p tethra
npm run typecheck --prefix apps/ui

# Desktop
cd apps/tauri/src-tauri && npx --prefix ../../ui tauri dev
```

**Full setup (Windows, Linux, iOS/Android status):** [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

**After any `inject.ts` / `registry.ts` onData change:**

`scripts/qa-rig.sh` (real sshd, tmux, zsh and bash) and `node scripts/app-qa.mjs` (the real app) cover the first three.

1. Type a command → **Enter runs it**
2. Paste (⌘V **and** right-click) → terminal stays focused → **one Enter** runs
3. Tools Insert → clean command (no `1;2c…rgb:…`)
4. Multi-line paste does not auto-execute each line

---

## Release flow

v0.6.0 is the release on `main`. The next stamp is v0.7.0 (see [`ROADMAP.md`](ROADMAP.md)); do not cut it from a docs change.

```bash
node scripts/set-version.mjs 0.7.0
# commit
git tag -a v0.7.0 -m "…"
git push origin main && git push origin v0.7.0
# CI builds/signs/publishes latest.json (not a draft, not a prerelease)
```

Endpoint: `https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json`  
Details: [`docs/UPDATES.md`](docs/UPDATES.md).

---

## Doc map

| File | Role |
|---|---|
| [`NEXT.md`](NEXT.md) | **Current task only** |
| [`ROADMAP.md`](ROADMAP.md) | **Only** milestone / status board |
| [`PROJECT.md`](PROJECT.md) | Architecture + hard rules |
| [`HANDOFF.md`](HANDOFF.md) | This brief |
| [`README.md`](README.md) | Product / install / threat model |
| [`docs/UPDATES.md`](docs/UPDATES.md) | Self-update |
| [`docs/AZURE.md`](docs/AZURE.md) | Azure resources Tethra runs on, feature mapping, credit rules |
| [`AGENTS.md`](AGENTS.md) | Short rules for coding agents (Claude reads it via `CLAUDE.md`) |
| [`docs/milestones/`](docs/milestones/) | Historical milestone writeups |
| [`docs/archive/`](docs/archive/) | Superseded roadmaps + completed NEXT / STATUS |
