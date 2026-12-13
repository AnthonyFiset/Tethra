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
  - tmux stays invisible: no status bar, no alternate screen, no prefix
    key (Ctrl-b reaches the program), no bell for silence, and text outside
    ASCII arrives whatever the locale of the login; settings verified on the
    live server — including the fresh-server path (first connect ever on a
    host), which is where the status-bar regression hid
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

It needs a running Docker, the ports 2222 to 2224 and the network: it pulls
two images, installs packages into them and runs `apt`. No other run has
bash 5, Ubuntu's own `apt` and `sudo` and a file system that is not this
Mac's behind an ssh connection.

The shell hooks have a suite of their own that needs no Docker:

```bash
cargo test -p core --test shell_local
```

It runs the hooks in real zsh and bash on a local pty, directly and inside a
private tmux server, and reads what reaches the terminal between a command's
output and the next prompt. It also opens tabs with the command the app sends
to a host, on a tmux server that does not run yet and on ones that release
0.5.1 started from a host tab, a project tab and a tab without shell
integration, and checks what a user would notice of tmux: its settings,
Ctrl-b, bells, the locale, the alternate screen. Every lab prints a line with
the shells, files and locale it met. **Required for any change to the hooks or
to the tmux settings.**
`scripts/ci-check.sh` and CI run it too (step `test-shells`); there a shell that
is not installed is a failure, where the command above skips its tests and
says so.

How a local tab starts has tests of its own, which need no Docker either:

```bash
cargo test -p tethra shell_integration
```

They open each tab twice on a real pty, as the app does and as the system's
own terminal does, with a HOME of their own that holds every start-up file,
and compare which files ran in which order, where the history went and what
the shell says about itself. **Required for any change to
`crates/core/src/terminal/shell_startup.rs` or to
`apps/tauri/src-tauri/src/shell_integration.rs`.** The step `test-tethra` runs
them.

### On a Mac without Docker

```bash
scripts/qa-rig.sh                   # everything, about a minute and a half
scripts/qa-rig.sh zsh:: password    # only the tests whose name contains one of these
```

The Mac is its own host here: `scripts/host-rig.sh` starts the `sshd` of
macOS, as you, on two ports of 127.0.0.1, with zsh behind the first and the
bash 3.2 of macOS behind the second. `crates/core/tests/rig_qa.rs` opens tabs
on both through the app's SSH client and its tmux wrapper. It asks what the
Docker suite asks of tmux, and also that

- a tab without tmux has the same marks;
- a session survives a connection that is cut, and the app learns of the cut;
- nothing is typed into a session when it is attached again;
- a tmux server that runs already gets the app's settings, and its other
  sessions go on;
- a password is not shown, and Ctrl-C ends a program, in tmux and without it;
- a program gets Ctrl-B, the key that is tmux's own elsewhere;
- text in UTF-8 gets through in both directions though no login names a locale;
- the app is told why a tab ended: the shell exited, it was killed, or the
  connection was lost;
- a tab, a command beside it and the file browser are on the same host.

Beyond what a build needs, it asks only for tmux (`brew install tmux`). It
does not run in a sandbox, such as coding tools run their commands in:
neither `ps` nor `sshd` does. `scripts/ci-check.sh` runs it on macOS (step
`rig-qa`), and so does the `macos-terminal` job. It does not take the place of
the Docker run, for what it cannot show:

- Another machine. User, programs and disk are yours, so a file that the app
  should have copied to the host is there already. No Linux, no `apt`, no
  `sudo`.
- A newer bash: the one of macOS has no `PS0` and no arrays in
  `PROMPT_COMMAND`.
- A slow or silent network. Nothing is further away than the next process,
  and a connection that is cut is closed: the app hears of it at once, and
  not only when an answer fails to come.
- Any way in but a key: no password, no jump host, no forwarded agent.

Because the host is your own Mac, the rig is kept apart from what is yours.
It lets in one key, made for it. Its sessions have a `HOME`, a `TMPDIR` and
tmux servers of their own, in one directory, and when one turns out not to,
nothing is run in it. It reads and writes nothing in `~/.ssh`. At the end, and
also when you press Ctrl-C, it stops what it started, by process and never by
name, and deletes that directory. (A program that asks the system where your
home is, instead of reading `$HOME`, gets the real one. `ssh` does: do not run
it in the rig.)

