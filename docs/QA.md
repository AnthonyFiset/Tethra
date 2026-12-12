# Tethra QA gates

Three layers. A terminal/SSH change ships only when all three pass.

## 1. Real-SSH terminal QA (automated, required for any terminal/tmux/shell-integration change)

```bash
scripts/qa-terminal.sh
```

Spins up two Dockerized sshd targets (one plain, one with tmux + bash + git,
bash login shell — an Ubuntu-VPS stand-in) and runs:

- `crates/core/tests/terminal_qa.rs`
  - OSC 133 marks arrive **through real tmux** (passthrough envelope works)
  - tmux stays invisible: no status bar, no alternate screen, settings
    verified on the live server — including the fresh-server path (first
    connect ever on a host), which is where the status-bar regression hid
  - persistence: shell + environment survive disconnect/reattach; session
    is version-stamped (`@tethra_iv`)
  - migration: sessions from pre-passthrough builds are replaced on attach
  - `listed_program_output_survives_through_ssh_tmux`: the output of a command
    named like a full-screen program survives the next prompt, also after an
    alternate-screen program ran in the pane
  - `program_killed_in_the_alternate_screen_is_recovered_through_ssh_tmux`: a
    program killed in the alternate screen leaves the pane on the normal
    screen, with the earlier output
  - keystroke echo latency through ssh+tmux (median must stay < 250ms
    locally; observed ~1ms — catches pipeline stalls)
- `crates/core/tests/ssh_integration.rs` (exec, pty, sftp, host keys)

CI runs this script too, in the `terminal-qa` job of
`.github/workflows/ci.yml`. Until that job has proven itself on GitHub's
runners, a failure there does not fail the workflow: run the script locally
before shipping a terminal change.

The shell hooks have a suite of their own that needs no Docker:

```bash
cargo test -p core --test shell_local
```

It runs the hooks in real zsh and bash on a local pty, directly and inside a
private tmux server, and reads what reaches the terminal between a command's
output and the next prompt. **Required for any change to the hooks.**
`scripts/ci-check.sh` and CI run it too (step `test-shells`); there a shell that
is not installed is a failure, where the command above skips its tests and
says so.

## 1a. Real Mac app drive (WKWebView + tmux + PTY truth) — REQUIRED for TUI/agent work

The mock harness fakes IPC. It cannot show WKWebView paint, tmux inline
redraws, the typed launch script echo, or the prompt panel's real focus
routing — Claude Code "warped, lines everywhere" shipped through it. Every
change touching agent sessions, TUI handling, the prompt panel, or block
chrome is verified in the REAL app before it is called done:

```bash
# terminal 1 — the app (dev build; the UI bridge is compiled in only for DEV)
cd apps/tauri/src-tauri && npx --prefix ../../ui tauri dev
# terminal 2 — the driver (keep it running)
node scripts/app-drive.mjs serve
# then, from anywhere:
node scripts/app-drive.mjs status                      # app connected?
node scripts/app-drive.mjs eval 'return dev.sessions()'
node scripts/app-drive.mjs snapshot <sessionId> 80     # viewport + 80 scrollback rows,
                                                       #   overlay DOM, block state
node scripts/app-drive.mjs eval 'dev.clickText("Local terminal"); await new Promise(r=>setTimeout(r,2000)); dev.type("claude"); dev.key("Enter"); return dev.layout()'
node scripts/app-drive.mjs shot out.png                # window pixels (needs Screen Recording
                                                       #   permission for the terminal app)
node scripts/app-drive.mjs keys 'text'                 # native keystrokes (Accessibility)
```

`dev` inside `eval` (see `apps/ui/src/dev/bridge.ts`): `sessions()`,
`snapshot(id, {scrollback})`, `screenApp(id)`, `blocks(id)`, `chrome(id)`,
`layout()`, `key(k)` / `type(text)` (dispatched to the focused element with
keyCode, so xterm and the prompt panel both accept them), `click(sel)`,
`clickText(text)`, `console()`.

Mandatory real-app assertions for full-screen apps (each caught a shipped bug):
1. **Launch `claude` in a local shell**: after the first frame `screenApp` is
   true, `layout().promptPanel` is null (panel hidden), `snapshot().overlay`
   is empty, and the viewport holds ONLY the app's frame — no PS1 row, no
   previous output bleeding through (`syncFilter` ED2 rewrite).
2. **Project launch on a remote host**: the scrollback must NOT contain the
   typed launch script (`for _p in …`, `set -g status off`, `TETHRA_TMUX_EOF`)
   — `launch.ts` wipes screen + scrollback before the mux starts. Block
   state must not list `done` / `export PATH` / `fi` blocks.
3. **Exit the app** (`/exit`, Ctrl+C): the next shell prompt brings the
   prompt panel and block chrome back; `screenApp` false.
4. Vault stays locked → the driver can only reach the lock screen. Never
   use "Recover with keyring" from automation: it sets a NEW master password.

## 1b. Real-stream UI replay (renderer truth)

The Ubuntu QA test (`ubuntu_apt_update_clear_then_typing_works`) saves the
raw byte stream it captured to `target/qa-transcripts/ubuntu-apt-clear.bin`.
Replay it against the live renderer to catch overlay/renderer bugs the
core tests can't see (black screens, stuck covers, dead input box):

```bash
base64 -i target/qa-transcripts/ubuntu-apt-clear.bin -o apps/ui/public/qa-apt-clear.b64
cd apps/ui && npm run dev:web
```

Then in Playwright (or the browser console) on http://localhost:5173:

