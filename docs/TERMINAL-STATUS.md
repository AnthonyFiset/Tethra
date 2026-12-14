# The terminal overhaul: where it stands

**As of 2026-12-14.** v0.6.0 shipped the overhaul this file describes. Blocks on the native Metal engine are still not built. The plan, with the effort, the risks and the test plan, is [`METAL-BLOCKS.md`](METAL-BLOCKS.md). Auto still uses xterm.js while blocks are on. The eight tmux display faults are still those listed under task (d) in `NEXT.md`. `tmux -CC` is in `crates/core/src/terminal/tmux_control` and is **off** unless Settings → Terminal → "Draw tmux panes in Tethra" is on. Off, host and project tabs attach with the client that draws the screen, unchanged. On, new tabs of those kinds attach with control mode: the output pump turns `%output` into the pane's bytes before the terminal and the native engine see them, keys go back as `send-keys -H`, and a resize is `refresh-client -C`. The hole filler is not asked, and columns are counted as in a session without tmux, which is what closes the wrong columns for Hindi, Bengali, Tamil, Malayalam, Burmese and Khmer.

What that does not do yet, on purpose, until it is reviewed: it does not replay tmux's history when a tab comes back (the screen fills from output after the attach), and a pause is continued immediately rather than by fetching the rows tmux held back. The eight faults, replayed as the bytes a control client hands the terminal, are covered by `terminal::tmux_control::session` and `apps/ui/src/terminal/__tests__/controlMode.test.ts`.

**As of 2026-12-13.** Branch `claude/terminal-warp-parity`, with a draft PR into `main`. Not merged, not released. The notes below are the record of that branch at the release.
Read this before you work on the terminal. The other documents answer other questions:

- What changed for a user: [`CHANGELOG.md`](../CHANGELOG.md), "Unreleased".
- How it works, and the traps: [`HANDOFF.md`](../HANDOFF.md), "The terminal after v0.5.1" and "Known landmines".
- How it is tested: [`QA.md`](QA.md). What comes next: [`NEXT.md`](../NEXT.md).

Size against v0.5.1: about 1,230 commits, 92,000 new lines of app code and 80,000 of tests. Nobody can read that line by
line, so the merge rests on the checks below, CI and a person who has worked in it.

## Before the merge, in this order

1. CI on the pull request. Linux runs the full gate. **Windows is built in CI** (`windows-build` in `ci.yml`): the Tauri
   app for `x86_64-pc-windows-msvc`, then `cargo test` of the crates that compile there. No signing, no installer, no
   `latest.json`. Use the app on a Windows machine before release; the job only compiles and tests.
2. A person works in it for a day on a Mac, with their own prompt, plugins and hosts, and goes through "What only a
   person can check" in `QA.md`, section 3 (half an hour).
3. The version in the tree stays 0.5.1. The release of this branch will be **v0.6.0**. Nothing here bumps it.
4. Merge, and **release within days.** The branch fixes security faults of 0.5.1, and the open pull request shows them.

## What was checked, by running it

- `scripts/ci-check.sh` on 92de666: 22 steps passed, with 2,666 frontend tests, all Rust tests, and 47 recorded sessions
  in WebKit and Chrome (94 of 94).
- Linux after that, on bash 5.2 and zsh 5.9 (Rust 1.100). Clippy's `chunks_exact` lint is fixed with `as_chunks`. A bash
  5 shell with `set -u` and a string `PROMPT_COMMAND` reaches its prompt. A tab whose environment has no `USER` is given
  one from `id` before the user's files, so `set -u` does not trip system scripts that read `$USER` (GitHub's
  `ubuntu-latest` is 26.04, and those scripts run there). Closing a local terminal whose program is not reading no
  longer sticks on Linux. The reader waits on the terminal instead of sleeping between reads, so the
  last line is still delivered when the program ends: a read that arrives after the program has
  gone comes back as an error and the line is gone. A pane-state test was starting dash with bash's flags; the pane is bash and the report is
  still read by `sh`. A report can name the shell for a moment while its prompt command runs, so the test waits until
  the foreground program is `sleep`. Ubuntu's zshrc runs `compinit` and can ask a question; the host tests set
  `skip_global_compinit` in the shell's environment and in its `.zshenv`, which is where
  that file looks, and the pane lab does the same, so that question is not asked and does not
  eat the first character typed at the prompt. On bash 5.3 a prompt command that is already an array, as
  Ubuntu 26.04's systemd OSC 3008 integration leaves it, stays out when `PS1` cannot be changed. The shell
  lab drops that integration before the test's own lines, so its sequences are not this app's marks. The
  shell-hook suite passes with `TETHRA_REQUIRE_SHELLS=1` on this machine; the 26.04 run is what found the array.
  A line of 9000 characters is pasted once and the test waits until the command mark says it was cut:
  a prompt drawn again while the line is still being pasted repeats its marks, and on the 26.04 runner
  that was read as the next prompt, so the check saw the previous short command. The hook's cut is unchanged.
  A rig session is the shell behind the port, not the bash script that chooses it, so that shell's
  `SHLVL` is 1. `sshd -T` prints `ListenAddress` with its capitals, the keys file as one field of its line, and on macOS the other keywords as they were written. The check compares them in lower case and accepts the path either way. A default the dump leaves out is not a failure.
  A replay look waits until the rows of the normal buffer have stopped changing, and it waits
  longer than the 300 ms the terminal stays calm before it fills rows it does not have. A look
  taken between steps waits as long as a named one: a shorter rest was a picture of the previous screen.
  Tests that need a Unix shell are not part of the Windows job. The Windows build's unused-import failure on
  `PathBuf` (unix-only) is fixed, and a shell name on `PATH` that is not a shell is not asked to read the hooks.
  The hook files and the Rust sources the tests read stay LF on a Windows checkout,
  and those tests also accept CR LF, so a build there does not embed a CR on every
  line and a check is not thrown by the line ending. The Metal line
  test only uses cells large enough for the margin it measures, and still requires both an odd and an even width.
  The Mac runner installs tmux before the app tests, which require it. A signal
  to the rig's process group is not read as "ps does not run": `ps` is asked from
  a session of its own. The Windows test build does not compile a Unix-only helper
  (`until_quiet`). A replay counts frames for a full second, and waits until that
  second shows a running clock: WebKit's first second can be two or three frames
  and the next the usual rate. A 300 ms slice of headless Chrome on the CI Mac
  falls under the old line while the page is still being painted. The two
  engines take a scenario in turn, so one browser is not the other's missing
  frames. A prompt redrawn from an old pane does not by itself mean the new
  shell can be asked; the completion test accepts that only until the shell's
  own prompt has said what it offers.