The rig is also a host to try the app on:

```bash
scripts/host-rig.sh up              # prints the ports, the user, the key and the host key's fingerprint
eval "$(scripts/host-rig.sh env)"   # the same as variables: TETHRA_RIG_PORT, TETHRA_RIG_KEY, ...
scripts/host-rig.sh status          # each rig, with its connections and tmux sessions
scripts/host-rig.sh drop [PID]      # cut all connections, or one
scripts/host-rig.sh down
```

Every checkout has a rig and ports of its own. Ports that are taken are
passed over; `--dir` and `--port` choose others. A run of the tests that was
killed outright could not clean up: `status` shows what it has left, and the
command that takes it down.

## 1a. Real Mac app drive (WKWebView + tmux + PTY truth) — REQUIRED for TUI/agent work

The mock harness fakes IPC. It cannot show WKWebView paint, tmux inline
redraws, the typed launch script echo, or the prompt panel's real focus
routing — Claude Code "warped, lines everywhere" shipped through it. Every
change touching agent sessions, TUI handling, the prompt panel, or block
chrome is verified in the REAL app before it is called done.

```bash
node scripts/app-qa.mjs           # start the app, check it, stop it
node scripts/app-qa.mjs --final   # and take what it cannot do yet for a failure
```

Checks with a real zsh, the real IPC and the real WebKit: the app unlocks a
vault of its own, a local shell draws its first prompt, a command gets a block
with its exact text, status and output, a failing one is marked, vim gives the
screen back, a paste of two lines does not run unasked, Cmd+click opens an
address, and a file as text, of two tabs only the one in front has the keys, a
lock and an unlock keep the tab, a tab that prints moves to a window of its own
and back without losing a row, `exit` closes it, a first tab is as wide as its
window, and 3,000 rows printed at once in a project's tab (so through tmux) are
all there. Each line is `PASS`, `FAIL` (with a picture in `target/dev/app-qa/`)
or `MISSING`:
the app says itself that it does not do this yet. A `MISSING` is never a pass.

To look at anything else, start the app and drive it:

```bash
node scripts/dev-app.mjs up                            # build, start, unlock; --visible to see it
node scripts/app-drive.mjs status                      # does the page answer?
node scripts/app-drive.mjs eval 'return dev.sessions()'
node scripts/app-drive.mjs snapshot <sessionId> 80     # viewport + 80 scrollback rows,
                                                       #   overlay DOM, block state
node scripts/app-drive.mjs eval 'dev.clickText("Local terminal"); await new Promise(r=>setTimeout(r,2000)); dev.type("vim"); dev.key("Enter"); return dev.layout()'
node scripts/app-drive.mjs shot out.png                # the page as WebKit draws it
node scripts/app-qa.mjs --running                      # the checks on this app; closes its tabs
node scripts/dev-app.mjs down                          # stop it, delete all it had
```

This app is not your Tethra, and meets nothing of it:

- It has its data, its vault and the home of its shells in a directory of its
  own in `$TMPDIR`, and its secrets in memory. It does not touch the keychain,
  your dotfiles or `~/.ssh`. So no agent is signed in there, and a program is
  found only in the system's directories and those of Homebrew.
- Without `--visible` nobody sees it: no Dock icon, never the active app, and
  every window it opens is transparent and lets clicks through. It needs no
  permission of macOS. The clipboard, dialogs, notifications and the updater are
  stand-ins, and an address or a file that is opened goes into the file `opened` of the
  directory, not to a browser or an editor. It knows no editor but those in the
  `Applications` of its own home. With `--visible` the window, the clipboard and
  the dialogs are real.
- Only the driver reaches it. The two prove to each other that they hold a
  token from a file that only you can read, and all of it is on 127.0.0.1.
- It ends with its launcher, and after two hours at the latest.
- Every checkout has ports and a directory of its own (`--port`, `--dir`).

A plain `tauri dev` cannot be driven any more: it has no token, so its page
asks nobody for work. `scripts/app-drive.mjs serve` and `keys` are gone.

