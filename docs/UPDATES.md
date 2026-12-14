# Automatic updates

Desktop clients self-update from **GitHub Releases**. CI builds installers,
minisign-signs updater artifacts, uploads `latest.json`, and publishes the
release when every platform finishes. No ThinkPad / sync-host mirror is required
for updates (vault sync over HTTP remains optional and separate).

## Release flow

```bash
node scripts/set-version.mjs 0.6.0
git commit -am "release: 0.6.0"
git tag -a v0.6.0 -m "v0.6.0"
git push origin main
git push origin v0.6.0
# CI: require-ci → matrix builds → undraft release → latest.json live
```

Clients try two endpoints, in order:

1. The update service on `tethra-accounts`:
   `https://tethra-accounts.azurewebsites.net/updates/{{target}}/{{arch}}/{{current_version}}`
2. GitHub Releases, the same URL v0.6.0 already uses:
   `https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json`

The service URL is not a secret. Set `TETHRA_UPDATES_ENDPOINT` when compiling
(a repository variable of that name on the release workflow) to replace the
first URL. The value must be https. An empty or non-https value leaves the
list in `tauri.conf.json`. GitHub stays the fallback either way.

v0.6.0 installs were built with only the GitHub URL. They do not call the
service, and they keep receiving updates from GitHub Releases.

The GitHub path **excludes prereleases**. Never mark a shipping tag as prerelease.
Do not tag a desktop release that lists the service first until that host
returns the updater JSON. The placeholder container answers 200 with an HTML
page, and the updater does not try GitHub after a 200 that is not JSON. A
connection error or a non-2xx response does fall through to GitHub.

## Key rotation note (2026-08-20)

The updater signing keypair was rotated after the previous private key was
exposed. **v0.2.9 and earlier cannot auto-update** to builds signed with the new
key — they still embed the old public key. Install the first post-rotation build
manually on each machine; later updates resume normally.

Do **not** regenerate the keypair again unless it is compromised. Signing
failures are usually a malformed Actions secret or password mismatch.

## Verify a release

```bash
curl -sL https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json \
  | jq '.platforms | keys, (.[].signature | length)'
```

Every platform key needs a non-empty signature length. Download macOS `.dmg`
**through a browser** when checking Gatekeeper (“damaged” often means quarantine
+ missing ad-hoc signature; `curl` alone won’t reproduce quarantine).

## Sync server (vault only)

`tethra-sync-server` still syncs vault ciphertext. Its optional `fetch-updates`
mirror is **retired for the client updater path**. Prefer GitHub Releases for
desktop updates; leave the mirror disabled unless you have a private fork that
needs it.

## Public key

The minisign public half lives in `tauri.conf.json` under `plugins.updater.pubkey`.
The private half is only in GitHub Actions secrets (`TAURI_SIGNING_PRIVATE_KEY` /
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) and the operator’s local
`~/.tethra-updater.key` — never commit it.

## Windows Authenticode (separate from the updater)

Release builds on `windows-latest` sign the app `.exe` and the NSIS installer with
**Azure Artifact Signing** when `AZURE_SIGNING_TENANT_ID` /
`AZURE_SIGNING_CLIENT_ID` / `AZURE_SIGNING_CLIENT_SECRET` are present. Mechanism:
Tauri `bundle.windows.signCommand` → `artifact-signing-cli` (Approach A — signs
both the inner binary and the installer during bundling). Endpoint
`https://eus.codesigning.azure.net/`, account `tethra-signing`, profile
`tethra-public-trust`. SHA-256 digest + RFC 3161 timestamp
(`http://timestamp.acs.microsoft.com`).

This is **Authenticode** for SmartScreen / “unknown publisher”. It does **not**
replace minisign updater signatures — both run in the same job and must stay
independent. Missing Azure secrets skip Authenticode with a notice and still
upload unsigned Windows artifacts (forks stay green). `scripts/ci-check.sh` never
requires signing tooling.
