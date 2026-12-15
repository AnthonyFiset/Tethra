# Cross-device agent alerts

_Approved by Anthony, all six decisions, as written. The sync server
routes are implemented. The desktop client is a separate change. The
connection string the server reads is `TETHRA_SYNC_WEBPUBSUB_CONNECTION`.
Does not change Azure, the vault format, or detection._

When a coding agent on one of Anthony's machines is waiting for input or
finishes, his other devices should get a notification. The example from
[`NEXT.md`](../NEXT.md) task (b) is: "Claude on tethra-vm · api-refactor is
waiting for you."

The Azure piece is Web PubSub `tethra-pubsub` (Standard, 1 unit, East US),
already named in [`AZURE.md`](AZURE.md). It is provisioned and unused. This
design wires it. It does not add a service, resize one, or deploy.

The server that fans alerts out is the existing sync server
(`crates/sync-server`). It already authenticates a device with `auth_key` and
a short-lived session bearer (`POST /v1/auth`, `device_auth.rs`). Alerts reuse
that bearer. They do not add an account, a second login, or a Postgres row.

## What already shipped (v0.3.2)

Detection stays where it is. This design does not add a signal.

| What happened | Where it lives | Cross-device? |
|---|---|---|
| BEL, OSC 9, OSC 777 on an attached PTY | `crates/core/src/terminal/attention.rs`; attached path in `apps/ui/src/App.tsx` | Publish on the same transition that calls `maybeNotifyAttention` |
| Detached bell, via tmux `alert-bell` → `~/.tethra/alerts`, polled about every 5s | `apps/tauri/src-tauri/src/mux.rs`, `WatchPoll` in `App.tsx` | Publish when that poll moves a session to `waiting` |
| OSC 133 exit → `done` (0 or 130) or `failed` | attached path only | Publish on that transition |
| Silence | `mergeAttention` in `apps/ui/src/lib/sessionAttention.ts` drops it | Never publish. An idle shell is not waiting |
| Local notification | `apps/ui/src/lib/agentNotify.ts` → `sendAgentNotification` | Unchanged, and still fires on the machine that saw the signal |
| Click | `onAgentNotificationAction(runningSessionId)` reattaches | Same id, on the receiving device |
| Toggles | `tethra.notify.waiting` (default on), `tethra.notify.done` (default off), `tethra.notify.failed` (default on) | Checked on the sender before publish, and again on the receiver before it shows anything |

`running` is not an alert. A program's own notification text (OSC 9 / OSC 777)
stays on the machine that read the PTY. v0.6.0 already labels that text as the
program's words. It is terminal content, so it does not go on the wire, even
encrypted.

Detached `done` / `failed` is still a gap from v0.3.2 (the poll only treats a
bell as waiting). This design does not close it.

Attention state is ephemeral (`sessionAttention.ts`). It is not a vault item
and must not become one. A missed push is a missed notification, not a wrong
vault.

## What the server is allowed to learn

Nothing about the agent. The sync server and Web PubSub see:

- that some authenticated device of this vault posted a blob, or holds a
  socket
- the blob's length, a 24-byte nonce, and ciphertext
- a device id the client generated (a random UUID, not a hostname)
- a vault id the server generated at enroll (a random UUID, not derived from
  the password)

They do not see host labels, agent names, project names, session ids, states,
timestamps, commands, paths, or output. The vault promise is the same one as
sync: plaintext and keys stay on the device. `auth_key` is still the only
vault-derived secret the server is shown, and only at `/v1/auth` and
`/v1/enroll`, where it is hashed and dropped. The alert key is a different
derivation and never leaves the device.

Web PubSub is a delivery pipe for those blobs. The sync server does not store
them, log them, or put them in Azure Files next to the vault rows.

## Keys

`PROJECT.md` §6.1:

```text
master_key = Argon2id(password, salt, …)
enc_key    = HKDF-SHA256(master_key, info="vault-enc-v1")
auth_key   = HKDF-SHA256(master_key, info="vault-auth-v1")
```