```js
window.__tethraSkipFixture = true;   // set BEFORE the session opens (reload)
const b64 = (await (await fetch('/qa-apt-clear.b64')).text()).replace(/\s/g,'');
const raw = atob(b64);
for (let i = 0; i < raw.length; i += 1024) {
  window.__tethraFeedB64(btoa(raw.slice(i, i + 1024)));
  await new Promise(r => setTimeout(r, 15));
}
```

The feed hook parses OSC 133 marks and emits block events exactly like the
Rust backend. Assert with `window.__tethraTermDebug(window.__tethraLastSession())`:
viewport shows the prompt, headers exist (`.tethra-block-overlay-header`),
no oversized `.tethra-block-overlay-blank`, and typing mirrors into the
input box (`textarea[placeholder]`, NOT xterm's helper textarea).

Note: xterm's WebGL canvas screenshots BLACK in headless captures — assert
on buffer/DOM state, never on screenshot pixels of the terminal area.

Mandatory replay assertions (each caught a real shipped bug):
1. **Typing mirrors after `clear`**: type in `textarea[placeholder]`; its
   value must show the typed text (clear DISPOSES block markers — the
   mirror must fall back to the cursor row).
2. **Covers follow the shell's marks, never a row's text**: every row on
   which the shell marked a prompt (OSC 133;A) has a
   `.tethra-block-chrome-group` or `.tethra-block-overlay-blank` over its
   midpoint, mid-stream and at the end, and no row without a mark has any
   overlay element over it. Check the second half with `cat` of a transcript
   that holds `root@web1:~# apt update` and `user@host:~$ ls`, and with a
   nested shell that sends no marks (`PS1='root@web1:~# ' bash --norc`, three
   commands, `exit`): every such row stays readable. Run the nested-shell
   check a second time after the outer shell has run one of the same commands
   (for example `ls`) and more than a screen of output has scrolled that row
   away. Compare element rectangles, not `document.elementFromPoint` (the
   blank cover ignores pointer events). Row pixel math: base off
   `.xterm-screen`'s rect (the overlay root sits ~8px above it), cell =
   screenRect.height / term.rows.
   Known to fail until headers are placed by the shell's marks: a prompt row
   left by Enter on an empty line has no cover; in the second nested-shell run
   the nested `ls` row is drawn under the outer `ls` header; a command run
   again after its first run scrolled away is drawn under the first run's
   header (the last two are the todo tests in
   `apps/ui/src/terminal/__tests__/blockCovers.test.ts`).
3. Run the audit BOTH mid-stream (during the running command) and at the
   end — the mid-apt state is where covers historically died.
4. **Header consistency (the user's #1 complaint)**: after replaying
   `qa-apt-full.b64` (preload the submitted commands via
   `__tethraNoteCmd(sid, cmd)` — that simulates the input box), EVERY
   finished command must show a header with ITS OWN text: `ls -a`, the
   sudo rm, `sudo apt-get update`, the echo. Feed at full speed (no
   delays) — burst timing is what broke attribution (whole-queue phase
   flush), and short plain commands ("sudo apt update", "npm run build")
   were once discarded by the directory-listing heuristic.
5. **Torture replay** (`qa-torture.b64`, from `ubuntu_torture_transcript`):
   long fast output, ANSI colors/unicode/emoji, 500-char lines, rapid
   back-to-back Enters, clear mid-stream, big find — preload the 10
   commands via `__tethraNoteCmd`, feed at full burst, assert all 10
   finished blocks carry their exact labels in order.
6. **Slash commands**: with the box empty, typing `/` enters local mode
   (nothing forwarded to the shell — typing `/clear` used to run the
   literal path in bash); `/clear` + Enter runs shell clear AND wipes
   local scrollback; Escape/Backspace exit the mode cleanly.
7. **TUI / agent apps own the screen**: feed A+B+PS1, the command echo,
   then C with NO D, then screen-takeover content (cursor home, clear,
   banner rows, a `> `-style input row, cursor parked mid-screen).
   Assert ZERO overlay elements (headers, groups, blanks) while running —
   block chrome floated into Claude Code's UI when the active header
   anchored to the cursor row. After D + a fresh prompt, chrome returns;
   a plain running command with an intact PS1 row keeps its header.
8. **Retype a previously-run command** (a finished block's exact text):
   the chrome on the CURSOR row must be the active header showing a bare
   `❯` — never the typed text, never a finished block's header. (Finished
   blocks text-matching the live row painted the user's in-progress typing
   into the terminal.)
9. **Output stays, whatever the program is called**: replay a stream of a
   program whose name sounds full-screen but which prints inline, or feed it
   by hand: A+B+PS1, the echo of `top -l 1`, C, six plain rows, D;0 and a
   fresh A+B+PS1. The command row and all six rows are in the buffer after
   the second prompt. (0.5.1 went by the name and erased them.)
10. **A program killed in the alternate screen**: feed C, `ESC[?1049h` and a
    frame, then, with no `ESC[?1049l`, D;137 and a fresh prompt.
    `__tethraDev.term(sid).buffer.active.type` is `normal` after that prompt,
    and the output from before the program is still there.

`window.__tethraTermDebug(sid)` exposes `mirror` and `blockState`
(markers disposed? open phases?) for diagnosing failures.

## 2. UI harness (automated, every UI change)

```bash
cd apps/ui && npm run dev:web   # mock IPC on :5173
```

Drive with Playwright/Chrome tools per `.claude/skills/design-review`.
Covers layout, dialogs, keyboard flows — NOT tmux/SSH truth (see layer 1)
and NOT WKWebView rendering (see layer 3).

## 3. Real-app acceptance (manual, before merge)

`npm run tauri dev`, then on at least one local shell AND two remote hosts:
Warp block chrome renders, input box routes keys, quit → relaunch restores
sessions **with content**, no raw-terminal flashes, drag/⌘K/⌘B work.
