# Replay fixtures

Each directory is the private HOME of a recorded shell session.

- `home/` is copied to a fresh directory and becomes `$HOME` of the shell.
- `setup.sh`, when present, runs once in that copy before the shell starts
  (for what cannot be committed, such as a git repository).

The recording rig sets the user name and the host name to `rig` in the
environment. Prompts in these files spell `rig` out instead of asking the
shell (`%n`, `%m`, `\u`, `\h`): zsh and bash read the login name, and bash the
host name, from the system, not from the environment.

A bash of the app is a login shell, so a fixture for it needs a
`.bash_profile`.

Record with `node scripts/replay.mjs capture <scenario>`.
