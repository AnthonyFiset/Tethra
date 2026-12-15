# Changelog

## Unreleased

### Security

- **Update packages:** the in-app updater now unpacks with `zip` 9.9.0 (it was 4.6.1, through `tauri-plugin-updater` 2.10.1). That closes the critical archive-header mismatch in `zip` 9.0.4 and earlier, where a listing and an extraction could disagree about a file's name.
- **SSH:** `russh` 0.66.1 (it was 0.62.7). A host that sends a certificate is still accepted or refused by the key that certificate is for, so a host you already trust stays trusted. The library no longer grows without a limit on some packets, no longer stalls a channel whose peer announces a packet size of zero, and no longer treats a host certificate as a user login.
- **The app's own build:** Vite 6.4.6, `source-map-js` 1.3.0 and `nanoid` 3.3.20. Tauri is 2.12.7, the newest 2.12 that still links the same GTK as the window-decoration plugin. Window material effects use the same `window-vibrancy` 0.8.1 that Tauri links, so the Mac build does not link that library twice.
- **Compatible fixes in libraries the app already uses:** rustls 0.23.49, tokio 1.54.2, serde_json 1.0.157, pageant 0.2.5, and the patch releases of cookie, url, quinn, rustix, webpki and the elliptic-curve crates. Nothing here changes how a connection, a vault or a terminal behaves.

### Docs

- The handoff, the roadmap and the terminal status now say v0.6.0 shipped on 2026-12-13. Windows-native chrome, command history search, ProxyJump, FleetExec, snippets and cross-device scrollback are v0.7.0. The owner confirmed Shift+Cmd+N, Cmd+R, Shift+Cmd+O, Option as Meta, a tab closing when the shell exits, the lock dropping connections, a write-only clipboard, and the folder-download limits.

### Added

- **A test of the real window on Linux.** WebdriverIO and tauri-driver create a vault, lock and unlock it, add a host, open a local tab and an SSH tab, run a command, copy its output, put the command back with Re-run, and lock again. CI runs it on Ubuntu.

### Fixed

- **A command run beside an open tab no longer overflows the stack in a debug build.** With `russh` 0.66 the future that runs that command is large enough that, with the frames above it, a thread on the usual 2MB stack aborted. Those pieces of the future are boxed, so the stack frame fits again.
- A local program's output is not followed by a blank line. The terminal writer enters a line when it is let go, and doing that as the program exited could land the line in the output.
- **A release waits for CI.** The tag workflow gave up after 30 minutes. The full check now takes 33 to 39 minutes, so v0.6.0 timed out while CI was still running. A tag waits 75 minutes.
- **The pager replays.** A look in `pager-tmux-bash` (WebKit) and `pager-tmux-zsh` (Chrome) was taken while the pager's page was still on screen. A look taken while tmux may still be handing that screen back now waits until those rows have been put back and have stopped changing. What the look has to show is unchanged.
- **A very long pasted line in the shell tests.** The test still requires the shell to say the line was only mentioned. It reads the terminal while the paste is written, and waits up to 90 seconds from the first byte, because a 17,000 character paste was still being drawn when 30 seconds had gone.

### Terminal

- **Blocks on the native Metal engine, design only:** [`docs/METAL-BLOCKS.md`](docs/METAL-BLOCKS.md) is the plan for headers, the sticky header, the prompt box and input methods on the Metal engine. Nothing is implemented. Auto still uses xterm.js while blocks are on, which is the decision of 2026-12-08.
- **tmux control mode, the protocol reader:** `tmux -CC` notifications, including `%output` with its octal escapes, are read in `crates/core/src/terminal/tmux_control`.
- **tmux control mode, the pane:** once tmux speaks, the active pane's bytes are what a terminal would draw, and a resize or a second pane does not drop them. Keys go back as `send-keys -H`.
- **tmux control mode, experimental and off:** Settings → Terminal → "Draw tmux panes in Tethra" is off. With it off, project and host tabs attach as they do today. Turning it on is opt-in, and tabs already open stay as they are.
- **tmux control mode keeps the scrollback:** on attach, and when tmux pauses a pane, the rows it has kept are read with `capture-pane` and drawn before anything newer. A paused pane is continued only after that.

### Updates

- **Updater endpoint:** a release build can try an update service before GitHub Releases. `release.yml` passes the repository variable `TETHRA_UPDATES_ENDPOINT` into the compile. It is empty by default. With it unset, the app lists only GitHub's `latest.json`, the same list v0.6.0 uses. An https value is tried first and GitHub stays second. Minisign checking is unchanged.
- **Update service:** `tethra-update-service` caches the public GitHub Release `latest.json` and serves those bytes unchanged, signatures and download URLs included. `/download/<platform>` redirects to that release's asset. `/healthz` answers while the process is up. It listens on `PORT` (or `WEBSITES_PORT`) for the `tethra-accounts` App Service. Logs are anonymous counts of platform and version. CI builds the container image and does not push it. Installs of v0.6.0 keep polling GitHub Releases directly.

### Sync

- The sync server can keep device sessions and the sign-in rate limit in Redis (`TETHRA_SYNC_REDIS_URL`, including `rediss://` on port 6380). With the variable unset or blank, both stay in memory and the server behaves as before. A configured Redis that cannot be reached stops the process instead of silently falling back. Session keys are a hash of the bearer, so a copy of Redis is not a list of usable tokens. Vault plaintext is not stored there.
- The sync server can store the device verifier in Postgres (`TETHRA_SYNC_DATABASE_URL`, TLS required). With the variable unset or blank, it stays in `device-auth.json`. On the first start with an empty table, an existing file is imported once and then left alone. Enrollment (`TETHRA_SYNC_ALLOW_ENROLL`) is unchanged. The table is one row, the argon2 verifier, never vault plaintext.
- After a vault push, other devices can hear that something changed and pull immediately. The event is the cursor and the item count, never vault plaintext. It goes out on Redis pub/sub when `TETHRA_SYNC_REDIS_URL` is set, and on an in-process broadcast otherwise. `GET /v1/events` is the device-authenticated stream. If that stream is missing, the app keeps the 5-minute poll.
- **The sync server can pass an agent alert to your other devices.** A device that is already signed in posts a ciphertext blob. When `TETHRA_SYNC_WEBPUBSUB_CONNECTION` is set, the server hands that blob to Azure Web PubSub; when it is not set, other devices hear it on a stream from the sync server itself. The server does not learn the host, the project, or what the agent printed. A self-hosted server needs no Azure account for this.
- **Another device of yours can show that alert.** When an agent is waiting, done, or failed, this device encrypts the host label, the state, and the time and posts them. The other device decrypts them and shows a notification. While its vault is locked the notice says only that something happened. Settings → Agents → “Notify my other devices” turns the sending off. The program’s own words stay on the machine that saw them.

