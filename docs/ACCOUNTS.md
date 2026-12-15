# Accounts API (not built)

The `tethra-accounts` App Service is where an accounts API would live. It is
not built. This note is the boundary for that later work. The process that
belongs on the App Service today is the update service in
[`crates/update-service`](../crates/update-service), described in
[`UPDATES.md`](UPDATES.md) and [`AZURE.md`](AZURE.md).

## What accounts are

An account is identity and entitlements. It is not a vault. The server must
never see vault plaintext, vault keys, host passwords, or terminal contents.
That is the same promise as vault sync: the server stores ciphertext and
account metadata, and nothing it can decrypt into a saved host.

The pieces already reserved for this, and not wired, are PostgreSQL
`tethra-pg`, Redis `tethra-redis`, and Key Vault `tethra-kv`. Web PubSub
`tethra-pubsub` is for device alerts, not for accounts. None of those get a
schema, a secret, or a client in this change.

## Waiting on Anthony

Two decisions block the API. Do not invent them in code.

1. **Per-vault namespacing.** Whether one account owns one vault, many vaults,
   or a vault is shared by several accounts, and how a device enrolls. Phase 2
   hosted sync stays blocked on this, as `NEXT.md` says.
2. **Stripe.** Whether billing runs at all, who the customer is, and which
   entitlements exist. No products, prices, or webhooks until that is decided.
   The secret names in `AZURE.md` (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`)
   are placeholders for that later decision. They are not created here.

Until both are decided, `tethra-accounts` only serves update checks and
download redirects.