For a host to connect to, `scripts/host-rig.sh up` makes one on this Mac.

`dev` inside `eval` (see `apps/ui/src/dev/bridge.ts`): `sessions()`,
`snapshot(id, {scrollback})`, `screenApp(id)`, `blocks(id)`, `chrome(id)`,
`blockText(id, blockId, "command" | "output")`, `caps()`, `layout()`,
`key(k)` / `type(text)` (dispatched to the focused element with keyCode, so
xterm and the prompt panel both accept them), `paste(text)`, `click(sel)`,
`clickText(text)`, `clickCell(id, col, row, {metaKey})`, `lock()`, `unlock()`,
`picture()`, `console()`.

The app can have several windows there, as yours can (they share what the page
stores, in the home of the copy). Every page asks the driver for work in turn,
so a piece of work for one window has to look where it is first:
`window.__TAURI_INTERNALS__.metadata.currentWebview.label` is `main` or
`workspace-…`. `inWindow` in `scripts/app-qa.mjs` does that.

Mandatory real-app assertions for full-screen apps (each caught a shipped bug):
1. **Launch `claude` in a local shell**: after the first frame `screenApp` is
   true, `layout().promptPanel` is null (panel hidden), and the rows from
   claude's own header down hold ONLY the app's frame — no PS1 row, no
   previous output bleeding through. Commands above it keep their headers.
2. **Project launch on a remote host**: the app puts the launch script into a
   file on the host and types one line that reads it (` . '…/tethra-launch.…'`).
   The scrollback must NOT contain that line, nor the script (`for _p in …`,
   `set -g status off`, `tethra-tmux.`) — `launch.ts` wipes screen +
   scrollback before the mux starts. Block state must list no block for the
   launch. Do it once with zsh and once with bash as the login shell. With two
   projects that have different keys, check that each agent has its own.
   Afterwards the host's temporary directory must hold no `tethra-launch.*`
   and no `tethra-byok.*`, also a minute after a tab that was closed while it
   was starting. (A `tethra-tmux.*` with two dots in its name held keys and must
   be gone too. One with a single dot has tmux settings only; it stays until the
   agent ends, and for good when the tab is closed before that.) Once on a host
   whose `.bashrc` prints a line: the agent has its key there as well. A host
   with no room for a file (`TMPDIR=/nowhere`) gets the script typed, and the
   agent runs there without tmux.
3. **Exit the app** (`/exit`, Ctrl+C): the next shell prompt brings the
   prompt panel and block chrome back; `screenApp` false.
4. Never use "Recover with keyring" from automation: it sets a NEW master
   password.

After a change to how local shells start, compare a local tab with a window of
the system's own terminal. The prompt is the same, and so is `echo "$ZDOTDIR"`.
`echo "$HISTFILE"` names `~/.zsh_history`, or the file your own start-up files
name (Terminal.app shows one per window and adds it to that file later). After
a restart of the app `fc -l` lists what was typed before it.

## 1b. Real-stream UI replay (renderer truth)

What a real shell wrote, replayed into the real UI. Sessions of zsh, bash and
tmux are recorded once, key by key, into
`apps/ui/tests/replay/scenarios/*.json` and replayed on three tiers:

| Tier | What runs | When |
|---|---|---|
| Node | the recorded bytes through the mock backend's mark scanner into real xterm.js and the real block model (`apps/ui/tests/model/replay.test.ts`) | every `npm test`, Linux CI included |
| WebKit | the mock UI in a `WKWebView`, the engine the app runs in: each recorded key is pressed in the input box, then the bytes the shell wrote after it are fed | `node scripts/replay.mjs run`, macOS |
| Chrome | the same page script in headless Chrome | the same command, when Chrome is installed |

```bash
node scripts/replay.mjs run                                 # every scenario, both engines
node scripts/replay.mjs run qa6-slash-zsh --engine webkit   # one scenario, one engine
node scripts/replay.mjs list                                # the scenarios and what is expected of each
```