- The real Mac app in an isolated copy: `scripts/app-qa.mjs`, 16 of 16, and more than 20 drivers that are not in the
  repository (blocks, typing, splits, tabs, pagers, lost connections, the lock, transfers, slow hosts).
- Random sessions in the real app: short and long output, bursts, `less`, vi, Ctrl+L, zoom, lost connections and locks in
  a random order in one tab, and after each step every printed row compared with what the tab has. This found five faults
  that every reviewer had missed. After a change of `missingRows.ts`, `takenScreen.ts`, `givenBack.ts` or `resync.ts`, do
  that again: build it on `scripts/dev-app.mjs` and `scripts/app-drive.mjs`.
- Two review rounds with 63 findings: 61 fixed, one not seen again, one left (two-line commands in bash 3.2, below). **The
  last fixes (40f46c2, feeb009) have tests, but no reviewer has read them.**
- The vault format and the stamp on tmux sessions (4) are those of 0.5.1. One can go back, and its sessions live on.

## Never checked

The Windows app in use (CI builds and tests it, and does not sign or publish); `scripts/qa-terminal.sh` (needs Docker;
`scripts/qa-rig.sh` passes instead); bash 4, fish, zsh before 5.9; a real input method, VoiceOver, the trackpad, real
sleep, a real coding agent for an hour, real prompt plugins. Bash 5.2 and zsh 5.9 were run on Linux.

## Against Warp

Three judges used it and scored it on 2026-12-12. 100: a daily Warp user would notice no downgrade. 75: only enthusiasts
notice. 50: a tier below, but comfortable. The scores are from before the last rounds of fixes; the final state has none.

| Area | v0.5.1 | Branch |
|---|---|---|
| Looks | 50 | 73 |
| Works | 49 | 65 |
| Commands as blocks | 32 | 68 |
| Prompt box, looks | 34 | 70 |
| Typing and editing | 41 | 57 |
| Colour and themes | 45 | 68 |
| Sessions and SSH | 51 | 66 |

Still missing:

- Blocks, the prompt box and input methods on the native Metal engine (`NEXT.md`, task f).
- The completion list, and suggestions from the shell's own history, outside zsh 5.9 and later.
- Jump hosts, and login with a key from ssh-agent.
- Output filters, bookmarks, changeable shortcuts, scrolling by pixels, pictures in the terminal.

## Known faults

Those that come from tmux are under task (d) in `NEXT.md`. Besides them:

- A folder listing over SFTP that never ends grows in memory until its tab is closed. Recursive downloads have limits.
- Clear while a program prints very fast (a line every 2 to 10 ms) can leave one row made of two lines, 3 to 5 times in 60.
- bash 3.2 on a Mac: a command of two lines becomes two entries.
- Hindi, Bengali, Tamil, Malayalam, Burmese and Khmer stand in wrong columns in tabs that run in tmux. With "Draw tmux panes in Tethra" on, those tabs use the same columns as a session without tmux. The setting is off, so the client that draws the screen still has this.
- `997;1n` was typed once into a new host tab, as if the answer about light and dark had come too late. Not seen again.
- The prompt box says tmux on a host that has none (`shell_integration.rs`).
- Six protections have no test of their own.

## Defaults the owner has not confirmed

They were chosen while building and can be turned round.

- **Keys:** Shift+Cmd+T reopens a closed tab, so New Local Tab is Shift+Cmd+N. Cmd+Up chooses the last command, Cmd+R
  lists commands, Shift+Cmd+O opens links. Option is Meta, except for characters such as `@` that a layout has only
  there. Held keys repeat.
- **Commands:** an empty row between them. Suggestions and the completion list are on. Exit status 130 is grey. Ctrl+L
  keeps the rows above in the scrollback; Clear empties tmux's copy too.
- **Tabs:** a shell that ends closes its tab, whatever its status. Closing a tab with a running program asks. A lost
  connection is tried again after 1, 2, 5, 10, 20 and 30 seconds. An idle host session ends 10 seconds after its tab was
  closed. New tabs and splits take the directory of the tab they come from. The last tabs open again at the start.
- **Lock:** it ends connections and pauses transfers, refuses every command and hides the clipboard. Local shells live on.
- **Safety:** programs may write the clipboard, not read it. A connection is given up after two questions without an
  answer, 30 seconds apart. A login has 30 seconds until the greeting and 60 after it. A folder download stops at 128
  levels or a million entries and skips names that lead out of the folder.
- **Contrast** is raised for the named colours only.

Already decided by the owner: blocks are on by default, and the Metal engine runs only with blocks off.
