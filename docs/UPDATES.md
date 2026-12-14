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

With `TETHRA_UPDATES_ENDPOINT` unset, clients poll GitHub Releases only, the
same list v0.6.0 was built with:

`https://github.com/AnthonyFiset/Tethra/releases/latest/download/latest.json`

That path **excludes prereleases**. Never mark a shipping tag as prerelease.

A release build can try an update service first. `release.yml` passes the
GitHub Actions repository variable `TETHRA_UPDATES_ENDPOINT` into the compile.
It is empty unless a maintainer sets it. The value must be https. Example,
not a real host:

`https://updates.example.com/updates/{{target}}/{{arch}}/{{current_version}}`

`https://updates.example.com/latest.json` is the same manifest without the
version in the path. When the variable is set, GitHub stays the second
endpoint. When it is empty or not https, the app lists only the GitHub URL.
v0.6.0 installs were built without the variable and keep polling GitHub only.

Do not point a release at a host that answers 200 with a page that is not
JSON. The updater does not try GitHub after that. A connection error or a
non-2xx response does fall through.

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

## Update service

`tethra-update-service` (`crates/update-service`) is the process meant for the
`tethra-accounts` App Service. It fetches the GitHub `latest.json` above, caches
it, and serves those bytes at `/latest.json` and at
`/updates/<target>/<arch>/<current-version>`. Signatures and asset URLs are not
rewritten. `/download/<platform>` (a manifest key such as `darwin-aarch64` or
`windows-x86_64-nsis`) redirects to the asset URL in that file, and only when
the URL is https on `github.com` or `githubusercontent.com`. `/healthz` is the
process check.

It listens on `PORT`, then `WEBSITES_PORT`, then 8080. A missing or unusable
manifest is **503**, not a 200 with an error page. The desktop updater tries
the next endpoint after a non-2xx response or a connection error, and it does
not after a 200 whose body is not JSON. A cached copy is served for
15 minutes after its 60 second TTL if GitHub cannot be reached again; after
that the service returns 503 so the client uses GitHub. v0.6.0 installs never
call this host. They keep the GitHub endpoint that was compiled into them.

CI (`.github/workflows/update-service-image.yml`) builds the image and does not
push it. Nothing in this repo deploys it.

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