`run` builds the mock UI, serves it on 127.0.0.1 and stops that server at the
end, also when it is interrupted. Neither engine shows a window or takes the
keyboard. WebKit keeps its data in memory; Chrome gets a profile directory
of its own, which is removed, and is driven over a pipe, not a port. Neither
can reach past this machine: the WebKit page is held to the server it was
loaded from (every other request is blocked before it is made), and Chrome
sends every address that is not local, its own update checks included, to a
closed local port. One line per scenario and engine:

- `PASS`, or `FAIL` with the check and what it saw.
- `KNOWN`: the scenario pins a defect that is not fixed yet, and fails the
  way it was recorded (see the table of known defects below).
- `ERROR`: the replay could not be judged. The page was not being painted
  (fewer than 8 frames in 1000 ms, at the start or at the end: a hidden or
  starved page shows old frames; the count is a full second so a short slice
  of a slow headless clock is not read as a stopped one), it never came to
  rest, or the page script broke off.
  An `ERROR` is never a pass. Only a page that was not being painted gets a
  second try, and its line says so; what was judged stands.
- `SKIPPED`: an engine is not installed. `--require webkit`, which the gate
  uses, turns that into a failure.

The exit code is 1 on any `FAIL` or `ERROR`. The report and a picture of
each replay are in `target/dev/replay/run/` (`--out DIR` for another place).
`--url http://127.0.0.1:PORT/` (or `http://localhost:PORT/`) replays into a
mock server that is already running, `--dev` starts the dev server in place
of the build, and `--port N` (or `TETHRA_REPLAY_PORT`) fixes the port of the
server it starts.

The gate (`scripts/ci-check.sh`) has three steps for the corpus:
`replay-hygiene` (below), `mark-parity` (the events stored with each
recording, directories, branches and command texts included, are what the
app's parser reads from its bytes; the Node tier asserts that the mock backend
reads the same) and `replay-ui` (the command
above with `--require webkit`; off macOS it prints a note and passes).

### What is checked

The mandatory assertions, each of which caught a shipped bug, with the check
that makes it (`scripts/replay/checks.mjs`) and the scenarios that hold it:

1. **Typing mirrors after `clear`**: the input box shows exactly what was
   typed, also when `clear` has disposed the block markers and the mirror
   falls back to the cursor row. Checks `box-mirror`, `screen-text`;
   scenarios `qa1-clear-then-type-*` (zsh and bash, alone and inside tmux).
2. **Covers follow the shell's marks, never a row's text**: every row of a
   finished or idle prompt that still has text is under a header or a cover
   that is opaque (one the prompt can be read through covers nothing), and
   no row without a mark has anything opaque over it. The prompt rows are
   taken from where the shell's marks landed, not from a pattern. Check
   `no-raw-prompt`, which nearly every scenario names
   (`node scripts/replay.mjs show <name>` prints a scenario's checks), and
   check `no-output-cover`; scenarios `prompt-lookalike-output-*`. Not
   recorded yet, so by hand: a nested shell that sends no marks
   (`PS1='root@web1:~# ' bash --norc`, three commands, `exit`). Every such
   row stays readable, also the second time, after the outer shell has run
   one of the same commands (for example `ls`) and more than a screen of
   output has scrolled that row away.
3. **The audit runs mid-stream and at the end**: finished blocks are in
   order, each sits on a prompt of the recording whose command has ended,
   every ended command has its block, no phase is left queued, and "a
   command is running" agrees with the recording. Checks `audit-mid` (after
   every fifth step and at every named look) and `audit-end`.
4. **Header consistency**: every finished command that is still on screen
   shows a header with its own text (a long one may be cut if it ends in an
   ellipsis), its own exit colour and the directory and branch that the shell
   had reported when it ran, on its own prompt. Where the prompt has rows of
   its own above the command, the header leaves directory and branch out. Check `headers-match`; scenarios `plain-commands-*` (local,
   through the SSH wrapper and inside tmux). The recorded Ubuntu `apt`
   session is not converted yet: replay it by hand, see below.
5. **Torture replay**: not converted yet; by hand, see below.
6. **Slash commands**: with the box empty, `/` may begin a command of the
   app (`/clear`), and nothing reaches the shell while what is typed can
   still become one. The character that rules it out sends all of it to the
   shell: `/usr/bin/true` runs. Check `slash-commands`; scenario
   `qa6-slash-zsh`. Not recorded yet: `/clear` followed by Enter, and a path.
