# Shells

Command blocks are not read off the screen. The shell tells the app, with
marks only that shell can sign: where the prompt is, what was typed, how the
command ended, and the directory. A shell with no hook is still a terminal.
The tab says so once — "Command blocks are unavailable for this shell." — and
does not invent blocks.

The hook is injected when the tab starts. Nothing is written into the user's
startup files.

## What each shell can do

| Shell | Blocks, copy, re-run, put the command back | Prompt box | Directory and branch |
|---|---|---|---|
| bash | yes | yes | yes |
| zsh | yes | yes | yes |
| PowerShell 7 (`pwsh`) | yes | one line, from the screen | yes |
| Windows PowerShell 5.1 (`powershell`) | yes | one line, from the screen | yes |
| fish | no | the shell's own prompt | no |
| cmd | no | the shell's own prompt | no |
| sh, dash, ash, ksh, csh, tcsh, nu, xonsh | no | the shell's own prompt | no |

"Prompt box" for bash and zsh is the editor the app draws, with the shell
still owning the line. PowerShell uses that box for a single line. It does
not answer Tab, and it does not describe a line of several lines; those stay
the shell's own. A prompt set by oh-my-posh or starship is left as it is: the
hook calls it and adds the marks around it.

PSReadLine is used when it is loaded. Without it, PowerShell still reports
the command from the plain line reader.

## Where it runs

- **On this machine.** bash and zsh on macOS and Linux. On Windows the local
  tab is `pwsh`, then Windows PowerShell, then `cmd`, whichever is on `PATH`
  first. PowerShell runs in ConPTY. `cmd` is the plain fallback.
- **Over SSH.** The host's login shell. bash, zsh, and `pwsh` / `powershell`
  get the hook. The launcher is a POSIX `sh` script, so this is a host that
  can run `sh` (Linux, macOS, or Windows with a POSIX `sh`). A Windows
  OpenSSH whose only shell is `pwsh` or `cmd`, and which has no `sh`, is not
  started this way.

The directory is read from `.git/HEAD`. `git` is not started for that.

## Still missing

- A shell typed inside another (`bash`, `pwsh`, `ssh host`, `sudo -i`) runs
  inside that command's block. It does not get a hook of its own.
- fish. It reads `config.fish` before any command the app can pass, unless
  `XDG_CONFIG_HOME` is moved, which would hide the user's functions.
- Asking PowerShell to complete a line, or to describe a line of several lines.
- Bracketed paste is reported off for PowerShell.
