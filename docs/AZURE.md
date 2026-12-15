# Azure: what Tethra runs on, and the startup-credit rules

_Updated 2026-12-14 (Redis and PostgreSQL are wired into the sync server; the update service is deployed on `tethra-accounts`. The inventory itself was last read from Azure Resource Manager on 2026-12-08).
Previous revision: 2026-12-08._

This repo is **public**. This file holds resource names, regions, SKUs and how
each one maps to a Tethra feature. It must never hold keys, connection
strings, credit balances, subscription/tenant IDs, IP addresses, or the sync
server's hostname. The private milestone plan (balances, daily spend, clock
dates) lives in `AZURE-PLAN.md` at the repo root, which is **local-only and
gitignored; never commit it**.

**Coding agents:** when a feature needs hosting, a database, a cache, realtime
push, secrets, telemetry, code signing or an LLM, use the Azure resource listed
below for it. Don't add another cloud or a new Azure service without asking the
maintainer, and don't resize, delete or downgrade anything here (see
"Credit rules"). Agents never deploy or change Azure resources; a human does.

## Account

- Owner: **Biz Inbound Inc.** (Microsoft for Startups / Founders Hub
  sponsorship). Signed in as the Biz Inbound maintainer account.
- Everything Tethra uses lives in one resource group: **`tethra-prod`**
  (East US; PostgreSQL is in Canada Central, the static site in East US 2).
- Other groups are Azure-managed: `AzureBackupRG_eastus_1` (VM restore points),
  `NetworkWatcherRG`, and `DefaultResourceGroup-EUS` (default Log Analytics
  workspace plus the Foundry project below).

## Inventory: live vs. wired into code

"Wired" means Tethra code or CI in this repo actually uses it today.

| Resource (type) | Region | SKU / size | Tethra use | Status |
|---|---|---|---|---|
| `tethra-sync` (Container App) + its Container Apps environment (name kept out of the repo) | East US | 0.25 vCPU / 0.5 GiB, min 1 / max 10 replicas | Phase 2 ciphertext-only vault sync (`crates/sync-server`) | **Live, wired** |
| `tethraacr` (Container Registry) | East US | **Premium** (upgraded from Basic 2026-12-07) | Holds `tethra-sync-server` images pushed by `sync-server-image.yml` | **Live, wired** |
| `tethrastorage` (Storage, StorageV2) | East US | Standard_LRS | Azure Files share `tethra-sync-data` (100 GiB quota) mounted as the sync server's `/data` | **Live, wired** |
| `tethra-site` (Static Web App) | East US 2 | Standard | Marketing/download site from `site/`, deployed by `deploy-site.yml` | **Live, wired** |
| `tethra-signing` (Artifact Signing, ex-Trusted Signing) | East US | Basic ($9.99/mo) | Windows code signing in `release.yml`; profile `tethra-public-trust`, subject `CN=Biz Inbound Inc.`, endpoint `https://eus.codesigning.azure.net/` | **Live, wired** |
| `tethra-openai` (Azure OpenAI, S0) | East US | S0 | Supplies the API key that **OpenClaw and Hermes** (the maintainer's agents on `tethra-vm`) use. **Not a Tethra app feature yet** (the app doesn't auto-inject this key). The repo's built-in Azure OpenAI Assist preset (`crates/core/data/assist_providers.json`) is a separate bring-your-own-key option — users paste their own Azure OpenAI key into Tethra's Settings | Live; used by the VM agents, not by app code |
| a Foundry AI Services resource (name kept out of the repo) | East US 2 | S0, GlobalStandard deployments (GPT-5.4 family, DeepSeek V4/V4.1 Flash, Kimi, Mistral, Grok, MAI) | Extra models (GPT-5.4 family, DeepSeek, Kimi, Grok, Mistral, MAI) for the agents on `tethra-vm` | Live, not referenced by repo code |
| `tethra-vm` (Linux VM) | East US | Standard_D4as_v7, Ubuntu 24.04, 256 GB Premium data disk `tethra-vm-data` | Always-on remote host reached over SSH; runs the maintainer's AI agents (Hermes, OpenClaw) against the Foundry models and serves as a real host for Tethra's agent/reattach workflow. Data disk is for nightly agent backups | **Live** (dogfood host, not app infra) |
| `tethra-win` (Windows 11 Pro VM) | East US | Standard_D4as_v7 | The maintainer's personal Windows machine, used for **trading** and possibly other things later. **Not part of the Tethra product**; it does not build, sign or test Tethra. Never wire it into CI or docs as app infra | **Live** (personal) |
| `tethra-pg` (PostgreSQL Flexible Server 18) | Canada Central | Standard_B2s Burstable, 32 GB, no HA | Sync-server device verifier (`device_auth`, one row) when `TETHRA_SYNC_DATABASE_URL` is set. TLS required. The JSON file stays the default. Not the accounts schema | **Live, wired** (set the URL on `tethra-sync`; until then production keeps `device-auth.json`) |
| `tethra-api-plan` (App Service plan, Linux) + `tethra-accounts` (web app) | East US | **B3** | Update manifest and download redirects (`crates/update-service`), deployed and live. Accounts and Stripe stay unbuilt (see [`ACCOUNTS.md`](ACCOUNTS.md)) | **Live, wired** |
| `tethra-pubsub` (Web PubSub) | East US | Standard_S1, 1 unit | Realtime push of ciphertext agent alerts to a user's other devices. Sync-change fan-out is Redis plus SSE, not this resource | Live. **Wired** in the sync server when `TETHRA_SYNC_WEBPUBSUB_CONNECTION` is set. Hub `alerts` is created by a person; code does not create it |
| `tethra-redis` (Azure Cache for Redis) | East US | Standard C0, Redis 6 | Sync-server sessions, sign-in rate limits, and a metadata-only "vault changed" pub/sub (cursor and item count) when `TETHRA_SYNC_REDIS_URL` is set (`rediss://`, port 6380). Unset keeps sessions in memory and the nudge in-process. Never vault plaintext | **Live, wired** (set the URL on `tethra-sync`; until then production stays in memory / in-process) |
| `tethra-kv` (Key Vault) | East US | Standard | Server-side secrets for the Azure-hosted services (sync token, future accounts API secrets). Never readable by the desktop app | Live |
| `tethra-insights` (Application Insights) + its Log Analytics workspace (name kept out of the repo) + `dcr-tethra-vms` (Data Collection Rule, Azure Monitor agents on both VMs) | East US | pay-as-you-go | Telemetry for server-side components and VM monitoring. The desktop app sends **no** telemetry | Live |
| a Recovery Services vault (name kept out of the repo) | East US | RS0 Standard | Daily backup of both VMs | Live |
| `snap-tethra-vm-data-20261207` (snapshot) | East US | Standard_LRS, incremental | Safety snapshot taken before the data-disk resize | Live. **Keep for now**; see "Snapshot decision rule" |
| Networking: `vnet-eastus-1/2`, NSGs, Standard public IPs, `tethra-vm_key` SSH key | East US | Standard | VM connectivity | Live |