## v0.6.0 — 2026-12-13

### Security

- **Folder downloads stay in the folder you chose:** in 0.5.1 a malicious server could write files outside the chosen folder by giving them names such as `../../.zshrc`. Those names are now left out and listed afterwards, symlinks in a downloaded folder are skipped, and a folder download stops at 128 levels or one million entries. A folder without an end no longer ends the app.

### Terminal overhaul

This release rebuilds the terminal after a comparison with Warp. The full list of changes follows below.

- **Prompt box:** a real editor for the line you type, with the shell's cursor, multi-line commands, input methods and emoji.
- **Command blocks:** each command's output is grouped under a header with its exit status, built from signed marks the shell reports rather than guessed from the screen.
- **Suggestions:** earlier commands from the same tab appear dimmed behind the cursor, and in zsh 5.9 and later Tab shows a completion list.
- **New shortcuts:** Shift+Cmd+N opens a new local tab (Shift+Cmd+T reopens a closed tab), Cmd+R lists commands, Shift+Cmd+O opens links, and Option acts as Meta.
- **Reconnect retries:** a lost connection is tried again after 1, 2, 5, 10, 20 and 30 seconds, and host tabs keep their scrollback.
- **Vault idle lock:** it now counts only real user activity, such as a key press, click, scroll or paste, and nothing behind the lock screen can be reached.
- **bash 5.3:** fixes to the shell hook, including on hosts where the prompt command is an array.
- **Windows build in CI:** a build-only Windows check now runs on every pull request and push to main.
- The vault format and the tmux session stamp are unchanged from 0.5.1, so going back to 0.5.1 works.


### Terminal