`auth_key` is what `/v1/auth` sends. It must not encrypt alerts. `enc_key`
wraps `vault_key` and does not leave the device either. Item ciphertext uses
`vault_key` directly (`PROJECT.md` §6.3). Alerts use a domain-separated key so
an alert blob is not an item blob:

```text
alert_key = HKDF-SHA256(ikm = vault_key, info = "alert-enc-v1", len = 32)
```

`vault_key` is unchanged by a master-password change (only the wrap changes),
so peers that have already adopted the header can decrypt. `alert_key` lives
in the same `Unlocked` state as `vault_key`, is `Zeroize`d on lock, and never
crosses IPC into JavaScript. No new secret in `localStorage`, `sessionStorage`,
or IndexedDB.

AEAD is the item cipher, XChaCha20-Poly1305:

```text
nonce      = 24 random bytes
aad        = "alert-v1" || vault_id (16 bytes) || device_id (16 bytes)
ciphertext = XChaCha20-Poly1305(alert_key, nonce, plaintext, aad)
```

The receiver refuses a blob whose tag does not match, whose `vault_id` is not
the vault it unlocked, or whose `device_id` inside the plaintext differs from
the one in the AAD. A server that can move bytes between groups still cannot
make device A's blob verify as device B's, or vault A's blob verify under
vault B.

The receiver also drops a nonce it has already seen (kept in process memory
for 10 minutes) and a plaintext `at` more than 5 minutes from the local clock.
There is no on-disk replay cache.

## Plaintext

One JSON object, `serde` field order, `deny_unknown_fields`, at most 512 bytes
before encryption:

| Field | What it is | What it is not |
|---|---|---|
| `v` | `1` | |
| `host_label` | The vault host's label (`Host.label`), 1–64 characters after trim | Not the hostname, not an IP, not `started_on_device` (that string is the output of `hostname` on the machine running Tethra) |
| `state` | `waiting`, `done`, or `failed` | Not `running`. Not a free-form sentence |
| `at` | RFC3339 UTC time of the transition | |
| `running_session_id` | UUID of the synced `RunningSession` | Not a tmux pane, not a command |
| `device_id` | The publisher's registered device id | Not a machine name |

`running_session_id` is how the other device builds the sentence and how a
click reattaches. The project name and the agent id are already inside that
running-session item, which syncs as ciphertext. They are not copied into the
alert. `device_id` is how a machine drops its own echo.

Control characters in `host_label` are rejected at encrypt time, not stripped
into the blob. Before the words are drawn, the receiver runs the label through
the same `displaySafe` path a program's notification already uses.

The sentence is built on the receiver, after decrypt, from its own vault:

- Agent display name from the catalog entry for `RunningSession.agent_id`, or
  "Agent" when the session has not synced yet or has no agent id.
- Host label from the payload.
- Project name from the synced project, omitted when the session is unknown.
- A fixed phrase: waiting → "is waiting for you", done → "is done", failed →
  "failed".

So the example becomes "Claude on tethra-vm · api-refactor is waiting for you"
without anyone sending the words "waiting for approval" or the program's OSC
text. Unknown session, known label: "Agent on tethra-vm is waiting for you".