## How Tethra features map to Azure

| Feature | Azure piece | Notes |
|---|---|---|
| Vault sync (Phase 2 prototype) | Container App `tethra-sync`, ACR, Azure Files | Server only ever sees ciphertext. **Open enrollment is intentional for now**: the container runs with `TETHRA_SYNC_ALLOW_ENROLL=true`. Don't turn it off or add a token requirement without the maintainer. `serve` refuses to start with neither enrollment nor `TETHRA_SYNC_TOKEN`. Data dir is the Azure Files mount (`TETHRA_SYNC_DATA=/data`). |
| Windows releases | Artifact Signing | Tauri `signCommand` + `artifact-signing-cli`; see [`UPDATES.md`](UPDATES.md). |
| Website / downloads | Static Web App `tethra-site` | Deployed from `site/` on push. |
| Assist | Built-in, via the sync server | A signed-in device uses **Tethra (built-in)** with no key to paste. The server reads `TETHRA_SYNC_ASSIST_ENDPOINT`, `TETHRA_SYNC_ASSIST_MODEL`, and `TETHRA_SYNC_ASSIST_KEY`. The key is a Key Vault secret reference, never a value in this repo. Write the endpoint as `https://RESOURCE.openai.azure.com/openai/v1` and the model as `DEPLOYMENT`. Prompts for this path are plaintext on the sync server over TLS and are not logged. Bring-your-own-key stays as an Advanced override: that key is a vault item and syncs as ciphertext. See [`ASSIST.md`](ASSIST.md). |
| Desktop update manifest | App Service `tethra-accounts` | `tethra-update-service` is deployed and live. It serves GitHub's `latest.json` unchanged and redirects `/download/<platform>`. CI builds the image and does not push it; a human deployed it. The repository variable `TETHRA_UPDATES_ENDPOINT` is set to the updater path `/updates/{{target}}/{{arch}}/{{current_version}}`. v0.6.0 clients keep polling GitHub directly. |
| Sync sessions, sign-in rate limits, and the post-push nudge | Redis `tethra-redis` | Optional. `TETHRA_SYNC_REDIS_URL` on `tethra-sync` (`rediss://`, port 6380, access key URL-encoded). Unset: sessions and rate limits stay in memory, and the nudge is an in-process broadcast (one server still wakes its own devices). The pub/sub payload is the cursor and the item count. The server stores a hash of the session bearer and the client address, never vault plaintext or the auth key. |
| Device verifier | PostgreSQL `tethra-pg` | Optional. `TETHRA_SYNC_DATABASE_URL`. A missing `sslmode` becomes `require` (encrypted, certificate not checked). `verify-ca` and `verify-full` are accepted when the URL sets them. Unset: `device-auth.json` on the Azure Files share. One row, the argon2 verifier. An existing file is imported once when the table is empty. Never vault plaintext. |
| Accounts, billing, entitlements (Phase 2, not built) | App Service `tethra-accounts`, PostgreSQL `tethra-pg`, Key Vault | Keep the vault promise: accounts store identity + entitlements only, never vault plaintext or keys. Waits on a decision about per-vault namespacing and Stripe. Redis above is already used by the sync server; an accounts API would use its own key prefix or its own cache, not the vault. See [`ACCOUNTS.md`](ACCOUNTS.md). |
| Cross-device "agent needs you" alerts | Web PubSub `tethra-pubsub` | The sync server mints a receive-only client token and publishes ciphertext. Payloads are metadata only (host label, state, time, ids), encrypted with a vault-derived key. No connection string, no Azure: the same server streams the ciphertext over SSE. See [`AGENT-ALERTS.md`](AGENT-ALERTS.md) |
| Dogfood host | `tethra-vm` | A remote host, not app infrastructure. `tethra-win` is a personal trading VM and is unrelated to the product. |

