# Security Policy

## Supported versions

Security fixes are applied to the latest released tag on `main` (currently the
`v0.2.x` line). Older tags are not backported unless a release is still the
only signed updater channel in wide use.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security reports.

Email: **tonyfise@my.yorku.ca** (interim — replace with a dedicated security
contact before or soon after going public if preferred)

Include:

- Affected version / commit if known
- A clear description and reproduction steps
- Impact (e.g. vault ciphertext exposure, updater trust, remote code via PTY)

You should receive an acknowledgement when practical. There is **no bug bounty**;
response is best-effort.

## Threat model (short)

Tethra’s vault protects **hosts, passwords, and private keys** with a
master password (Argon2id + XChaCha20-Poly1305). They sync by default.
Sync servers see **ciphertext only** for vault items.

Built-in Assist is the exception, and only for Assist. A request you send
with **Tethra (built-in)** reaches the sync server as plaintext over TLS, and
the server forwards it to the model. That hop is not end-to-end encrypted.
The server does not log the prompt or the reply. Vault passwords, private
keys, and other vault items are not included; the app still strips obvious
secrets from the text before it is sent. A key you save yourself never takes
this path: that request goes from the device to the provider you named.

What the vault does **not** protect:

- A compromised SSH host or local machine can still read an active session
- A device with the master password can decrypt the synced vault. That is
  why the server never receives the vault key. **Sync this device** turns
  sync off for one computer without changing the others
- Hardware keys stay on the device that holds them; the vault does not have
  that key material to sync
- Update payloads are **minisign-verified**; do not redistribute a leaked
  updater private key — report it immediately