7. **Full-screen programs own the screen**: while the alternate screen is
   on there is no header, no cover and no input box. Check
   `tui-owns-screen`; scenarios `qa7-tui-less-*`.
8. **Retyping a command that ran before**: the only chrome on the row being
   typed on is the active header showing its mark alone, never the typed
   text and never a finished block's header. Check `cursor-row`; scenarios
   `qa8-retype-*`.
9. **Output stays, whatever the program is called**: a program whose name
   sounds full-screen but which prints inline keeps its rows, and so does
   the command that started it. (0.5.1 went by the name and erased them.)
   Check `screen-text`; scenarios `qa9-inline-top-*`.
10. **A program killed in the alternate screen**: it never sent the end of
    that screen, and the next prompt is on the normal one all the same, with
    the output from before the program and without its last picture. Checks
    `screen-text`, `tui-owns-screen`; scenarios
    `qa10-killed-in-alternate-screen-*`.

11. **A flood of output**: while a program prints 500,000 lines as fast as the
    page takes them, every press of Ctrl+C reaches the shell within 250 ms,
    and the rows after the flood are the right ones. Checks `answers-keys`,
    `screen-text`; scenario `flood-zsh`.
12. **The window changes its width while a command runs**: the rows are broken
    anew and every header is still on its own prompt. Scenarios
    `resize-running-*` (alone and inside tmux).
13. **A tab comes back to its tmux session** after its connection was lost:
    the app types nothing into the pane, also where a command is half typed,
    and knows whether one is running there. tmux keeps the shell's marks to
    itself, so the app has the shell say again where its prompt ends: the
    terminal goes down by one row and comes back (`blockAsk.ts`; a recipe says
    so with `"asked": true`). The input box then shows the half-typed line, and
    its command has a header like every other. Scenarios `reattach-*`. Not
    covered: a command of several lines that is half typed, and a pane whose
    size another terminal decides. There the box stays empty until the next
    key in zsh, which then tells its line, and until the next prompt in bash.
14. **Pastes**: several lines for a shell that would run them one by one are
    shown and asked about first, and nothing is sent before the answer; a
    shell or a program that takes a paste as one block gets it without a
    question, between the bracketed-paste markers. Checks `paste-asks`,
    `keys-sent`; scenarios `paste-*`.
15. **Wide characters, combining marks and emoji**, in the prompt and in the
    command: the input box, the header and the rows show the same text.
    Scenarios `wide-text-*` and `emoji-spelled-zsh`. (zsh draws the joiner
    inside an emoji such as a family as `<200d>`. The row shows that, and the
    header the command as it was typed.)
16. **What tmux keeps to itself**: a program that prints more at once than
    tmux passes on has every row in the scrollback, once; a pager leaves none
    of its pages there, and the rows of before stay. Scenarios
    `burst-tmux-zsh`, `pager-tmux-*`.
17. **Prompts and commands of other shapes**: a prompt with the branch, with a
    clock at the right edge or of two rows; a command that is wider than the
    window, and one of several lines. Scenarios `gitprompt-labels-zsh`,
    `rprompt-clock-zsh`, `multiline-prompt-*`, `wrapped-command-zsh`,
    `loop-multiline-zsh`.

More checks came out of building the corpus. `keys-sent`: what the UI
sends to the shell for each key is what the recording was made with (Enter
is a carriage return, not a line feed), nothing goes there without a key
except the terminal's own answers to a program, and the UI writes nothing
into the terminal that the shell did not print. `no-output-cover`: no opaque
chrome sits on a row that holds output. Of a prompt that has rows of its own
above the command, `no-raw-prompt` wants the row with the command covered and
`no-output-cover` the rows above it readable. `fresh-frames` is judged for every
replay whether the scenario names it or not.