- **A command's output stays on screen:** 0.5.1 erased it at the next prompt after programs it took for full-screen ones by their name, such as `claude -p`, `top -l 1`, `man -k`, `less` and `more`, and after an agent started from a project had exited. When a command ends, Tethra now only switches off the terminal modes the program left on. A persistent tab created by 0.5.1 keeps the old behaviour until its shell is restarted.
- **A few characters cannot freeze the app:** thirteen of them, in a file shown with `cat` or in what a host prints, had the terminal scroll two billion times, and every tab stood still. Thousands of accents on one letter held it up for seconds.
- **"Clear" in a persistent tab is for good:** only the picture was emptied. What had been cleared, a printed key for example, came back after the next pager, with another size of the window or after an unlock. What tmux has kept goes too now, and what is run right after "Clear" stays, however far away the host is.
- **Killed full-screen programs:** a program that dies in the alternate screen no longer leaves a persistent tab stuck on its last frame, whatever the program is called.
- **Block boundaries after large output:** a command's end mark and its exit status no longer arrive before the end of the output that came before them when more than 64 KiB was waiting to be drawn.
- **Lines that look like a prompt are no longer painted over:** text such as `root@web1:~# apt update` in a file, or the prompts of a shell inside `sudo -i`, `docker exec` or a further `ssh`, vanished as soon as the tab's own shell was back at its prompt.
- **Fewer false "Waiting for you":** an agent that copied more than a few lines of text to the clipboard could be marked as waiting for an answer.
- **Tethra started inside tmux:** its local tabs show command blocks, and a `tmux` command typed in one no longer acts on the tmux that Tethra was started from.
- **A paste of several lines asks first:** when the program in the terminal would run each line as it arrives, the app shows the text, marks what cannot be seen in it and says what it took out. Inside tmux it always asks. The question can be switched off in Settings.
- **Programs cannot read the clipboard unasked:** a program in a terminal may still copy to the clipboard, and the app says so, with the name of the tab when that is not the one in front; reading it is refused unless Settings allows it.
- **A notification says whose words it shows:** a program can ask for one with any text, and that stood there as if Tethra had said it. It is marked as the program's.
- **A file with a question to the terminal types nothing:** after `cat` of a binary file or a recorded session the answer, such as `1R`, stood at the next prompt.
- **Letters and colours come back:** after a killed program or a file that had switched the terminal to line pieces, the next prompt shows letters. Terminal > Reset also gives back colours that a program has changed.
- **Pasted text cannot end the paste by itself:** a text could hide the marker that ends a paste and have the rest of it typed.
- **Commands that start with a slash run:** `/usr/bin/true` was taken for a command of the app and never reached the shell.
- **Keys at the prompt do what they do in a terminal:** Ctrl+Left and Ctrl+Right move by words, Option with a letter no longer leaves stray characters in the line, Shift+Enter adds a line in bash too, Cmd+Z undoes and in zsh Shift+Cmd+Z does it again, Page Up and Page Down scroll, and Cmd with plus, minus and zero changes the size of the text. In a shell with the keys of vi they stay in insert mode.
- **The prompt box has the shell's line and nothing else:** the line a search has found instead of a mix of both, the whole of a command that wraps, and no longer the clock that some prompts have at the right edge.
- **The prompt box shows the shell's cursor:** where it is and in the shape set for the terminal. A click puts it there, Cmd+Left, Cmd+Right, Home and End go to the ends of the line in every shell and editing mode, and text typed over a selection takes its place anywhere in the line.
- **A long command is in view as a whole:** the prompt box wraps it and grows, up to eight rows, without resizing the terminal. What a shell plugin suggests stands behind the cursor in a muted colour.
- **The prompt box says when it does not know:** a command of several lines in a shell that does not tell it, such as the Mac's own bash, and a line that another program has drawn over, are shown by the shell itself and no longer as a piece that looks like all of it.
- **A command of several lines is written in the prompt box:** in zsh, the box shows every line, with its colours and the cursor, from Shift+Enter, a paste or the history. A click, the arrows, selections, Cut, Copy and Undo work in all of it, Cmd with an arrow goes to the ends of the line the cursor is in, and Up and Down go through the lines before they go to the history. Tab opens the list in any of them. Above 16,384 characters the shell shows it, as before.
- **A command that is not whole yet says so:** after an open quote, a here-document or a `for` without its `done`, the prompt box shows what is typed next and says that the shell waits for the rest, and that Ctrl+C gives it up.
- **Escape at the prompt swallows nothing:** it goes to the shell only where it does something by itself, as in vi mode or with a key of yours. Elsewhere zsh and bash took it for the beginning of another key: `echo` became `cho`, and the lines of a paste behind it ran without a question.
- **Ctrl+C on an empty prompt does nothing.** It left an empty prompt behind each time.
- **The line that is typed is in view:** when the shell shows it instead of the prompt box, the terminal scrolls down to it.
- **A half-typed command is back after a restart:** a tab that came back to its session on the host had an empty prompt box until the next command, and no directory. It shows the line that waits there and where it is, and that command has a header. Nothing is typed into the session to find out.
- **Input methods, emoji and dictation work at the prompt:** text composed in Japanese, Chinese or Korean never reached the shell, while the letters typed for it did. It now arrives once, when it is accepted. So does what the emoji picker and dictation enter, and a correction replaces what it corrects. An emoji made of several parts, such as a flag or a family, is passed and deleted as one.
- **A key that is held repeats:** holding `j` in vim moved by one line, because macOS showed its menu of accents instead. Who wants that menu back runs `defaults write app.tethra.desktop ApplePressAndHoldEnabled -bool true`.
- **Selected text in the prompt box can be edited:** typing, Delete, Cmd+X and Cmd+V act on it, and Cmd+C copies it.
- **Text dropped into the prompt box runs nothing:** text with several lines, tabs or hidden characters asks first, as a paste does.
- **The prompt box suggests what you ran before:** the rest of a command from the same tab stands dimmed behind the cursor. The Right arrow, End or Ctrl+E takes it, Option+Right takes a word of it, and Enter never does. The commands are kept in memory until the tab closes and nowhere else; one that begins with a space is not kept. In zsh, where the tab has nothing, the suggestion comes from the shell's own history. It can be switched off, and stays out of the way where the shell suggests something itself.
- **Tab shows a list to choose from:** in zsh 5.9 and later, the prompt box lists what the shell's own completion offers, with its descriptions, above the word. Typing narrows the list, Enter puts the chosen one on the line and runs nothing, and the Right arrow goes into a directory. In other shells, and with the setting off, Tab does what it did before.
- **What you most likely mean comes first in the list of Tab:** what was run before at that place, then the shell's own groups in the order the shell offers them, so that `git che` begins with `checkout` and not with `check-attr`. What puts the same on the line is there once, and when only one is left it is taken without a list.
- **The list no longer covers the folder and the branch:** it opens above the whole prompt box.
- **A command that does not exist is marked while you type it:** in zsh, its name turns red and is underlined, also behind a pipe, `&&` or `sudo`. The shell says so itself, and it is marked only once it is whole.
- **Tab on an empty line types nothing:** bash put the first of all commands there, `\:`, and zsh a tab.
- **A list of the commands of this session:** Cmd+R, or Ctrl+Shift+R on Windows and Linux, opens it above the prompt box, the latest first, each with a sign for how it ended and its age. Typing narrows it, Enter puts a command on the line, and another Enter runs it. In zsh, the shell's own history stands below them, and typing looks through all of it. It needs a shell that tells Tethra which commands it runs, and is kept in memory only.
- **The shell's own history search is readable:** Ctrl+R still belongs to zsh and bash. The prompt box now shows what is looked for, what was found and when nothing was, instead of the shell's raw `reverse-i-search` text.
- **The parts of a command are told apart:** command, options, strings, paths, variables and operators have colours from the terminal's theme, and a quote or bracket that is still open is underlined.
- **A space and a click could freeze the app:** when the shell had not shown the space yet, the prompt box pressed an arrow key for ever.
- **What is typed ahead stays hidden:** on a slow connection a password typed right after Enter could appear in the prompt box.
- **Running a command scrolls down to it.**
- **The shell says which command ran, and proves that it is the shell:** Tethra read the command off the screen, which went wrong for lines that wrap, come out of the history or are completed, and a file shown with `cat` could make up commands, their results and the directory. zsh and bash now send the exact line with every message signed, in local tabs and on hosts, with and without tmux, also in a tab that comes back to its session. Where a shell cannot do that, a block offers nothing that would need the command.
- **Insert and Re-run leave a command as it was:** `echo hi >copy.txt` arrived as `echo hi opy.txt`.
- **Re-run cannot run several lines by itself:** in a shell that does not tell a paste from typing, such as the Mac's own bash, each line of the command ran as it arrived. The app now shows every line and asks first.
- **Copy output takes all of it:** it stopped at the last 20,000 rows and did not say so. It also works while the command runs, and the app says how many lines it copied and whether older ones had already left the scrollback.
- **Fast output in persistent and project tabs has no holes:** tmux passed on only part of it, so `cat` of 1,000 short lines left about 530 in the scrollback and in "Copy output". The missing rows are put back in a moment later, where it is certain that they stood there; elsewhere the app says that rows are missing.
- **A pager leaves nothing behind in a persistent tab:** the pages that `less`, `man` or vim went through stayed in the scrollback, in the place of the rows that were on the screen before, and the commands there lost their headers. Once the program has given the screen back, those rows are there again. The wheel turns the pages of every such program, also of one that another command has started.
- **An editor has the whole window, whatever opened it:** in a persistent tab the prompt box stayed below the editor that `git commit` or `crontab -e` had opened. It makes way now, as it does for an editor started by its name.
- **A command ends after a flood of output:** where tmux threw output away because the app could not keep up, the command behind it could seem to run for ever.
- **"Share block" is called "Copy block":** it goes to the clipboard and nowhere else.
- **Commands keep their status and buttons while `ssh` or `mosh` runs:** the ones before it lost them for as long as it did.
- **The wheel over a command's header scrolls the terminal,** and the header's tooltip shows every line of a long command.
- **Blocks are easier to tell apart:** a line stands between commands, and each header shows the directory, branch, duration and time in columns, at the terminal's font size. A failed command has its own sign and its exit status in words, not only a colour. In a narrow window what does not fit is left out whole and is in the tooltip.
- **An empty row between commands:** each command stands apart from the one above it, in zsh and bash, unless your prompt brings a row of its own. "Space between commands" in Settings switches it off for new tabs.
- **A command starts where its prompt starts:** with a prompt of two or more rows the line between commands stands above the whole prompt, in the middle of the empty row, and the rows of the prompt stay readable.
- **Output stands next to the prompt box:** what does not fill the window stands right above the box, and the empty part is at the top. Scrolling back fills that part first. "Where short output stands" in Settings puts output at the top again.
- **The prompt is shown once:** while the prompt box has the line, the terminal no longer shows the shell's prompt above it. What that prompt says beside the directory and the branch, such as a Python environment or a Kubernetes context, stands in the box's first row.
- **Directory and branch are not said twice:** where a prompt has rows of its own above a command, the command's header leaves them out.
- **A failed command has a red ground,** faint enough to read every colour on, in all themes. A command that was stopped with Ctrl+C is called "stopped" and no longer counts as failed.
- **A way back to the last row:** a button above the prompt box goes there when you have scrolled up, and says how many commands have come since. Cmd+Down does the same, or Ctrl+Shift+Down on Windows and Linux.
- **Headers stay after a change of the window:** they could vanish when a long prompt took fewer rows, while a command of several lines was typed, and in bash inside tmux.
- **The header of a long command stays in view** while its output is scrolled, and one press goes back to its start. It can be switched off.
- **Commands can be chosen with the keyboard:** Cmd+Up goes from the prompt to the last command, the arrows go on from there and Shift takes more; a click on a header does the same. Cmd+C copies what is chosen as plain text, Enter puts the command at the prompt without running it, Shift+F10 opens the menu and Esc goes back. What is typed always goes to the prompt. On Windows and Linux it is Ctrl+Shift+Up. Screen readers get the commands as a list that says how each one ended.
- **Find within one command:** with a command chosen, Cmd+F looks through its rows only and counts only what is found there; a press in the find bar looks through all of the terminal again. "Find in block" in the menu of a command does the same.
- **Every command keeps its header** as long as its rows are in the scrollback. Only the last 80 had one.
- **A command keeps its header when its first lines are gone:** after `seq 1 20000` the header, the status and the actions of the command were gone with the lines that had left the scrollback. Copying its output still says that older lines are missing.
- **Headers stay while an agent draws:** the commands above a program that draws below its own command, such as an AI agent, no longer lose their headers, and neither does the program itself.
- **Find starts where you look:** at the last match on the screen, and Enter goes up from there, Shift+Enter down. It finds what can be seen: a match in a command is marked in its header, and the prompt under a header is no longer counted.
- **The mouse selects across headers:** a drag can begin and end on one, the selected part of it looks selected, and what is copied is the command without its prompt. A double click on a word in a header selects it.
- **A click on the output of a command chooses the command,** as a click on its header does. A second click, Esc or typing lets go of it, and what is typed goes to the prompt.
- **Boxes and blocks in a command of several lines** no longer reach into the lines above and below in its header.
- **The menu in the output has the actions of the command** it is opened on, below the usual entries: copy the command, its output or both, find in it, run it again. Opened with the keyboard it has those of the chosen command, or of the last one.
- **Ctrl+L keeps what was on the screen:** the lines go to the scrollback, with the headers of their commands. `clear` and "Clear" in the menu still empty it.
- **A selection goes with its text:** it stayed on the empty rows when a program erased the ones it was on.
- **No command runs on in a session that has ended:** its header showed "running" and a clock that went on.
- **Commands with joined emoji have a header:** zsh writes the invisible sign that joins a family or a flag as `<200d>`, and the app did not know the command again. The flags of England, Scotland and Wales stand in the prompt box too.
- **Headers stay on their own command in persistent tabs:** after the window changed its size or the tab was connected again, a header could stand on an older run of the same command. Where the app cannot tell, it shows none.
- **Commands in persistent tabs keep their headers when the window changes its width:** tmux breaks the rows anew, and the headers of all commands on the screen were lost.
- **A large paste can be stopped with Esc,** shows how far it is, and no longer freezes the window. Keys typed meanwhile wait until it is over; from the prompt box they used to land in the middle of it.
- **A paste no longer stops the other tabs:** while a program did not read what was pasted into it, other tabs could take no input, and tabs could not be opened or closed.
- **A paste into a program that has just started arrives:** in the first moment after Enter the prompt box took it and it was lost.
- **Links on Windows no longer pass through a command shell:** an address is checked again before it is opened and goes to the browser as it is.
- **Ctrl-b works in persistent tabs:** the hidden tmux kept the key for itself, so vim, less and the shell never got it, and Ctrl-b followed by c opened a second window that nothing in the app shows.
- **zsh prompts on hosts:** options that start-up files such as oh-my-zsh set were undone, so a prompt could show the text `$(git_prompt_info)` and `auto_cd` did nothing.
- **Accents on hosts without a locale:** persistent tabs showed `_` for every letter outside ASCII. Such letters can be typed there as well: the shell took each for two or more.
- **A quiet agent is not waiting for you:** thirty seconds without output rang the bell of a project's tab.
- **Local tabs start like the Mac's own Terminal:** zsh reads `~/.zshenv` and then your other start-up files in their usual order, also when `ZDOTDIR` keeps them elsewhere, and its history is the one in your home directory. It used to be a file of its own in a temporary directory, where what you typed in earlier versions stays. bash starts as a login shell: it reads `/etc/profile` and the first of `~/.bash_profile`, `~/.bash_login` and `~/.profile`, once, and `~/.bash_logout` when you leave. A `~/.bashrc` that none of these reads is no longer read, unless "Login shell" is switched off in Settings. bash tabs on a host are login shells in the same way.
- **The "Login shell" setting works:** it did nothing for zsh and bash.
- **Accents in local bash tabs:** `ls` printed `??` for a letter with an accent.
- **A prompt costs less:** the app no longer starts git for each one to know the branch.
- **Option+Left and Option+Right move by words** also with the command bar switched off; they typed `;3D`.
- **Links open with Cmd+click,** or Ctrl+click on Windows and Linux. Pointing at one shows where it leads, with the host on a line of its own, and says when the text names another host or the link signs in with a user name; that one asks first. Only web addresses open, any other link is copied. The menu of the terminal has "Open link" and "Copy link address". Settings can make a plain click enough.
- **Option types the characters that a keyboard has only there,** such as @, |, { and [ on a German one, which never reached the shell. In Settings Option can also type symbols on both sides or on one.
- **Cmd+A selects everything in the terminal,** and so does "Select all" in its menu. Copied text no longer ends in the blanks that only fill up a row.
- **A full-screen program shows its whole first screen:** vim, less or htop could lose the top lines of it when they started slowly.
- **The mouse works in older programs too:** one that uses the first form of mouse reports never got a click. And an Option+click no longer types arrow keys into the shell.
- **Boxes and prompt symbols join:** boxes, trees and bars are closed from row to row and have straight sides at every font size and line height, in bold and italic text too. Powerline separators, the branch mark and the padlock appear without a Nerd Font.
- **A flood of output loses nothing:** when more than 50 MB of it waited to be drawn, lines were dropped without a word, and in a window out of sight the program crawled. It now waits for the terminal instead, and a tab behind another one costs no drawing.
- **Files dropped on a terminal** or on its prompt box become their paths, quoted for the shell. Nothing runs, and on a host the app says that they are paths of this computer.
- **File paths in a local tab are links on macOS:** hold Command over a path that git, grep, a compiler or a traceback prints, see which file it is, and click to open it at its line. Relative paths are looked up in the folder the command ran in. Files open as text in an editor and are never run. Folders, and files that are not text, are shown in the Finder. On a host, and on Windows and Linux, paths stay plain text.
- **A link can be opened without the pointer:** Shift+Cmd+O, or Ctrl+Shift+O on Windows and Linux, opens the menu at the link nearest to the cursor.
- **Several full colors in one sequence** came out wrong: a digit in the middle of it was doubled.
- **Emoji keep their row in order:** a family, a flag or a skin tone, which is several characters drawn as one, pushed the rest of its line aside. In persistent tabs every emoji now takes the cells that tmux gives it.
- **No character is lost between two pieces of output:** a dash, a bullet or a quotation mark could be missing where the output happened to be cut in the middle of it.
- **A screen reader can read the terminal:** VoiceOver and others get its rows and hear new output. Settings has the switch, under Terminal.
- **Programs learn what terminal they run in and its colours:** editors and agents that ask for the background, the palette or the terminal's name got no answer and guessed. They hear it now, in persistent tabs the colours but the one of the cursor (tmux answers for itself there), and those that want to know are told when the theme changes between light and dark. An answer that comes too late for the program that asked is dropped and not typed at the prompt.
- **The wheel moves less, man and vim as far as it was turned:** each turn moved them by one line, however far it went.
- **`exec zsh` and `omz reload` keep the command blocks and the prompt box:** a shell that takes the place of the tab's own, zsh or bash, here and on hosts, had neither.

### Hosts

- **Coming back to a persistent session types nothing:** reattaching used to press Enter in it, which could run a half-typed command or answer a waiting question. The app now asks the host what the session is doing, beside the terminal and on the same connection.
- **Starting a project:** the launch script was typed into the new shell, and on a Mac it could arrive damaged: the agent did not start, in zsh every time the project had a key, in bash often. The script now goes into a private file on the machine where the shell runs, which the shell removes as it reads it, and one short line is typed. It is typed as soon as the prompt is there. A host where that is not possible gets the script typed as before, and one with no room for any file no longer closes the tab. If the tab is closed before the agent starts, the file with its keys is removed, on a host too. Agents draw inline now, as host tabs do, so what they printed stays in the scrollback, and the input box comes back when an agent that runs without tmux ends. Projects start in fish, csh and nu as well.
- **What a project's agent lacks:** when the project's key cannot be used the app says so, and why. An agent that only your shell's start-up files can find is no longer called missing while it runs.
- **Scrollback of persistent tabs:** of a long output on a host with tmux, and of what an agent printed, nearly nothing was left to scroll back to: of 3,000 lines some 50 to 100. All of it stays now. tmux leaves lines out when many come at once: the app notices, fetches them a moment later, and says so where it cannot. In a tab that is open during the update, from the next time it connects.
- **Keys per project:** an agent could work with the key of another project, or with none, depending on what had been opened before. Each project's agent now gets its own key, and no other session gets it. A tmux server that 0.5.1 started keeps the key it has until it ends. On their way to a host the keys no longer stand on a command line, where other users of that host could read them.
- **Hosts with another login shell than zsh or bash:** with dash the terminal closed as soon as it opened. csh, tcsh, dash and ksh open now, also on a host where tmux cannot start. With csh, tcsh and fish the app can also tell which sessions still run and end them, and it finds tmux.
- **Hosts with a tmux older than 3.3:** the first tab opened on a page with a tmux error, and what was typed went nowhere until that page was closed.
- **A dead connection is noticed within seconds** after the computer wakes up or the network changes. One that merely says nothing is given up after about a minute and a half, so a network that is away for less does not end the shell of a host without tmux.
- **A host is called at all its addresses:** where the first one that its name stands for does not answer, because it is off or the network here has no IPv6, the next is called a second later. Opening a tab failed before the second had its turn.
- **The last words of a program stay on the screen:** when the tmux session of a tab ended, with an agent that had reported a failure for example, all that was left to read was `[exited]`.
- **A persistent tab stays as it was when its connection is lost:** after the computer slept or the network changed, its scrollback and every command in it were gone. The tab now goes on where it was, with a half-typed line and what still runs, and says when output may be missing; "Load missed output" shows it.
- **A tab that comes back shows its history:** after a relaunch, on another computer or opened from the host's card, a persistent tab had one screen and nothing above it, though tmux keeps thousands of lines. They are above the screen now, in their colours, up to 5,000. Settings has fewer or none.
- **The same session on another computer:** where its window has another size, tmux shows both what fits the smaller one, and lines of a long output do not reach the scrollback. The tab says so, and "Use it only here" ends the other ones. What Tethra itself has left on the host after a lost connection is ended when it connects again.
- **On a host without tmux the old output stays on the screen** when the connection is made again, with a line that says that the shell below it is a new one.
- **Ending a tmux session cannot end another one** whose name begins the same.
- **One host out of reach no longer silences the others:** sessions on every other host can ask for attention again, and an agent that began to wait while the computer slept is reported after it wakes up.
- **Tunnels that start with a host** start once, with its first terminal, and stop with its last. Each further tab on the host tried to start them again.
- **A tunnel that has lost its connection** is started again while a tab is open on its host, and says so where that fails. It went on being called active, and every call to its port was closed. It can be stopped while it starts.
- **A host that answers only half is given up:** one that took the connection and never finished the login left its tab at "Connecting" for ever and kept a processor busy. One that gives no terminal says so in the tab instead of showing a prompt that takes no keys.
- **A tab can be closed while its program floods the screen** or does not read what was pasted into it.
- **Fewer logins:** the commands the app runs on a host share one connection instead of logging in each time.
- **A paused upload arrives whole:** "Resume" took the length of the file on this computer for what the host had. Nothing more was sent, and the part that was there was called complete. Uploads and downloads now go on behind what has arrived.
- **Two names that are one on this Mac:** of `Makefile` and `makefile` in a folder on the host, the download kept one and did not say that the other was gone. The first one stays now, and the other is named among what could not be saved.
- **Folders in the file browser:** one that was paused can be sent or fetched again from the list, which used to fail every time. An upload without a fault no longer ends with "1 of 3 failed". A folder that the host keeps closed is left out and named, and all the others arrive. Closing one file browser no longer cancels the transfers of the others.
- **A folder from a host stays in the folder you chose:** the host gives the names of the files in it, and one such as `../../.zshrc` was written where it said. Such names are left out and listed now, a folder without an end no longer ends the app, and a transfer can be stopped while the host still lists.
- **A file name cannot pass for another one:** the file browser marks hidden characters and those that turn the direction of the text, with which `gpj.command` could read as a picture.

### Tabs

- **Cmd+T opens another tab of what is in front:** a local tab beside a local one, another tab at the host of a host's tab, and for a project a shell in its folder. From a local tab it connected to the first saved host, and from a host's tab it only went back to that tab.
- **A new tab and a split start in the folder you are in,** here and on hosts. "New tabs and splits start in" in Settings has the home folder instead.
- **`exit` closes its tab, and no other:** a tab on a host connected again instead, and when one of several tabs ended, the others could lose their sessions. Ctrl-D does the same, also after a command that failed. A shell that something else ends with an error keeps its tab, so that its last lines can be read. Settings has the choice: after a clean exit, always or never.
- **A tab says what became of its session:** a connection that fails keeps its tab and says what went wrong and what helps, with "Try again" and "Edit host". One that is lost is tried again after 1, 2, 5, 10, 20 and 30 seconds, with a countdown and "Connect now", and what was on the screen stays readable meanwhile. A persistent session that was detached can be reattached or ended.
- **Two new hosts at once:** the question about an unknown host key waits for the one before it and names its host. The second one used to take the place of the first while it was being read.
- **Cmd+W closes one tab,** and none behind an open dialog.
- **The tabs come back as they were:** after a relaunch a split was two tabs in a list. Order, splits, zoom, the tab in front and the directories of local tabs are restored, for every window. No command and no output is stored for it. "Open the last tabs again" in Settings switches it off.
- **A page that loads anew keeps its sessions:** when macOS ended the page's process for want of memory, the shells and connections went on with nobody to see or close them, and each tab opened a second one. The tabs take back what is still there.
- **A tab moved to a new window keeps its output,** and cannot get lost when the window is slow to open. Closing that window brings its tabs back to the main one.
- **A further window has one title bar:** on a Mac the system's own stood above the one of the app.
- **Nothing happens to a terminal you cannot see:** with the overview or a dialog in front, Cmd+V pasted into the tab behind it, and "Clear" and "Re-run last command" acted on it.
- **A closed tab can be taken back:** Shift+Cmd+T, or "Reopen" in the notice, brings it back for ten seconds, with the same shell, place and scrollback. New Local Tab, which had that key, is now Shift+Cmd+N.
- **Closing a tab asks when something runs in it.** On a host with tmux the program can go on without the tab, and the host's card lists what is kept there, to come back to or to end. A shell at its prompt is ended with its tab: it used to stay on the host for good. Settings can answer the question once for all.
- **Tabs of one computer can be told apart:** beside its name the list shows what runs in a tab, in the words of the program if it has a title, and at the prompt the directory it is in.

### Splits

- **Keys for panes:** Option+Cmd with an arrow goes to the pane in that direction, and Cmd+D and Shift+Cmd+D split to the right and down, as Cmd+\ and Shift+Cmd+\ still do. On Windows and Linux these are Ctrl+Alt with an arrow, Ctrl+Shift+D and Ctrl+Shift+E.
- **You can see which pane has the keyboard:** the focused pane of a split has a thin accent line around it, and the text in the other panes recedes a little. A zoomed pane keeps its line, and its label, now at the top centre, names the keys that end the zoom.
- **A new pane starts at its own width:** its shell first had the width of another one, and zsh left a `%` above its first prompt. So does the first tab of a window that is narrower than the last one was.

### Light mode, themes and fonts

- **Light mode:** Settings has Light, Dark and Match system. The window, its menus and the terminal change together, and each side keeps the theme chosen for it.
- **Themes for the terminal:** eleven, four of them light: Tethra, Catppuccin, Gruvbox and Solarized in dark and light, Dracula, Nord and Tokyo Night.
- **Themes of your own:** Settings > Appearance takes the theme files of Warp, iTerm2, kitty and Ghostty, chosen there or dropped on the page. Each stands beside the others of its side, dark or light, and can be removed, which asks first. A file it cannot use is refused with the reason.
- **Icons of prompt themes and file lists:** the signs of powerlevel10k, starship, eza and lsd were blank unless the terminal's own font had them. They now come from an icon font that is installed, such as Symbols Nerd Font or MesloLGS NF, whatever font the letters are in.
- **Fonts:** Settings lists the fixed-width fonts of this computer, and any other can be typed by its name; size, line height and weight are beside it. A font that is not installed, or whose letters differ in width, is refused with the reason.
- **Text that cannot be read is corrected:** the terminal's own sixteen colors keep a minimum contrast, also in front of each other, as in a black `FAIL` on red. Settings has the strength.
- **Italic text** has the italic letters of JetBrains Mono. It was drawn slanted.
- **A caret that can be seen:** the bar is two pixels wide instead of one, and the scrollbar widens under the pointer.
- **SF Mono,** the Mac's own terminal font, can be chosen by its name.

### Settings

- **Open files with:** the text editor of macOS, Visual Studio Code, Cursor, Zed or the Finder. Only what is installed is offered.
- **Font size 13 and line height 1.25 can be chosen again:** both were turned into 12.5 and 1 every time they were read. Settings also shows the values in use, after a zoom with the keyboard too, and line height moves in steps of 0.05.
- **Changes reach every open terminal, in every window:** a terminal in another window kept its old font, line height, cursor and scrollback until something there applied the settings again.
- **Settings keeps the keyboard while it works:** checking for updates or changing the window material used to drop the focus, and the next key could land in the terminal behind the dialog.
- **Narrow windows give the terminal their whole width:** the list of sessions lies over it when it is asked for, with Cmd+B or its button, and goes again with a choice, Esc or a click beside it. The window goes down to 420 pixels.
- **"Reset" stands only beside a setting that you have changed.**
- **Smaller things:** a section of Settings opens at its top, small buttons and switches are easier to hit, the file browser writes sizes as the rest of the app does ("512 bytes", "1 KB"), and Home has the keyboard in its search field when it is shown.

### Vault

- **A lock leaves every tab where it is:** it used to close the tabs of every host, with their splits, their scrollback and what stood on the line. The connections still end with the lock. After the unlock each tab connects again by itself and goes on in the same tmux session, the agents of projects too. A file browser is in the same folders and keeps its list of transfers: one that the lock cut off can be taken up again, and what was queued goes on.
- **Typing keeps the vault open:** a key press, click, scroll or paste in any window now restarts the idle lock. Nothing done in a terminal used to count, so a long session ended with the vault locked and every SSH session, file browser and tunnel closed.
- **An idle lock closes its connections within seconds:** SSH sessions, file browsers and tunnels could stay open for half a minute after it.
- **Locking does not wait for a host:** the vault is locked first and its connections are closed after that. A host that took nothing in could keep the vault open, on sleep and screen lock too.
- **A local tab comes back after an unlock:** its shell lived on, but the pane was black and the prompt box typed into a shell nobody could see.
- **Nothing behind the lock screen can be reached:** from the master password, Tab led to the terminal behind it, and a shell of this Mac took what was typed there. The app's shortcuts and menu commands worked as well, among them Settings, the command palette and new terminals, and a form that was open when the vault locked by itself stayed in front.
- **Programs cannot reach past the lock screen either:** what runs in a local terminal goes on, but it can neither read nor fill the clipboard until the vault is unlocked, and no window can type into a terminal or open one.
- **The lock button** locks at once, whatever the hosts do, and leaves local terminals running, as the idle lock always did. It used to end their shells.
- **The app locks when the vault does:** with only local terminals open, an idle lock closed the vault but showed no lock screen.
- **The lock screen comes with the lock:** up to five seconds could pass between an idle lock and its screen, and what was typed meanwhile reached a local shell.
- **An unlock leads back to the tab** that the lock came down on. It used to lead to the list of hosts.
- **A locked vault reaches no host:** a connection that was still open could serve the app's own commands for a while after the lock.

### Native macOS Terminal Engine

- **It looks like the other engine:** a native terminal has the theme, the light or dark mode, the contrast, and the font, weight and size from Settings, and follows them while it is open. It always had the colors of one dark theme and the system's own font.
- **Boxes, prompts and emoji are whole:** in a native terminal heavy, double and rounded lines did not meet at the corners, the arrows and marks of prompt themes were boxed question marks, and flags, skin tones and families fell apart. Lines and prompt signs now fit the cell with any font and line height, and an emoji of several parts is one picture. Curly, dotted, dashed and double underlines look like it and have the colour the program asked for.
- **A drawing fault no longer closes the app:** a native terminal that cannot draw stops after three failed frames and tries again when its size or font changes, while its session goes on. One such fault is gone: jumping to a search result in a pane less than 40 points tall.
- **History survives a split:** splitting, unsplitting or moving a tab cut a native terminal's scrollback to a few hundred lines and cleared a full-screen program.
- **A connection that is lost and made again leaves no second copy of the screen** in the scrollback of a persistent tab. Where output may be missing, a line says so.
- **A new terminal starts at its real size:** on a display that is not Retina it was told a wrong one first.
- **The same rules for pastes and the clipboard as in the other engine,** and a notice when input did not reach the program.
- **Cmd+V on every keyboard layout:** it was recognised by the letter the key types, so it did nothing on Cyrillic, Greek, Arabic, Hebrew, Thai and other layouts.
- **An Enter behind a paste cannot run half of it:** when the paste was cut short, what was typed after it is dropped too, with a notice.
- **Right characters on a full screen:** a screen with many different Chinese or Japanese characters or emoji showed blanks and wrong ones, and stalled while scrolling.
- **Copying keeps every row,** also one that begins with half of a wide character.
- **Reading back stays in place:** text in the scrollback moved away by itself while a program scrolled or deleted lines in part of the screen, above all in persistent tabs, and what was selected there could turn into other lines.
- **Full-screen programs behave as in other terminals:** the older alternate screens (modes 47 and 1047), a soft reset and redraws in one piece work, and a program that dies in the middle of a redraw no longer leaves the pane frozen until its next output.

### Development

- **The real app is tested with `scripts/dev-app.mjs` and `scripts/app-qa.mjs`,** on data, a vault and a home of its own, without a window on the screen. `scripts/app-drive.mjs` drives that copy; a plain `tauri dev` can no longer be driven.
- **A development build keeps to itself:** it ran the JavaScript that any program on the computer sent to port 47811, its dev server answered the whole network, and it served every variable that starts with `TAURI_`, where the key that signs updates is kept.
- **Output no longer doubles in a development build:** a listener that was set up and replaced before the page knew of it stayed, and every event came twice. All of a terminal's output stood there twice then, and text that was typed came out garbled.

## v0.5.1 — 2026-12-08

### Native macOS Terminal Engine

- **Native Metal + CoreText + AppKit terminal:** new `crates/terminal-metal` provides a native macOS terminal engine using Metal GPU instanced rendering, CoreText glyph rasterization with dynamic texture atlas, and native AppKit keyboard/mouse/pasteboard integration (no input method support yet). **Verified on real macOS hardware (MacBook Pro).**
- **Terminal engine selection:** Settings → Terminal → Engine picker with Auto / Native Metal / xterm.js options. On macOS with **blocks UI disabled**, Auto selects the native Metal engine; with blocks enabled (the default), Auto uses xterm.js. On other platforms, Auto always uses xterm.js. The native engine is macOS-only (stub elsewhere).
- **New IPC commands:** 15 new `native_terminal_*` Tauri commands for attaching, resizing, input, clipboard, search, and disposal. These commands handle the bridge between the React UI and the Rust terminal manager.
- **Copy/paste and shortcuts improvements:** overhauled macOS copy/paste handling, keyboard shortcuts, and agent rendering integration.
- **TUI cleanup:** improved cleanup of TUI state and screen debris on coding agent exit.
- **Output pump tuning:** increased buffer from 256 KiB to 1 MiB and reduced flush interval from 8ms to 6ms for improved throughput.

### Terminal UI

- **Command bar & block headers ON by default:** Warp-style command blocks with OSC 133 chrome headers are the default on all platforms. Users can opt into direct terminal mode (no blocks) in Settings → Terminal → Command blocks.
- **Blocks UI + Metal engine:** When blocks are enabled (default), sessions use xterm.js even on macOS to render the block chrome. Users who want the native Metal engine on macOS can disable blocks in Settings.

### tmux Integration

- **Version 4:** Attaching to a session kills any sessions stamped with integration version 3 or older (including running agents). This ensures OSC passthrough marks work correctly and eliminates stale sessions from pre-passthrough tmux.

### Removed

- **v0.5.0 terminal workarounds:** post-attach scrollback sweep, sync-block ED2 rewrite, scrollOnEraseInDisplay change, and project tmux config no longer disables alternate screen. These were specific to the v0.5.0 xterm-only implementation.

## v0.5.0

The visual overhaul: Warp-style blocks × Termius-style organization, verified
in the real app (WKWebView), not just the browser harness.

- **Command blocks:** every command renders as a block with a chrome header
  (cwd · duration · time · command) via OSC 133 shell integration — bash menu
  completion, optimistic echo, masked input, apt/npm streams, and `/clear` all
  block-correct under a torture QA suite.
- **Invisible tmux persistence:** every host tab is a named tmux session that
  survives the app closing; reattach looks like Warp, not like tmux (status
  off, passthrough marks, stale-session migration, no reattach duplication).
- **Full-screen apps own the session:** Claude Code / vim / htop hide the
  prompt panel and block chrome, which return when the app exits. DEC 2026
  sync-block ED2 rewrite kills the agent-TUI scroll-jump.
- **Terminal rendering correctness:** generated full-cell block-element font
  (`Tethra Blocks`, U+2580–259F) so agent logos and TUI bars render without
  background stripes (xterm 6's renderer takes them from the font, which only
  inks the em); lineHeight default 1.0; FitAddon padding contract fixed so the
  bottom/right rows never clip; post-attach sweep drops tmux replay junk from
  scrollback; viewport pinned to the app background ramp.
- **Home & workspace reorganization:** Overview rail, card language across
  every surface, group cards with filter state, hero live filter, palette +
  menus restyled, session sidebar with SFTP tabs, Finder drag-in uploads
  (through `ipc.ts`), brand-accented native controls.
- **Session restore:** page reload / app restart reattaches project tabs and
  host sessions with ordered PTY writes and intact scrollback sync.
- **Real-app QA harness:** `scripts/app-drive.mjs` + a DEV-only bridge drive
  the live WKWebView (eval, snapshots, native keys, window captures) — the
  mock harness alone no longer gates terminal work (docs/QA.md §1a).

## v0.4.1

- **Settings vs surfaces:** Settings trimmed to preferences only; workflow features promoted to first-class surfaces (Vault, Assist, Agents, Identities) with titlebar nav and command-palette shortcuts.
- **Dialog scrolling:** Every dialog capped at 85vh with a fixed header/footer and a single scrolling body — fixes host form clipping on short windows.
- **Narrow-window nav:** Surface nav collapses to a dropdown below 1000px.
- **dev:web harness:** `npm run dev:web` runs the UI in the browser with deterministic mock IPC for design review and future e2e.

## v0.4.0

- **Windows Authenticode:** installers signed via Azure Artifact Signing (Biz Inbound Inc.) when release secrets are present.
- **Terminal find:** ⌘F (macOS) / Ctrl+Shift+F find bar via `@xterm/addon-search`.
- **SFTP recursive folder transfer:** upload/download directory trees with aggregate progress.
- **Port forwarding:** local (`-L`) and remote (`-R`) tunnels on the host, with auto-start and live session controls.
- **SSH agent forwarding:** per-host opt-in (default off); proxies the local agent into the remote session without reading keys.
