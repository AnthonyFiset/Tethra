# Azure: what Tethra runs on, and the startup-credit rules

_Updated 2026-12-08 (inventory read from Azure Resource Manager the same day).
Previous revision: 2026-08-21._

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
| `tethra-sync` (Container App) + env `managedEnvironment-tethraprod-*` | East US | 0.25 vCPU / 0.5 GiB, min 1 / max 10 replicas | Phase 2 ciphertext-only vault sync (`crates/sync-server`) | **Live, wired** |
| `tethraacr` (Container Registry) | East US | **Premium** (upgraded from Basic 2026-12-07) | Holds `tethra-sync-server` images pushed by `sync-server-image.yml` | **Live, wired** |
| `tethrastorage` (Storage, StorageV2) | East US | Standard_LRS | Azure Files share `tethra-sync-data` (100 GiB quota) mounted as the sync server's `/data` | **Live, wired** |
| `tethra-site` (Static Web App) | East US 2 | Standard | Marketing/download site from `site/`, deployed by `deploy-site.yml` | **Live, wired** |
| `tethra-signing` (Artifact Signing, ex-Trusted Signing) | East US | Basic ($9.99/mo) | Windows code signing in `release.yml`; profile `tethra-public-trust`, subject `CN=Biz Inbound Inc.`, endpoint `https://eus.codesigning.azure.net/` | **Live, wired** |
| `tethra-openai` (Azure OpenAI, S0) | East US | S0, no deployments yet | Target for the built-in **Azure OpenAI** Assist preset (`crates/core/data/assist_providers.json`) | Live, preset wired, **no model deployed** |
| `anthony-3564-resource` / project `anthony-3564` (Foundry AI Services) | East US 2 | S0, GlobalStandard deployments (GPT-5.4 family, DeepSeek V4/V4.1 Flash, Kimi, Mistral, Grok, MAI) | Models for agents running on `tethra-vm` and Anthony's personal Assist | Live, not referenced by repo code |
| `tethra-vm` (Linux VM) | East US | Standard_D4as_v7, Ubuntu 24.04, 256 GB Premium data disk `tethra-vm-data` | Always-on remote host reached over SSH; runs the maintainer's AI agents (Hermes, OpenClaw) against the Foundry models and serves as a real host for Tethra's agent/reattach workflow. Data disk is for nightly agent backups | **Live** (dogfood host, not app infra) |
| `tethra-win` (Windows 11 Pro VM) | East US | Standard_D4as_v7 | Windows 11 host, most likely for Windows installer/signing and SSH-to-Windows QA (purpose to be confirmed) | **Live** (test host) |
| `tethra-pg` (PostgreSQL Flexible Server 18) | Canada Central | Standard_B2s Burstable, 32 GB, no HA | Reserved for Phase 2 accounts / entitlements. No Tethra schema yet (default DBs only) | Live, **not wired** |
| `tethra-api-plan` (App Service plan, Linux) + `tethra-accounts` (web app) | East US | **B3** | Future accounts + Stripe/entitlements API (ROADMAP Phase 2). Currently runs a placeholder container | Live (2026-12-07), **not wired** |
| `tethra-pubsub` (Web PubSub) | East US | Standard_S1, 1 unit | Planned realtime push: "agent waiting / agent done" notifications to a user's other devices, sync change fan-out | Live (2026-12-07), **not wired** |
| `tethra-redis` (Azure Cache for Redis) | East US | Standard C0, Redis 6 | Planned: rate limiting for sign-in / enroll endpoints, session + entitlement cache for the accounts API | Live (2026-12-07), **not wired** |
| `tethra-kv` (Key Vault) | East US | Standard | Server-side secrets for the Azure-hosted services (sync token, future accounts API secrets). Never readable by the desktop app | Live |
| `tethra-insights` (Application Insights) + `workspacetethraprod*` (Log Analytics) + `dcr-tethra-vms` (Data Collection Rule, Azure Monitor agents on both VMs) | East US | pay-as-you-go | Telemetry for server-side components and VM monitoring. The desktop app sends **no** telemetry | Live |
| `vault-mt2xhots` (Recovery Services vault) | East US | RS0 Standard | Daily backup of both VMs | Live |
| `snap-tethra-vm-data-20261207` (snapshot) | East US | Standard_LRS | Safety snapshot taken before the data-disk resize | Live (can be deleted later by a human) |
| Networking: `vnet-eastus-1/2`, NSGs, Standard public IPs, `tethra-vm_key` SSH key | East US | Standard | VM connectivity | Live |