What the checks on block chrome ask depends on the recording's marks. Any
program can print a mark, so one that the shell did not sign proves nothing.
The hooks of 0.5.1 and before do not sign, and a tmux session that was started
with them goes on sending such marks after an update. The four `old-hooks-*`
scenarios (zsh, bash, zsh inside tmux, and a full-screen program) are such
sessions, recorded with 0.5.1. They have no recipe, so `capture` never replaces
them. There the UI puts nothing over a row, names no command and offers none to
run again: `no-raw-prompt`, `no-output-cover`
and `cursor-row` fail on any header or cover, and `headers-match` asks for one
status rail per finished command, beside its own rows and in the colour of how
it ended, and for the exit status in words where a failed command's row has
room. (The duration and the time follow it where there is more room, as plain
text over cells that are blank.) The judge reads from the recorded bytes
whether the marks carry the scenario's key (`markKey`).

Where the rows stand is judged in every scenario whose marks are signed, with
no name in `expect.checks`: while a prompt waits and nothing is scrolled back,
the last row that says something ends right above the prompt box. A terminal's
own state cannot show that, since its rows stay the same wherever they are
drawn. A failure says `place:`.

A check that had nothing to look at fails: no check passes by not looking.
A scenario that names no check is an `ERROR`, and an item of
`expect.screen` that asks nothing the check knows fails `screen-text`.
Each check has a unit test in which it fails on the change it exists to
catch (`apps/ui/tests/unit/replay-checks.test.ts`).

### Known defects

A scenario whose `expect.status` is `known-defect:<id>` shows a defect that
is not fixed yet. It names the checks that fail because of it
(`expect.fails`). Those must fail and every other check of the scenario must
pass, so the scenario still guards everything else. When a named check
passes again the run fails and says so: the fix lands together with the
edit that turns its scenario into a guard (take the check out of
`expect.fails`; when none is left, set `expect.status` to `required`).

None is known at the moment. One that is found gets a row here: its id, what
goes wrong, its scenario.

### Recording

```bash
node scripts/replay.mjs capture <name>...   # record again from a real shell; --all for every scenario
node scripts/replay.mjs show <name>         # the decoded recording, to read before a commit
node scripts/replay.mjs check               # the hygiene gate
```

This repository is public, and a terminal recording is exactly where a home
path, a host name or a token ends up. Three things keep them out:

- **The rig.** `capture` starts the shell on a pseudo-terminal the way the
  app starts it, with the hook scripts this checkout builds
  (`cargo run -p core --example dump_shell_integration`), in a private
  `HOME` copied from `apps/ui/tests/replay/fixtures/<fixture>/home` to a
  temporary directory outside every repository (the hook would report the
  branch of one around it), with the
  user name and the host name `rig`, a minimal `PATH` and `TZ=UTC`. tmux
  scenarios get a socket directory and a server of their own, which is
  stopped afterwards; the socket the app uses is never opened. It needs
  cargo, python3 and, for the tmux scenarios, tmux. Each scenario records
  the versions it was made with (`captured`).
- **The scrub.** It is the only writer of recorded bytes. It replaces what
  still names the recording machine (the rig's directory, the real home
  path, login, full name and host names, on macOS also the names given to
  the machine in its settings), refuses to write a recording in which a
  leak rule still fires, and stamps what it wrote. A login or host name of
  two or three letters is replaced only where it stands as a word of its
  own, and the gate does not look for it. One of up to seven letters does
  not count where it starts a longer word (`mark` in `market`), and the
  example names the fixtures use (`alice`, `bob`, `carol`) never count: the
  gate must pass for whoever runs it. What was recorded before the scrub
  stays in `target/` and is deleted once the scenario is written. A mark that
  states the length of its text gets the length the text has afterwards.
  Bytes from elsewhere go through `node scripts/replay.mjs scrub <file>`;
  it knows the names of the machine it runs on, not of the one they came
  from, so read those with `show`.
- **The gate.** `check` decodes every committed scenario and reads every
  fixture file. It fails on a path under `/Users/` or under another `/home/`
  than the rig's, a per-user temp path, a working-directory report from
  another host than `rig`, a key, token, password assignment (quoted or
  not, eight characters or more), credential in a URL or an HTTP header,
  private network address, mail address outside the example domains or
  UUID, a mark that carries another key than the fixed test key, the names
  of the machine it runs on and of its user, bytes that changed after the
  scrub, and a missing stamp. It reads the bytes as recorded and with their
  escape sequences removed (a colour change in the middle of a path does
  not hide it), the bytes that were typed, and the file's own text. A file
  in the folder that is neither a scenario nor part of a fixture, and a
  field that it does not know, of a scenario, its `expect` or a recorded
  step, are refused: nothing would decode or judge them. What it finds is
  not printed whole.