While the vault is locked the receiver does not decrypt into the notification.
It shows the same content-free notice the local path already uses ("Tethra ·
Locked" / "Activity in a terminal") and holds the blob in process memory until
unlock, then decrypts. The blob is not written to the vault database, not
synced, and not kept in the webview.

## Device registration

Today a session bearer is anonymous: the server knows the caller holds
`auth_key`, not which machine it is. Alerts need a stable id so a lost device
can be cut off and so rate limits have a key. The id is not a name.

1. On first unlock with an HTTP sync backend, the desktop generates a UUID v4
   and stores it in the platform secret store under `alert-device-id`. If the
   secret store is unavailable, it uses a mode-0600 file in the app data
   directory. It is not a vault item (a vault item would sync to every device
   and collapse them into one id). It is not sent to JavaScript.
2. `POST /v1/devices` with the session bearer and `{ "device_id": "<uuid>" }`.
   Idempotent. The server appends it to `devices.json` beside
   `device-auth.json`, via the same temp-file rename `device_auth.rs` uses.
   Recorded fields: `device_id`, `created_at_unix`, `revoked`. No label, no
   address, no user agent.
3. `GET /v1/devices` returns those three fields for the settings screen later.
   The first slice does not need a screen: registration is automatic.
4. `DELETE /v1/devices/{device_id}` sets `revoked`. The row stays, so that id
   cannot be registered again. A new install is a new id. Any caller who can
   pass `/v1/auth` can revoke, which is the same trust as sync itself (one
   vault password). There is no per-device admin in this design.

Caps: 32 non-revoked devices. The 33rd gets 409. One vault per server today
(`device-auth.json` is a single verifier); the cap is per server, which is
per vault.

`authorize()` in `server.rs` treats a server with no legacy token and no
device verifier as open. Alert routes do not. Registration, publish, the token
endpoint, and the SSE stream require a real bearer: a `/v1/auth` session or
the legacy shared token. The legacy token keeps working for items and may also
register a device, so a self-hoster who has not enrolled is not forced through
enroll to try alerts. An empty open server cannot publish.

A revoked device gets 401 from the token endpoint and from `POST /v1/alerts`.
Connections it already holds die at the next token refresh (15 minutes) or
when the SSE stream is next opened. v1 does not push a disconnect.

## Vault id, hub, group

The server has no vault id today. Add one to `DeviceAuthRecord`: a UUID v4
created when the verifier is first saved, or lazily on the first authenticated
alert call for a verifier that predates this field. It is an identifier, not a
secret. It is returned only to authenticated callers (on the token response).
It is not added to the unauthenticated `GET /v1/vault-header`.

Web PubSub layout, one resource, the one already provisioned:

| Piece | Value | Why |
|---|---|---|
| Hub | `alerts` | One hub for this feature. A person creates it once in the portal. Code does not call Azure Resource Manager, does not create the hub, and does not set an event handler |
| Group | `v-{vault_id}` | Fan-out to every device of that vault. One group is the whole feature; a second device is not a protocol change |
| Connection `sub` | `device_id` | So a later slice can disconnect one device. v1 does not call that API |

No per-device group. No second hub for "sync changed" (see below). Hub name is
the constant `alerts`, overridable with `TETHRA_PUBSUB_HUB` in tests only.

Standard unit limits (Microsoft's table): 1,000 concurrent connections per
unit, 1,000,000 included messages per unit per day, further messages billed.
Anthony's devices sit far under that. The limits below exist so a bug cannot
spend the included messages.

Operator note, because code must not change the resource: the `alerts` hub has
no upstream event handler. A client token with no `sendToGroup` role can still
send events if a handler is configured. Do not point one at the sync server.

## Client access tokens

`POST /v1/alerts/token` (name is not `/v1/realtime/token`, so it is not a
shared socket with vault-changed). Authenticated, device registered, not
revoked.

The sync server mints the token from `TETHRA_SYNC_WEBPUBSUB_CONNECTION`. That
variable is the one [`AZURE.md`](AZURE.md) already lists for Key Vault. The
value stays in the Container App setting. It is not in the repo, not in
`config.toml`, not logged, not returned.

Mint locally from the connection string's access key (the documented client
access URL). No management-plane call, no new Azure SDK surface beyond what
signing that URL needs. Claims:

- lifetime 15 minutes (`exp`)
- `sub` = `device_id`
- `webpubsub.group` = `v-{vault_id}` so the socket joins that group at connect
- no `webpubsub.sendToGroup`, no `webpubsub.joinLeaveGroup`, no wildcard role

The client cannot publish and cannot join any other group. Publish is a
separate HTTP call so the server can refuse it.

Response when the connection string is set and minting works:

```json
{
  "transport": "webpubsub",
  "url": "wss://…/client/hubs/alerts?access_token=…",
  "expires_in": 900,
  "group": "v-<vault_id>"
}
```

The URL is a bearer. It stays in Rust. It is not logged, not copied into the
webview, and not written to the vault. The client refreshes at 12 minutes and
on a failed socket, once, then backs off.

When the connection string is unset, the same endpoint returns:

```json
{
  "transport": "sse",
  "stream": "/v1/alerts/stream",
  "expires_in": 900,
  "group": "v-<vault_id>"
}
```

When the connection string is set but minting fails (hub missing, bad secret,
network), the endpoint returns 503. It does not silently switch that process
to SSE. The Container App may run more than one replica; an SSE client stuck
on replica A would miss a publish that landed on replica B. Sync
(`/v1/items`, `/v1/auth`) does not depend on this call and must keep serving
if Web PubSub is down. Startup does not refuse to listen because the string is
missing or the hub is unreachable.

## Publish

`POST /v1/alerts`, authenticated, device registered.

```json
{
  "device_id": "<uuid>",
  "nonce": "<base64, 24 bytes>",
  "ciphertext": "<base64>"
}
```

`device_id` is how the server applies the per-device rate limit and the
revocation check. It is not a secret (the server already stores it). Web
PubSub and the SSE stream carry the same id beside the blob, because the
receiver binds it into the associated data and cannot learn it from the
ciphertext first:

```json
{ "device_id": "<uuid>", "nonce": "<base64>", "ciphertext": "<base64>" }
```

That id is the random device id, not a host name. `host_label` and `state`
stay inside the ciphertext.

The handler checks the bearer, the device, the rate limit, and the size. The
decoded nonce plus ciphertext must be at most 1024 bytes, and the nonce must
be 24 bytes. It does not parse JSON inside the ciphertext, does not look for
`host_label` or `state`, does not write the data directory, and does not log
the body. A 33rd active device is refused with 409. A body that names
`host_label` is refused.

`GET /v1/alerts/stream` takes the same bearer and the device id in the
`X-Tethra-Device` header. When a connection string is set, that route answers
409: a stream on one replica would miss a publish that went to Web PubSub.

On the hosted path the fan-out is a service-side send to group `v-{vault_id}`
using the connection string. On the self-host path it is the SSE broadcast
below. The publisher's own socket may also receive the blob; it drops any
plaintext whose `device_id` is its own, and it has already shown the local
notification.

The desktop sends only after all of these:

1. The local attention state actually changed, from a source `maybeNotifyAttention` already accepts (not silence, not `running`).
2. The sender's notify toggle for that state is on.
3. The vault is unlocked, so `alert_key` exists.
4. The sync backend is the HTTP one. `LocalOnly` and `FileBackend` have no server to fan out through; the local notification still happens.
5. This device has registered.

One retry on a failed POST, then drop. No on-disk queue: a queue would be a
list of "an agent was waiting at this time" sitting on disk. A lost alert does
not change the vault. The machine that saw the PTY has already notified locally.

## Rate limits

Separate from `/v1/auth`'s existing 5 attempts per minute per address
(`AuthRateLimiter`). Do not share that bucket: a bad password must not silence
alerts, and a burst of alerts must not lock `/v1/auth`.

| Route | Budget | Over budget |
|---|---|---|
| `POST /v1/alerts` | 30 per device per minute, and 120 per vault per minute | 429, `Retry-After` |
| `POST /v1/alerts/token` | 12 per device per hour (the 15-minute token needs 4; the rest is reconnects) | 429, `Retry-After` |
| `GET /v1/alerts/stream` | 8 concurrent streams per vault | 429. A ninth device is over the cap on purpose |
| Body | 1024 bytes decoded | 413 |

In-memory counters, same shape as `AuthRateLimiter` (a map guarded by a mutex,
not that struct). They reset when the process restarts. That is acceptable for
a single self-host process.

The parallel Redis work (below) is the right place for a counter that survives
a restart and is shared by the Container App's replicas. A client that spreads
posts across replicas can multiply the in-memory budget by the replica count
(max 10). For one person's devices that is still a small number next to
1,000,000 messages a day. The alerts implementation must not add its own Redis
client to close that gap. If the Redis client from that other change is
already on `main` when implementation starts, the counters go there under the
prefix `tethra:alerts:` (device key and vault key, TTL 60 seconds), on the
same pool. If it is not on `main`, ship the in-memory limiter and leave the
prefix written down so the move is a later one-line swap.

## Self-host fallback

Self-hosters do not need Azure. With `TETHRA_SYNC_WEBPUBSUB_CONNECTION` unset, which
is the default in `config.toml` and in every fork:

- `POST /v1/alerts/token` returns `transport: "sse"`.
- `GET /v1/alerts/stream` is a Server-Sent Events response on the sync server
  the device already uses. Bearer required, device registered. Events are
  `event: alert` and `data: {"nonce","ciphertext"}`. A comment line (`: ping`)
  every 15 seconds keeps the connection up and is not an alert.
- `POST /v1/alerts` writes that same object to the streams of this process.

No hub, no connection string, no behaviour change on `/v1/items`. Plain HTTP
on a LAN or Tailscale stays valid, as it is for sync today. TLS is still the
hosted ingress's job, not a new requirement on the binary.

A self-hoster who runs one process gets every subscriber. A self-hoster who
runs several processes without Redis only reaches the subscribers on the
process that took the POST. Document that. Do not require Redis to start.

If `REDIS_URL` is set, the connection string is unset, and the shared Redis
client from the parallel work exists, the process also publishes the
ciphertext JSON to the channel `tethra:alerts:{vault_id}` and delivers what it
reads there onto its local streams. That channel is the cross-process bus for
the fallback only. It is not used when Web PubSub is configured, so Azure does
not deliver each alert twice.

## Alignment with the parallel Redis and SSE work

Another change, [`NEXT.md`](../NEXT.md) tasks (a) and (c), is in flight beside
this one:

- (a) moves `SessionStore` and `AuthRateLimiter` to Azure Cache for Redis
  `tethra-redis`.
- (c) after a successful sync push, publishes a Redis pub/sub message and
  exposes an SSE stream so other devices can pull. The message is metadata
  only: cursor and item count. Not vault plaintext.

This design assumes that work owns those pieces. Alerts must not:

- move `SessionStore` or `AuthRateLimiter`, or open a second Redis pool
- add the vault-changed endpoint, or publish `{cursor, item_count}`
- put an alert blob on the vault-changed channel, or put a cursor on
  `/v1/alerts/stream`
- use Web PubSub as the sync-changed fan-out. [`AZURE.md`](AZURE.md) mentions
  both jobs for `tethra-pubsub`. Task (c) takes sync-changed over Redis and
  SSE. Alerts are the Web PubSub job. One feature, one bus.

What alerts do reuse, once it is on `main`: the same session bearer (whatever
store backs it), and the Redis client if it is there, for the `tethra:alerts:`
counters and for the self-host cross-process channel only.

The two SSE streams stay different paths so a vault-changed client cannot
treat an alert as a new cursor, and an alert client is not woken on every
item push. Their event names differ (`alert` versus whatever name task (c)
chooses; it must not be `alert`).

## Receiving device

Rust opens the socket or the SSE stream. Rust decrypts. The webview learns
what it already learns for a local notification: a state, a title, a body, and
a `runningSessionId`. The existing click handler reattaches. If the running
session has not synced to this device yet, the click still focuses the app;
the next pull (or the vault-changed stream, once that exists) brings the
session record, which is enough to reattach. The alert does not wait for that
pull, and it does not carry the session record itself.

The receiver's own notify toggles apply. A machine with "done" off stays
quiet for `done` even if the sender has it on.

Both sides ignore a blob that decrypts to a state this device already showed
for that `running_session_id`.

## Failure

| Failure | What the user sees |
|---|---|
| Web PubSub down, connection string set | Token endpoint 503. Local notification still fires. Other devices miss the alert until a later transition. Item sync keeps working |
| Connection string unset | SSE. Sync unchanged |
| Vault locked on the receiver | Generic "Locked" notice. Decrypt after unlock, from memory, or drop the blob if the process exits first |
| POST rejected (401, 413, 429) | Local notification already shown. No disk retry |
| Not on HTTP sync | No cross-device attempt |

## First implementation slice, after approval

Not part of the design pull request. When this document is approved, one
follow-up branch does only this, and stops when two test clients pass:

1. `alert_key`, the plaintext struct, and the AEAD in `crates/core` (no Tauri
   dependency). Round-trip, wrong key, wrong AAD, oversize label, unknown
   field, `running` refused.
2. Sync server: `vault_id`, `devices.json`, `POST /v1/devices`, `DELETE`,
   `POST /v1/alerts/token`, `POST /v1/alerts`, `GET /v1/alerts/stream`. A fake
   token minter in tests asserts the role set (group claim only, no
   `sendToGroup`) and that a missing connection string selects SSE. An
   in-process pair posts and receives ciphertext. Assert the data directory
   does not grow on publish, and that the handler's request type has no
   `host_label` field. Anonymous (open server) is rejected. Revoked is
   rejected. Over budget is 429.
3. Desktop: on the existing `maybeNotifyAttention` transition, encrypt and
   POST; on a received blob, decrypt and call the same notification helper.
   Prefs and the lock redaction covered by a unit test. No new detector.

The slice is proven with two HTTP clients plus a unit test of the desktop
decision. It does not need two running Tauri processes, and it does not need
a live call to `tethra-pubsub`. A live two-device check on Anthony's machines
is his, after the server image is deployed by a person.

That slice's CI is the same bar as any other change: `scripts/ci-check.sh`,
clippy `-D warnings`, and the `windows-build` job (`cargo … --locked` on
`x86_64-pc-windows-msvc`). No crate that fails to build on Windows. No secret
in the test fixtures: the minter is a fake, the connection string in tests is
a literal the test invents and does not print.

## Explicitly out of scope

- Changing BEL / OSC / tmux detection, silence handling, or the local notification copy.
- Putting attention state, the OSC message, a command, or a path into the vault or onto the wire.
- Accounts, Stripe, Postgres, a new Azure service, or any change to `tethra-pubsub` itself (hub creation is a person's one-time portal step).
- Deploying the sync server, tagging, or releasing.
- Per-agent overrides, quiet hours, and the Windows taskbar badge (already deferred in [`ROADMAP.md`](../ROADMAP.md) §3.1).
- Durable delivery, a stored history of alerts, or a push when Tethra is not running on the machine that can see the PTY. If that machine is closed, nobody is watching, which is the same as v0.3.2.
- Multi-vault tenancy. The group name is already per `vault_id` so Phase 2 does not have to rename the wire format. Enrollment and namespacing stay blocked on the owner decision in `NEXT.md`.

## Decisions this design is asking Anthony to confirm

1. Clients receive on Web PubSub and publish with `POST /v1/alerts`. The client token cannot send to the group. That is what makes the rate limit real. The alternative is clients publishing straight to the group, which the server cannot count.
2. The encrypted fields are `host_label`, `state`, `at`, `running_session_id`, and `device_id`. No program text. The sentence is assembled from the synced vault on the receiver.
3. `alert_key` is HKDF of `vault_key` with info `alert-enc-v1`, not of `auth_key`.
4. Web PubSub is only the alert bus. Sync-changed stays on the other change's Redis pub/sub and its own SSE path. `/v1/alerts/stream` is the self-host fallback, not a second copy of vault-changed.
5. A set connection string that fails to mint returns 503, not a quiet downgrade to SSE. An unset string is SSE, and self-host keeps working with no Azure.
6. A locked receiver shows the generic notice and decrypts only after unlock, in memory.
