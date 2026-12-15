# Tethra

**Tethra** is an end-to-end encrypted SSH/SFTP vault client that **hosts coding
agents** across your machines — it is not an agent itself.

**Wedge:** persistent `tmux` / `zellij` sessions + vault sync reattach. Start an
agent on one device, resume it on another.

Desktop-first (macOS / Windows / Linux). Architected so mobile can be a port of
`crates/core`, not a rewrite.

## Install

Prebuilt installers: [GitHub Releases](https://github.com/AnthonyFiset/Tethra/releases).

macOS Gatekeeper may require `xattr -cr /Applications/Tethra.app` for unsigned
builds until Developer ID signing lands.

## Build from source

Requirements: **Rust** (stable), **Node 22+** (see [`.nvmrc`](.nvmrc)).

**Quick start (macOS / Linux):**

```bash
git clone https://github.com/AnthonyFiset/Tethra.git
cd Tethra
npm install --prefix apps/ui
cd apps/tauri/src-tauri
npx --prefix ../../ui tauri dev      # development
# npx --prefix ../../ui tauri build  # release bundle
```

**Per-platform setup (Windows, Linux system packages, iOS/Android status):**  
See [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

**Self-hosted vault sync (optional, Tailscale / LAN):**

```bash
cargo build -p tethra-sync-server --release
./target/release/tethra-sync-server setup
```

See [`docs/milestones/M6.md`](docs/milestones/M6.md) and [`docs/UPDATES.md`](docs/UPDATES.md).

## Threat model (short)

| Protects | Does not protect |
|---|---|
| Host metadata at rest (master password) | Compromised remote host or local OS |
| Sync server sees ciphertext only | Active PTY session contents |
| Passwords and private keys sync as ciphertext | Anything you type into a live shell |
| The server never sees the vault key | A leaked updater **private** signing key |
| Assist keys you save sync as ciphertext | A prompt you send with built-in Assist. It reaches the sync server over TLS, then the model; that hop is not end-to-end encrypted. A key you save yourself is sent to your provider, not through the sync server |

Fuller notes: [`SECURITY.md`](SECURITY.md).

## Assist

In a terminal, `# find the 10 biggest files` (or ⌘I / Ctrl+I) asks for one
command. You Insert it or Run it; Assist never runs it alone. A failed
command can suggest a fix, and a selected command can be explained.

Signed in to sync, the provider is **Tethra (built-in)** when the server has
it turned on: nothing to paste. The first request shows that this path is
not end-to-end encrypted. Advanced still takes Azure OpenAI or any
OpenAI-compatible API; that key lives in the vault and, by default, syncs as
ciphertext. Guide: [`docs/ASSIST.md`](docs/ASSIST.md).

## Docs

| Doc | Role |
|---|---|
| [`ROADMAP.md`](ROADMAP.md) | What’s done / what’s next (**only** status board) |
| [`NEXT.md`](NEXT.md) | Current engineering task |
| [`HANDOFF.md`](HANDOFF.md) | Agent brief: landmines, verify, release |
| [`PROJECT.md`](PROJECT.md) | Architecture + hard rules |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | How to contribute (catalogs first) |
| [`docs/ASSIST.md`](docs/ASSIST.md) | Assist: setup, asking, and what is sent |
| [`docs/SHELLS.md`](docs/SHELLS.md) | Which shells get command blocks |

## License

Licensed under the [Apache License 2.0](LICENSE).
