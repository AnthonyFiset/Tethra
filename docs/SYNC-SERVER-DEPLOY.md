# Sync server deployment

This document explains how a sync-server image gets from the CI workflow to the
running Azure Container App, and how to roll back.

## Image build (CI)

The `.github/workflows/sync-server-image.yml` workflow runs on:

- Push to `main` when files in `crates/sync-server/`, `crates/core/`, or the
  workflow itself change
- Manual workflow dispatch

The job:

1. Builds `crates/sync-server/Dockerfile` (multi-stage Rust image)
2. Tags the image with `:latest` and `:SHA` (first 7 chars of the commit SHA)
3. Pushes to **Azure Container Registry** (`tethraacr.azurecr.io`) when
   `ACR_LOGIN_SERVER`, `ACR_USERNAME`, and `ACR_PASSWORD` secrets are present
4. Skips the push (but still builds) when ACR secrets are absent, so forks stay
   green

**Important:** The workflow does **not** deploy. It only builds and pushes the
image. The Container App (`tethra-sync`) must be updated separately.

## Deployment (manual today)

**Status:** deployment from ACR to the Container App is **manual**. No
auto-deploy on image push exists today.

**To deploy a new image:**

1. Confirm the CI workflow completed and pushed the new image to ACR. Check the
   **Actions** tab on GitHub for a green `sync-server-image` run.

2. Find the image SHA from the workflow run, or list tags in ACR:

   ```bash
   az acr repository show-tags \
     --name tethraacr \
     --repository tethra-sync-server \
     --orderby time_desc \
     --output table
   ```

3. Update the Container App to use the new image:

   ```bash
   az containerapp update \
     --name tethra-sync \
     --resource-group tethra-prod \
     --image tethraacr.azurecr.io/tethra-sync-server:latest
   ```

   Or deploy a specific SHA tag:

   ```bash
   az containerapp update \
     --name tethra-sync \
     --resource-group tethra-prod \
     --image tethraacr.azurecr.io/tethra-sync-server:a1b2c3d
   ```

4. Verify the new revision is running:

   ```bash
   az containerapp revision list \
     --name tethra-sync \
     --resource-group tethra-prod \
     --output table
   ```

   The active revision shows `True` in the `Active` column.

5. Check the logs to confirm the new version started cleanly:

   ```bash
   az containerapp logs show \
     --name tethra-sync \
     --resource-group tethra-prod \
     --tail 100 \
     --follow
   ```

   The first log line after startup prints the version (from `Cargo.toml`):

   ```
   INFO tethra_sync_server: Tethra sync server 0.5.0 starting
   ```

## Rollback

Container Apps keep recent revisions. To roll back to a previous image:

1. List revisions:

   ```bash
   az containerapp revision list \
     --name tethra-sync \
     --resource-group tethra-prod \
     --output table
   ```

2. Activate the revision you want to restore:

   ```bash
   az containerapp revision activate \
     --name tethra-sync \
     --resource-group tethra-prod \
     --revision <revision-name>
   ```

   The revision name has the format `tethra-sync--<suffix>` (e.g.
   `tethra-sync--a1b2c3d-abc123`).

3. Optionally deactivate the bad revision:

   ```bash
   az containerapp revision deactivate \
     --name tethra-sync \
     --resource-group tethra-prod \
     --revision <bad-revision-name>
   ```

**Note:** Deactivation is not required. Multiple revisions can be active at once
with traffic split between them, but the default is 100% to the most recently
activated revision.

## Health check

The sync server exposes `GET /healthz`, which returns:

```json
{
  "status": "ok",
  "version": "0.5.0"
}
```

After deployment, verify the endpoint is reachable:

```bash
curl https://<container-app-url>/healthz
```

**The actual hostname is not in this public doc.** Ask the maintainer or check
Azure Portal → Container Apps → `tethra-sync` → **Application Url**.

## Environment variables

The Container App is configured with these environment variables (see
`docs/AZURE.md` for details):

- `TETHRA_SYNC_LISTEN` (or `TETHRA_SYNC_ADDR` + `TETHRA_SYNC_PORT`): bind address
- `TETHRA_SYNC_DATA`: data directory (Azure Files mount at `/data`)
- `TETHRA_SYNC_ALLOW_ENROLL`: `true` for open enrollment (prototype only)
- `TETHRA_SYNC_TOKEN`: legacy bearer token (optional; device auth is preferred)
- `TETHRA_SYNC_CLIENT_URL`: the desktop app's URL (for CORS)
- `TETHRA_SYNC_REDIS_URL` (optional): Redis for device sessions and the sign-in
  rate limit. Use `rediss://` and port 6380 for Azure Cache for Redis, with the
  access key percent-encoded. Leave it unset to keep both in memory. Store the
  value in Key Vault (`tethra-kv`) and reference it from the Container App.
  The server will not start if the variable is set and Redis cannot be reached.