To add a scenario, write `apps/ui/tests/replay/scenarios/<name>.json` with
`format`, `name`, `covers`, `shell` (`zsh` or `bash`), `via` (`direct`,
`ssh` or `tmux`), `fixture`, `cols`, `rows`, a `recipe` (the items are
listed in `scripts/replay/scenario.mjs`), `expect` and, where the shell
needs variables of its own, `env`. Then run `capture` on it and read `show`
before committing. `capture` names what is wrong with the file before it
starts a shell. Prompts in fixtures spell `rig@rig` out: zsh and bash read
the login name from the system, not from the environment. The size is free:
a replay keeps the terminal at the recorded one, whatever the pane has, and
lets a full-screen program have the rows of the input box on top, as the
app does.

**After a change to the shell hooks**, record everything again with the one
command `node scripts/replay.mjs capture --all`, read the diff, and run the
replays. Until then `check` names the stale recordings in a `recapture:`
line; `check --strict-stale` makes that a failure.

Each scenario carries `markKey`, the fixed test key its shell was started
with: in the environment for a local shell, in the command for one on a host
or in tmux. The hooks put it into the recorded stream, and the gate refuses a
mark with any other key.

### Transcripts that are still replayed by hand

Three transcripts of real Ubuntu sessions in `apps/ui/public/` are not
scenarios yet: `qa-apt-clear.b64`, `qa-apt-full.b64` and `qa-torture.b64`.
(The first is what `ubuntu_apt_update_clear_then_typing_works` saves to
`target/qa-transcripts/ubuntu-apt-clear.bin`; `base64 -i` that file to
refresh it.) Replay them in the browser console of the mock UI
(`cd apps/ui && npm run dev:web`):

```js
window.__tethraSkipFixture = true;   // set BEFORE the session opens (reload)
const b64 = (await (await fetch('/qa-apt-full.b64')).text()).replace(/\s/g,'');
const raw = atob(b64);
for (let i = 0; i < raw.length; i += 1024) {
  window.__tethraFeedB64(btoa(raw.slice(i, i + 1024)));
}
```

The mock reads marks with the fixed test key of
`crates/core/tests/data/shell_marks_vectors.json`. A transcript recorded with
another key replays like one from a shell without our integration: block
events without the command's text, directory and branch unverified, no line
reports.

Preload the submitted commands with `__tethraNoteCmd(sid, cmd)` (that
stands in for the input box) and feed at full speed, with no delays: burst
timing is what broke attribution. Then every finished command must show a
header with its own text (`ls -a`, the sudo rm, `sudo apt-get update`, the
echo; for the torture transcript all 10 labels, in order). Assert on buffer
and DOM state (`window.__tethraTermDebug(window.__tethraLastSession())`
exposes `mirror` and `blockState`), never on screenshot pixels of the
terminal area: xterm's WebGL canvas screenshots black in headless captures.

## 1c. Glyphs, measured (WebKit, on demand)

Whether lines join from row to row, whether a column is straight and whether a
separator has a seam can only be seen in the pixels WebKit draws. After a change
to the terminal's font, its stylesheet, its renderer or xterm itself:

```bash
node scripts/glyph-rig/rig.mjs            # about five minutes
node scripts/glyph-rig/rig.mjs --quick    # two font sizes, about 90 seconds
node scripts/glyph-rig/rig.mjs columns    # one sheet: joins caps columns boxes directions colours
```

It writes sheets of glyphs into the mock UI, has the WebKit of the replays take
pictures at one and at two device pixels per pixel, and measures them:

| Sheet | Wrong when |
|---|---|
| `joins` | a vertical line is broken anywhere; a line or a field of blocks is weaker at a join than in the middle of a cell (at 2x below 0.99 of its strength, at 1x below 0.95, blocks below 0.92); the cell at 12.5 px is not 7.5 x 17 |
| `caps` | a Powerline separator meets its segment with a colour more than 10 of 255 off |
| `columns` | a line in any column, at 29 sizes, stands elsewhere in one row than in another |
| `boxes` | a corner of a wide box is more than 0.2 device pixels from its side |
| `directions` | a border of a table with Hebrew or Arabic in it is not in its column (6 of 105 are allowed: slanted Arabic is wider than its cells) |
| `colours` | text behind a border has another colour than text without one |

It shows no window, needs macOS with Xcode's command line tools, and says so
where they are missing (exit status 2). It is not a step of the gate. Pictures
and measurements are in `target/dev/glyph-rig/` (`--out DIR` for another place).

Numbers do not see everything: after such a change a person also looks at crops
of the pictures at full size, one device pixel as one pixel or larger. In the
real app, with the web inspector:

- `document.fonts.check('12.5px "Tethra Blocks"', String.fromCodePoint(0x2502, 0xE0B0))`
  is true.
- `measureText` of U+E0B0 on a canvas whose font is `12.5px "Tethra Blocks"`
  and nothing else has a width of 7.5.
- A cell at 12.5 px and line height 1.0 is 7.5 x 17.

The same sheet is the replay scenario `appearance-glyphs`, which holds the text
of every row, not its pixels.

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

What a block's buttons do, in each of those sessions:

- `seq 1 300`, Copy output: 300 lines are on the clipboard, and the strip over
  the terminal says "Copied 300 lines". While `sleep 60` runs after some
  output, "Copy output so far" copies what is there.
- `echo hi >copy.txt`, `sleep 1;cat README.md`, `ls -la 2>cmd.err` and a URL
  that ends in `/cb?code=42`, then Re-run: the same text stands at the prompt,
  and nothing runs before Enter.
- Three lines pasted as one command, then Re-run: nothing runs. Every line can
  be read or copied before any of it reaches the shell.
- **Input at the prompt,** once per release on a Mac with a real keyboard: turn on Japanese (Romaji), type `echo nihon`, Space, Enter, Enter: the first Enter only accepts 日本, the second runs the line. With ABC Extended and Option as "types characters", Option+E then E gives one é. Hold J in vim: the cursor goes on moving. With `defaults write app.tethra.desktop ApplePressAndHoldEnabled -bool true` and the app started again, hold E at the prompt and choose an accent: it replaces the e. Choose an emoji with Control+Command+Space. Dictate a sentence. In each case the box and the terminal show the same line, and nothing runs before Enter.

### What only a person can check

No script here has these: they need a real keyboard and pointer, real sleep, a
slow host or somebody's own set-up. Half an hour, before a release.

1. **Your own prompt and plugins**, in a local tab and on a host: headers stand
   on the line that was typed, and the other rows of the prompt stay readable
   (powerlevel10k, starship, a transient prompt). Tab with fzf-tab or
   zsh-autocomplete and Ctrl+R with fzf or atuin are still the plugin's own.
2. **Sleep.** Run `vim` in one host tab and an agent in another, close the lid
   for five minutes, unlock: the same programs go on and no output is missing.
   Once with each engine (Settings, Terminal).
3. **Quit and open again**, with a half-typed command in a tab of a slow host.
4. **The menus**, with the pointer and with the keys they name: Copy and Paste
   with a command chosen (⌘↑), Find with one chosen, Reopen Closed Tab, Open
   Link, the list of commands (⌘R).
5. **The pointer.** Drag files from Finder into a terminal, the edge of the
   window over a tmux tab, and the line between two panes. Press and leave a
   few buttons.
6. **A long build in a minimized window**: nothing is missing afterwards.
7. **Looks**, dark and light, on a Retina and on an ordinary display, with a
   font of your own, and with "Match system" while macOS changes over. Then the
   same screen in the native engine.
8. **VoiceOver**: the list of commands, the rows of a completion, a notice, the
   question before a paste.
9. **An agent in a tmux tab** for an hour, with emoji in its output.
10. **Windows and Linux.** The terminal overhaul of December 2026 has not been
    built or run on either. Each needs a build that runs the app once.
