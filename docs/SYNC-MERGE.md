# Sync that merges

A device that has been offline must not publish its old vault over newer
edits. Every device converges on the latest version of every item, whichever
device changed it last. The server stores ciphertext only. It never sees a
password, a key, or a hostname.

This is the plan. The stale-push rejection (a push names the revision it
read; a stale push is refused and nothing is written; the client pulls,
merges, and retries) is the safety net under it. The rest of this document
is what “merge” and “always on” mean on top of that.

The wire format does not have to break. New fields are optional. An item
written by today’s client still opens.

## What is already true

Rows are already one item each, not one blob for the whole vault. A row is
`id`, `kind`, `version`, `updated_at`, `deleted`, `nonce`, `ciphertext`.
Kinds today are `host`, `identity`, `project`, `running_session`, and
`api_key`. A snippet or a folder, when one exists, is another kind with the
same shape. The id is stable for the life of the item.

Each row is encrypted on its own with XChaCha20-Poly1305 under the vault
key. The additional data is the item id and the version, so a swapped or
replayed ciphertext does not decrypt. The vault key never leaves the device.
What the server stores for login is an Argon2id verifier of the auth key,
not the vault key and not the master password.

`version` is a counter each device increments on its own copy. It is not a
clock. A laptop that kept editing while it was shut can sit at a higher
counter than a change made yesterday on another machine. That is the
overwrite: the higher counter won, and the newer edit was gone. The
rejection above stops that push. The clock below is what “newer” means from
here on.

Deletes are already tombstones (`deleted: true`), not removals. A hard
delete on one device, racing a sync on another, would bring the item back.
`TOMBSTONE_RETENTION_DAYS` is 30. Nothing collects them yet. Leave it that
way until a device can say which revision it has seen. Collecting early is
how a laptop that was in a drawer resurrects a host you deleted.

Passwords and private keys sync only when that identity’s `sync_secret` is
on. It is off by default. Hosts, projects, running-session markers, and the
choice of which identity a host uses sync without that flag. The secret
material stays on the device that saved it unless the flag is on.

## The clock

Each item carries a hybrid logical clock, optional on the wire:

```json
"hlc": { "ms": 1734192000000, "counter": 2, "device": "018f...." }
```

`ms` is the device’s wall time in milliseconds. `counter` increments when
two edits on the same device share a millisecond, and whenever this device
observes a remote clock that is ahead of its own. `device` is a random UUID
created once per install and stored next to the vault. It is not a hostname
and not a username.

Compare `(ms, counter, device)`, in that order, as unsigned big-endian
bytes for `device`. The greater clock wins. A device that sees a remote
clock moves its own clock to at least that value before the next local edit,
so an edit made after a sync is after the sync.

An item with no `hlc` is an item from before this change. Compare it by
`updated_at`, then by `version`, then keep the copy already stored. That is
the same rule as the stale-push rejection. A new client writes both
`updated_at` and `hlc`, with the same moment in both, so an old client and a
new client still agree on which edit is later.

`version` stays. It is bound into the ciphertext and it still counts edits.
It is not the thing that decides the winner.

## One item, two edits

The server cannot merge fields. It does not have the key. It only answers
the question the stale-push check already asks: is this whole ciphertext
older than the one I have? If it is, the push is refused. If the revision
the client named has moved, the push is refused. Nothing is written either
way.

The client merges, then retries with the revision it just read.

Merge, for one id:

1. The other side has no row. Keep ours, including a tombstone.
2. One side is a tombstone and its clock is later. The item stays deleted.
   A stale copy of the live item does not bring it back.
3. We have a base snapshot from the last successful sync, and only one side
   differs from that base. Take that side. This is the common case: we
   edited, they did not, or the reverse.
4. Both sides differ from the base. Decrypt both. Walk the JSON object. A
   field only one side changed keeps that change. A field both sides changed
   keeps the side with the later clock. Arrays (tags, tunnels) are one
   field: if both changed the array, the later clock keeps its array.
   Encrypt the result as a new version, with a clock strictly after both
   parents.
5. There is no base yet (the first sync after an upgrade, or a row that has
   never been synced). The later clock wins the whole item. Do not guess a
   field merge without a parent.

The base snapshot is local. It is the ciphertext we last agreed with the
server. It is not uploaded. After a sync that lands, the base becomes
whatever we applied or pushed.

The losing plaintext is kept once, encrypted, on the winning row, as
optional `previous: { "nonce", "ciphertext" }`. One generation, not a
history. It is recoverable on any device that syncs the winner, and it is
still ciphertext to the server. An old client that ignores unknown fields
and then saves a newer edit will drop it. That is acceptable: the edit they
saved is the new winner, and one forgotten previous value is the cost of
not breaking their vault.

Equal clocks keep the copy already stored. No second write, no flicker.

## Opening an old vault

Nothing is rewritten on upgrade.

