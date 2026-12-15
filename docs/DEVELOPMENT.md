# Development setup

This document covers per-platform build requirements, running test suites, and
the iOS/Android status.

## Prerequisites

- **Rust:** stable toolchain (2024 edition)
- **Node.js:** 22+ (see [`.nvmrc`](../.nvmrc) for the pinned version)
- **System packages:** see per-platform sections below

## Per-platform build setup

### macOS

macOS ships with the system frameworks Tauri needs (WebKit, AppKit). Install
Rust and Node, then:

```bash
# Install Rust (if not already present)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Install Node 22 (via nvm or Homebrew)
nvm install 22
# or: brew install node@22

# Install frontend dependencies
npm install --prefix apps/ui

# Build or run
cd apps/tauri/src-tauri
npx --prefix ../../ui tauri dev      # development with hot reload
npx --prefix ../../ui tauri build    # release bundle (.dmg)
```

No additional system packages are required on macOS.

### Windows

Windows builds require:

- **MSVC build tools** (Visual Studio 2022 Build Tools or the full IDE with
  "Desktop development with C++" workload)
- **WebView2** runtime (ships with Windows 11; download separately for Windows
  10 from [Microsoft](https://developer.microsoft.com/en-us/microsoft-edge/webview2/))

```powershell
# Install Rust
# https://rustup.rs/

# Install Node 22
# https://nodejs.org/ or via nvm-windows

# Install frontend dependencies
npm install --prefix apps/ui

# Build or run
cd apps/tauri/src-tauri
npx --prefix ../../ui tauri dev      # development
npx --prefix ../../ui tauri build    # release bundle (.msi + .exe)
```

**Code signing:** Windows release builds use **Azure Artifact Signing** in CI
when `AZURE_SIGNING_TENANT_ID`, `AZURE_SIGNING_CLIENT_ID`, and
`AZURE_SIGNING_CLIENT_SECRET` are present (see [`docs/UPDATES.md`](UPDATES.md)).
Local builds skip signing.

### Linux

Linux builds require WebKit2GTK and system dependencies. On **Ubuntu 24.04 / Debian**:

```bash
sudo apt update
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  patchelf \
  build-essential \
  curl \
  wget \
  file \
  libssl-dev \
  libgtk-3-dev
```

On **Fedora / RHEL**:

```bash
sudo dnf install -y \
  webkit2gtk4.1-devel \
  openssl-devel \
  gtk3-devel \
  libayatana-appindicator-gtk3-devel \
  librsvg2-devel \
  patchelf
```

On **Arch**:

```bash
sudo pacman -S --needed \
  webkit2gtk-4.1 \
  base-devel \
  curl \
  wget \
  file \
  openssl \
  gtk3 \
  libayatana-appindicator \
  librsvg \
  patchelf
```

Then build as on macOS:

```bash
npm install --prefix apps/ui
cd apps/tauri/src-tauri
npx --prefix ../../ui tauri dev      # development
npx --prefix ../../ui tauri build    # release bundle (.AppImage, .deb)
```

The exact package names vary by distro; CI uses Ubuntu 22.04 (see
`.github/workflows/ci.yml` and `.github/workflows/release.yml` for the
canonical install commands).

## iOS and Android status

### iOS

**Status:** compile check only. No working app today.

- `crates/platform-ios` is a stub.
- CI runs `cargo check -p core --target aarch64-apple-ios` to enforce that
  `crates/core` stays iOS-compatible (no Tauri deps, no platform-specific APIs).
- An `ios-core-check` job in `.github/workflows/ci.yml` gates the guard.

**To run the iOS check locally:**

```bash
# Add the iOS target (once)
rustup target add aarch64-apple-ios

# Check that core compiles for iOS
cargo check -p core --target aarch64-apple-ios
```

No Xcode project exists yet. iOS is architecturally supported (portable `core`
+ `platform-ios` adapter), but the mobile UI and Tauri iOS integration are not
built. Mobile is planned for **M14** (see [`ROADMAP.md`](../ROADMAP.md)).

### Android

**Status:** not started. No Android project, no compile check, no CI job.

The same `crates/core` portability that enables iOS will make Android a port
rather than a rewrite, but no work has started. Android follows iOS in the
roadmap.

## Running tests

### Full local CI check

```bash
scripts/ci-check.sh
```

This script is where the checks are defined: `.github/workflows/ci.yml` calls
its steps one at a time (`scripts/ci-check.sh --step <name>`;
`scripts/ci-check.sh --list` prints them). Two things that CI also runs are not
in it: the suites that need Docker, which are in `scripts/qa-terminal.sh`, and
the [iOS compile check](#ios). It runs:

- `cargo fmt --check`
- `cargo clippy --workspace --all-targets`
- IPC bindings export check (`cargo test -p tethra export_bindings`)
- Tauri import confinement (only `apps/ui/src/lib/ipc.ts` may import
  `@tauri-apps/*`; `ipc.mock.ts` must have zero Tauri imports)
- Frontend build (`npm run build --prefix apps/ui`) + Tailwind utilities check
- A check that no class that only a test names is in the built stylesheet
- Frontend unit tests (`npm --prefix apps/ui test`)
- Recorded terminal sessions hold nothing private
  (`node scripts/replay.mjs check`), and the production parser reads them as
  they say
- `cargo test -p tethra` (the Tauri app crate) and
  `cargo test -p platform-desktop` (local terminals)
- `cargo test -p core --lib --bins` (portable core unit tests)
- `cargo test -p core --test ssh_integration` (the tests of that target that
  need no server; the ones that need the Docker sshd are ignored here and run
  by `scripts/qa-terminal.sh`)
- `cargo test -p tethra-sync-server` (sync server)
- `cargo test -p terminal-metal` (native terminal engine; its renderer tests are
  compiled and run on macOS only)
- `cargo test -p core --test shell_local` (the shell hooks in real zsh and bash,
  on their own and inside tmux)
- On macOS, `scripts/qa-rig.sh`: terminal tabs over ssh and tmux, against the
  Mac's own sshd ([QA.md](QA.md))
- On macOS, the recorded sessions replayed into the UI in WebKit, and in Chrome
  when it is installed (`node scripts/replay.mjs run`)
- Core-must-not-depend-on-Tauri guard (`cargo tree -p core` must not list
  `tauri`, `wry`, or `tao`)

**Note:** `scripts/ci-check.sh` requires Node 22+. It auto-detects Node 22 from
common install paths (nvm, Homebrew) or uses whatever `node` is on `$PATH`. It
also needs `zsh`, `bash` and `tmux`, and fails when one of them is missing (macOS:
`brew install tmux`; Ubuntu and Debian: `sudo apt install zsh tmux`).

Which shells get command blocks, and which stay a plain terminal:
[`SHELLS.md`](SHELLS.md). A live PowerShell check runs when `pwsh` or
`powershell.exe` is on `PATH` (`powershell_hook_marks` in
`cargo test -p core --lib`). Set `TETHRA_REQUIRE_PWSH=1` to fail instead of
skip. Windows CI does that.

### Sync-server tests

```bash
cargo test -p tethra-sync-server
```

The sync server (`crates/sync-server`) has its own unit tests.
`scripts/ci-check.sh` and CI run them (step `test-sync-server`).

### Individual test suites

```bash
# Core library tests (unit + doc tests)
cargo test -p core --lib

# Core binary tests
cargo test -p core --bins

# SSH integration tests that need no server (the others need Docker:
# scripts/qa-terminal.sh)
cargo test -p core --test ssh_integration

# Shell hooks in real zsh and bash (no Docker; about two minutes)
cargo test -p core --test shell_local

# Terminal tabs over ssh and tmux, on a Mac (no Docker; about a minute and a half)
scripts/qa-rig.sh

# Tauri app tests
cargo test -p tethra

# Sync-server tests
cargo test -p tethra-sync-server

# Frontend type check
npm run typecheck --prefix apps/ui

# Frontend unit tests
npm --prefix apps/ui test

# Frontend build
npm run build --prefix apps/ui
```

### Git hooks

Install the pre-push hook once per clone:

```bash
scripts/install-git-hooks.sh
```

This wires `.githooks/pre-push` so `scripts/ci-check.sh` runs automatically
before a push to `main` or `master`, or of a `v*` tag. The hook fails the push
if any check fails. It runs nothing for any other branch, so run the script
yourself before you push one. Commit hooks live in `.githooks/` and are
version-controlled.

## Sync server (optional)

The vault sync server is **optional**. Tethra works with no server (vault stays
device-local), or with a file-based backend (iCloud Drive / Dropbox / git repo),
or with the HTTP backend pointed at a self-hosted `tethra-sync-server`.

**To build and run the sync server:**

```bash
cargo build -p tethra-sync-server --release
./target/release/tethra-sync-server setup
```

See [`docs/milestones/M6.md`](milestones/M6.md) for the sync server architecture
and [`docs/UPDATES.md`](UPDATES.md) for the updater (which is separate from sync).

The production sync server runs on **Azure Container Apps** (`tethra-sync`) with
an **Azure Files** mount for `/data` (see [`docs/AZURE.md`](AZURE.md)).

## Troubleshooting

### "No space left on device" in CI or Docker

The SSH integration tests (`cargo test -p core --test ssh_integration`) run a
`linuxserver/openssh-server` container. If the Docker daemon's disk is full,
prune old images:

```bash
docker system prune -a
```

### Missing WebView2 on Windows 10

Download and install the **WebView2 Runtime** from
[Microsoft](https://developer.microsoft.com/en-us/microsoft-edge/webview2/).
Windows 11 ships with it pre-installed.

### "Cannot find module '@tauri-apps/api'" in the frontend

Run `npm install --prefix apps/ui` to install frontend dependencies.

### Tauri build fails with "linker `cc` not found"

Install the Rust toolchain and a C compiler:

- **Linux:** `build-essential` (Debian/Ubuntu) or `base-devel` (Arch)
- **macOS:** Xcode Command Line Tools (`xcode-select --install`)
- **Windows:** MSVC Build Tools (Visual Studio 2022)