- `TETHRA_SYNC_DATABASE_URL` (optional): Postgres for the device verifier.
  A missing `sslmode` becomes `require` (the connection is encrypted and the
  certificate is not checked). Set `verify-ca` or `verify-full` on the URL
  when the certificate should be checked. Leave it unset to keep `device-auth.json`.
  An existing file is copied in once if the table is empty. The server will
  not start if the variable is set and Postgres cannot be reached. Store the
  URL in Key Vault, same as Redis.
- `TETHRA_SYNC_WEBPUBSUB_CONNECTION`: optional connection string for Web PubSub
  resource `tethra-pubsub`. Unset on a self-hosted server; alerts then use
  `GET /v1/alerts/stream` on this process. Do not put the value in `config.toml`
  or in this repo. Leave `TETHRA_PUBSUB_HUB` unset (the hub name is `alerts`).
- `TETHRA_SYNC_ASSIST_ENDPOINT` (optional): base URL of an OpenAI-compatible
  chat completions API, including the version path. Placeholder:
  `https://RESOURCE.openai.azure.com/openai/v1`. The server posts to
  `{endpoint}/chat/completions` and sends the key in the `api-key` header.
  Do not put the real host in this repo.
- `TETHRA_SYNC_ASSIST_MODEL` (optional): deployment name sent as the `model`
  field. Write it here as `DEPLOYMENT`.
- `TETHRA_SYNC_ASSIST_KEY` (optional): upstream API key. Set it as a Key Vault
  reference, never as a committed value and never in `config.toml`.

All three Assist variables must be non-empty or built-in Assist stays off:
`GET` and `POST` `/v1/assist` return 503. The route requires a device session
or the legacy bearer even when enrollment is open. Per-device request and
token counters use Redis when `TETHRA_SYNC_REDIS_URL` is set, and the
process's memory otherwise.

To turn Assist on in production, without writing the secret or the host here:

1. In Key Vault, create a secret whose value is the upstream API key.
2. Set `TETHRA_SYNC_ASSIST_KEY` to a Key Vault reference of that secret.
3. Set `TETHRA_SYNC_ASSIST_ENDPOINT` to `https://RESOURCE.openai.azure.com/openai/v1`
   (that string is the shape, not a real host) and `TETHRA_SYNC_ASSIST_MODEL`
   to `DEPLOYMENT`.
4. Restart the revision. A signed-in device should then get
   `{"available":true}` from `GET /v1/assist`.

`GET /v1/events` is a device-authenticated server-sent event stream. After a
push, a connected device is told the new cursor and the item count (never
vault plaintext) and pulls immediately. With Redis configured, every replica
hears it. Without Redis, only devices on that one process do. The desktop app
keeps its 5-minute poll when the stream is missing. Container Apps may close a
long response; the app reconnects when that happens. No new environment
variable. Agent alerts are a separate stream (`GET /v1/alerts/stream`) and do
not ride this vault-changed event.

One-time hub setup, done by a person, not by this repo: in Web PubSub
`tethra-pubsub`, create a hub named `alerts` and do not attach an event
handler. Copy the connection string into the Container App setting named
above. Deploying a new sync-server image is still a separate manual step.

**Never commit these values to this repo.** They are set in the Container App's
configuration in Azure Portal.

## Data persistence

The sync server's `/data` directory is an **Azure Files** mount
(`tethrastorage` storage account, `tethra-sync-data` file share, 100 GiB quota).
Data survives container restarts and re-deployments. Vault ciphertext is
stored here as JSON files. The device verifier is `device-auth.json` in this
share unless `TETHRA_SYNC_DATABASE_URL` is set, in which case the file is
imported once into Postgres and then left alone. Device sessions and the
sign-in rate limit stay in memory unless `TETHRA_SYNC_REDIS_URL` is set; they
are not written to the share.

## Future automation

A GitHub Actions workflow that updates the Container App after a successful
image push would eliminate the manual `az containerapp update` step. This is not
implemented today; deployment is manual.

**Do not add auto-deploy without approval.** A broken image that auto-deploys
can take down the sync server. Manual deployment gives a human a chance to verify
the image works before it goes live.