- A synced item without `hlc` or `previous` still decrypts. The fallback
  clock is `updated_at`.
- The local database gains nullable columns for the clock, the previous
  ciphertext, and the base snapshot. Existing rows read as “no clock, no
  previous, no base”. The first sync of each row takes the whole-item rule,
  then stores a base, so the next conflict can merge fields.
- A test opens a database created with today’s `CREATE TABLE` (no new
  columns) and reads every item it had.

A device running an older build can still push. It sends no `base_cursor`
and no `hlc`. The server still refuses to replace a newer row. That device
does not field-merge; it converges after it is upgraded, because the cursor
is not kept across launches and the next launch reads the whole set.

## When sync runs

Sync is on whenever a backend is configured and the vault is unlocked. No
separate “sync now” is required for the ordinary case. The button can stay.

| Trigger | What happens |
|---|---|
| Save | Already. A vault write schedules a sync, debounced by a couple of seconds so a burst of edits is one push. |
| Unlock | Already. Unlock schedules the same sync, which is also the sync after wake: sleep locks the vault, and the next unlock pulls. |
| Another device’s push | Already for HTTP. `GET /v1/events` is cursor and item count only. The client pulls. The five-minute timer remains for a server with no event stream, and for the file backend. |
| Window focus | Focusing the app schedules the same debounced sync. |
| Offline edits | They sit in the local database at their own clock. The next trigger above merges them. A push that finds the server has moved is the retry loop, not a overwrite. |

A locked vault does not sync. The key is not in memory, and the HTTP client
drops its session on lock.

The file backend has no event stream. Focus, save, unlock, and the timer
cover it. Two processes writing one folder still take the directory lock
inside the backend; a stale revision is refused the same way as HTTP.

## What the person sees

The rail already has a line under the vault. It should be one of these, and
only these:

- **synced** — configured, the last attempt worked, and we have a time.
- **syncing** — a sync is in flight.
- **waiting to sync** — configured, unlocked, nothing has succeeded yet.
- **sync error** — the last attempt failed. The line stays short. The
  message is in Settings, not on the rail.
- **unlocked** — sync is not configured. A locked vault still says **locked**.

“Synced” must not show merely because a folder or a URL is filled in.

Settings keeps the backend choice, the last time, and the error text. No
conflict screen. Two edits of the same field resolve by the clock. The
previous value is kept on the item for a later “show previous” if we want
it; it is not a dialog on the way into the app.

## Credentials on every device

The experience to match is a commercial SSH client: sign in on a new
device, and the host, the password, and the key are there. Copy puts the
secret on the clipboard. The secret never enters the page.

Copy is a Rust command. It takes an identity id and which of `password`,
`privateKey`, or `publicKey`. It decrypts in the vault, writes the
clipboard with the clipboard plugin, and returns only success or failure.
The public key is derived from the private key. A password identity has no
key to copy. The page shows Copied or a short error. It does not receive
the text.

Hosts keep syncing as they do now. The password or key follows only when
`sync_secret` is on for that identity. Turning it on is already a checkbox
on the identity and on the host form. After this, the same checkbox is what
makes Copy useful on the other device: the ciphertext arrives, unlock
decrypts it, Copy reads it.

Signing in on a new device is the join that already exists. The device
fetches the wrapped vault header, unlocks with the master password, and the
first sync pulls every row. No second account, no second password.

## What this does not do

- The server does not merge, diff, or decrypt.
- No new cloud service. HTTP sync stays optional. Redis and Postgres stay
  optional, as they are for sessions and the verifier.
- No rewrite of an existing vault file.
- No change to who may enroll, and no account system.
- Tombstones are not collected.

## Decisions

1. **New passwords and private keys.** Today `sync_secret` is off, and a
   private key stays on the device that imported it. Recommended default:
   leave existing identities as they are, and default **on** for a password
   or key saved from now on. The ciphertext is what syncs. Someone who wants
   a key to stay on one machine turns the checkbox off. This changes the
   written rule that private keys never sync; it does not change the rule
   that the server cannot read them.

2. **A field both devices changed.** Recommended default: the later clock
   wins that field, the other fields combine, and one previous ciphertext is
   kept. No dialog.

3. **Clock.** Recommended default: the hybrid logical clock above, with
   `updated_at` when an item has no clock. Not wall time alone, and not the
   version counter.

4. **Device id inside the clock.** Recommended default: a random UUID in
   the local vault directory. Not the hostname, not the username, not
   anything the server can tie to a person beyond “some device of this
   vault.”

5. **Showing the previous value.** Recommended default: store it, do not
   show it yet. A control that reveals the previous password or key can
   follow. Until then the value is only there so a bad merge is not
   destroyed.

6. **Tombstone collection.** Recommended default: do not collect. Revisit
   when a device records the revision it has applied, and not before 30 days
   after the delete even then.