## How Tethra features map to Azure

| Feature | Azure piece | Notes |
|---|---|---|
| Vault sync (Phase 2 prototype) | Container App `tethra-sync`, ACR, Azure Files | Server only ever sees ciphertext. Container needs `TETHRA_SYNC_ALLOW_ENROLL=true` or `TETHRA_SYNC_TOKEN`; `serve` refuses to start with neither. Data dir is the Azure Files mount (`TETHRA_SYNC_DATA=/data`). |
| Windows releases | Artifact Signing | Tauri `signCommand` + `artifact-signing-cli`; see [`UPDATES.md`](UPDATES.md). |
| Website / downloads | Static Web App `tethra-site` | Deployed from `site/` on push. |
| Assist (BYOK LLM) | Azure OpenAI `tethra-openai` or the Foundry project | Key lives in local app settings only; never in JS, never synced. |
| Accounts, billing, entitlements (Phase 2, not built) | App Service `tethra-accounts`, PostgreSQL `tethra-pg`, Redis `tethra-redis`, Key Vault | Keep the vault promise: accounts store identity + entitlements only, never vault plaintext or keys. |
| Cross-device "agent needs you" alerts (not built) | Web PubSub `tethra-pubsub` | Payloads must be metadata-only (session ID, state), never terminal contents. |
| Dogfood + QA hosts | `tethra-vm`, `tethra-win` | Treat as remote hosts, not app infrastructure. |

## Access (names only; values live in GitHub Actions secrets, Key Vault, or app settings)

- **GitHub Actions secrets:** `ACR_LOGIN_SERVER`, `ACR_USERNAME`, `ACR_PASSWORD`
  (sync image), `AZURE_STATIC_WEB_APPS_API_TOKEN` (site),
  `AZURE_SIGNING_TENANT_ID`, `AZURE_SIGNING_CLIENT_ID`,
  `AZURE_SIGNING_CLIENT_SECRET` (Windows signing).
- **Sync server env:** `TETHRA_SYNC_ALLOW_ENROLL`, `TETHRA_SYNC_TOKEN`,
  `TETHRA_SYNC_DATA`, `TETHRA_SYNC_LISTEN` (or `TETHRA_SYNC_ADDR` +
  `TETHRA_SYNC_PORT`), `TETHRA_SYNC_CLIENT_URL`.
- **Future accounts API** (not created yet; proposed names): `DATABASE_URL`
  (tethra-pg), `REDIS_URL`, `WEBPUBSUB_CONNECTION_STRING`, `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `APPLICATIONINSIGHTS_CONNECTION_STRING`. Load them
  from Key Vault references in App Service settings, not from files in the repo.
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
4. As of 2026-12-07 the counted services are VMs, PostgreSQL, Storage, App
   Service, Web PubSub, Container Registry (Premium) and Redis, targeting the
   $50k tier. AI model usage is deliberately **not** relied on for the count.
   So: **do not downsize SKUs, stop VMs, drop ACR back to Basic, or delete
   these resources**, even if Azure Advisor suggests it. Cost-cutting is the
   maintainer's call only.
5. The new App Service, Web PubSub and Redis resources should get real use
   from Tethra (accounts API, alerts, rate limiting). Wiring them is legitimate
   roadmap work, not busywork.

## Planned vs. live, in one line each

- **Live and used by code:** sync Container App, ACR, Azure Files, Static Web
  App, Artifact Signing, Azure OpenAI preset.
- **Live, waiting for code:** PostgreSQL, App Service accounts API, Web PubSub,
  Redis, Key Vault (server secrets).
- **Live, supporting:** VMs, backups, monitoring, Foundry models.
- **Considered, not created:** Azure AI Search (Basic), scheduled Foundry
  agent jobs on `tethra-vm`.