## Access (names only; values live in GitHub Actions secrets, Key Vault, or app settings)

- **GitHub Actions secrets:** `ACR_LOGIN_SERVER`, `ACR_USERNAME`, `ACR_PASSWORD`
  (sync image), `AZURE_STATIC_WEB_APPS_API_TOKEN` (site),
  `AZURE_SIGNING_TENANT_ID`, `AZURE_SIGNING_CLIENT_ID`,
  `AZURE_SIGNING_CLIENT_SECRET` (Windows signing).
- **Sync server env:** `TETHRA_SYNC_ALLOW_ENROLL`, `TETHRA_SYNC_TOKEN`,
  `TETHRA_SYNC_DATA`, `TETHRA_SYNC_LISTEN` (or `TETHRA_SYNC_ADDR` +
  `TETHRA_SYNC_PORT`), `TETHRA_SYNC_CLIENT_URL`, optional
  `TETHRA_SYNC_REDIS_URL` (sessions and sign-in rate limits; `rediss://` port
  6380), optional `TETHRA_SYNC_DATABASE_URL` (device verifier in Postgres;
  a missing `sslmode` becomes `require`), and optional
  `TETHRA_SYNC_WEBPUBSUB_CONNECTION` (unset means alert delivery stays on
  the sync server's own event stream). A blank Redis or database URL keeps
  the previous store (memory for sessions, `device-auth.json` for the
  verifier). Leave `TETHRA_PUBSUB_HUB` unset; the hub name is `alerts`.
  Load the URLs and the Web PubSub connection string from Key Vault
  references in `tethra-kv`, not from a file in the repo. Percent-encode
  passwords and the Redis access key (`/` `%2F`, `+` `%2B`, `=` `%3D`).
- **Update service** (no secrets): `PORT` (listen port; if unset, `WEBSITES_PORT`,
  then 8080), `TETHRA_UPDATES_MANIFEST_URL` (default the public GitHub
  `latest.json`), `TETHRA_UPDATES_CACHE_TTL_SECS` (default 60),
  `TETHRA_UPDATES_CACHE_GRACE_SECS` (default 900). Leave `RUST_LOG` unset so
  the process does not log connection details. The image name in `tethraacr`
  is `tethra-update-service`; CI builds it and does not push it. The running
  copy on `tethra-accounts` was deployed by a human. The repository variable
  `TETHRA_UPDATES_ENDPOINT` is set to the updater path
  `/updates/{{target}}/{{arch}}/{{current_version}}`.
- **Future accounts API** (not created yet; proposed names): `DATABASE_URL`
  (tethra-pg), `REDIS_URL`, `WEBPUBSUB_CONNECTION_STRING`, `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `APPLICATIONINSIGHTS_CONNECTION_STRING`. Load them
  from Key Vault references in App Service settings, not from files in the repo.
  Agent alerts do not read `WEBPUBSUB_CONNECTION_STRING`. They read
  `TETHRA_SYNC_WEBPUBSUB_CONNECTION` on the sync Container App.
- Maintainers inspect resources with `az` signed in to the Biz Inbound account.
  Agents get read-only access at most.

## Credit rules (why nothing gets shrunk)

1. **Startup credits cannot buy Marketplace partner models.** Claude in
   Microsoft Foundry is a Marketplace partner offering and credit-based
   subscriptions are excluded; with a card on file the *card* is charged.
   First-party Azure OpenAI works against credits. **Never design anything
   assuming credits can back Claude.** Check how any non-OpenAI Foundry model
   is billed before relying on it.
2. **Milestones are workload-count driven** until the top tier: 5 distinct
   services → $25k, 7 → $50k, 10 + $3k/month spend → $150k. Each counted
   service must spend **at least $1 every day for ~60 consecutive days**; one
   day under $1 restarts its clock. (The 2026-08 plan assumed $1/month; that
   was wrong.)
3. **Milestone 3 grants a one-time two-year credit extension.** Current credit
   expiry is **2027-04-13**.
4. Microsoft counts a workload per Azure **service** (billing service name),
   not per resource, and checks spend daily. Microsoft support's last review
   (case closed 2026-11-17, repeated by the Startups advisor on 2026-12-08)
   named only PostgreSQL, Storage and Trusted/Artifact Signing as qualifying,
   and did not list Virtual Machines, so whether VMs count is unconfirmed. The
   maintainer's own plan (2026-12-07) targets the $50k tier with VMs,
   PostgreSQL, Storage, App Service, Web PubSub, Container Registry (Premium)
   and Redis. AI model usage is deliberately **not** relied on for the count.
   Microsoft has not confirmed a clock start date or the current tier deadline.
   So: **do not downsize SKUs, stop VMs, drop ACR back to Basic, or delete
   these resources**, even if Azure Advisor suggests it. Cost-cutting is the
   maintainer's call only.
5. App Service and Web PubSub should still get real use from Tethra (accounts
   API, alerts). Redis is used for sync sessions and sign-in rate limits when
   `TETHRA_SYNC_REDIS_URL` is set. PostgreSQL is used for the device verifier
   when `TETHRA_SYNC_DATABASE_URL` is set. Wiring the remaining services is
   legitimate roadmap work, not busywork.

## Snapshot decision rule

`snap-tethra-vm-data-20261207` is an incremental Standard_LRS snapshot of the
`tethra-vm` data disk taken before it was grown from 64 GB to 256 GB. It is not
a separate counted workload: snapshots and disks bill under the **Storage**
service, which is already one workload. It adds only cents per day.

- **Keep it** while the resized disk is still new, and while Storage's daily
  spend has little headroom over the $1/day threshold (the file share itself
  costs almost nothing; Storage is carried mostly by the data disk).
- **Delete it only** after a human confirms (a) the resized disk and its
  backups have been healthy for at least a week, and (b) Storage's daily spend
  stays comfortably above $1 without the snapshot. Savings are negligible, so
  there is no urgency.
- Never delete or shrink the data disk to save money; that is what keeps
  Storage above the threshold.

## Planned vs. live, in one line each

- **Live and used by code:** sync Container App, ACR, Azure Files, Static Web
  App, Artifact Signing, Azure OpenAI preset, Redis (sync sessions and sign-in
  rate limits when `TETHRA_SYNC_REDIS_URL` is set), PostgreSQL (the device
  verifier when `TETHRA_SYNC_DATABASE_URL` is set), App Service update service
  (`tethra-update-service` on `tethra-accounts`).
- **Live, wired when its connection string is set:** Web PubSub, for agent
  alerts only. A person creates hub `alerts` and sets
  `TETHRA_SYNC_WEBPUBSUB_CONNECTION` on `tethra-sync`. Code does not change
  the resource.
- **Live, waiting for code:** App Service accounts API, Key Vault
  (server secrets; the Redis, Postgres, and Web PubSub values should be stored here).
- **Live, supporting:** `tethra-vm` (agents), Azure OpenAI key and Foundry models for those agents, backups, monitoring. `tethra-win` is personal (trading), not product.
- **Considered, not created:** Azure AI Search (Basic), scheduled Foundry
  agent jobs on `tethra-vm`.
