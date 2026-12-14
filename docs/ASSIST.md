# Assist

Assist turns a plain-language request into one shell command, in the terminal
you are already using. It does not run the command. You read it, edit it if
you want, then Insert it onto the prompt or Run it with one key.

When the vault is signed in to a sync server that has built-in Assist turned
on, the provider is **Tethra (built-in)**. `#` and ⌘I / Ctrl+I work with
nothing to paste. The first time, the terminal shows a notice: the request
goes to the sync server over TLS and then to the model, and that path is not
end-to-end encrypted. Vault passwords and keys are not included.

If built-in Assist is off, the server cannot be reached, or you turn on
**Use my own provider**, Assist uses a key you saved. Until one of those is
available, the terminal shows why instead of sending a request that cannot
be answered.

## Set it up

Signed in to sync, with built-in Assist on: nothing to enter.

To use your own key instead, open **Assist** in the sidebar (or choose Set up
Assist from the terminal), open **Advanced**, and check **Use my own provider
instead of Tethra Assist**.

1. Choose a provider.
2. Paste the key. It is stored in the vault, not in the app's settings file
   and not in the repository.
3. Press **Test**.
4. Pick the model or deployment Test found, and Save.

**Sync this key** is on for a new key. The key syncs to your other devices as
ciphertext, the same way a password does when you opt in. The sync server
cannot read it. Uncheck the box to keep the key on this device only.

### Azure OpenAI

Use the endpoint the portal shows for the resource, and the **deployment
name** (the name you gave the deployment, which can differ from the model).

| Field | Example |
|---|---|
| Endpoint | `https://RESOURCE.openai.azure.com/` |
| Deployment | `gpt-4.1-mini` |
| Key | the resource key, pasted into the key field, never into the URL |

A good first deployment is a small, fast model in the gpt-4.1-mini class,
named `gpt-4.1-mini`. Test lists deployments, not the catalog of models you
could deploy. If it connects and lists nothing, the resource has no
deployment yet: create one in the portal, then enter its name. Assist does
not create Azure resources.

The key is sent as the `api-key` header. It is not written to the repo, to
logs, or into JavaScript.

### Any OpenAI-compatible API

Choose OpenAI, or a preset (OpenRouter, Groq, a local Ollama, and the
others in the catalog), or **Custom OpenAI-compatible**.

| Field | Example |
|---|---|
| Base URL | `https://api.openai.com/v1` or `http://127.0.0.1:11434/v1` |
| Model | `gpt-4.1-mini` |
| Key | the provider key, or empty for a local server that does not use one |

Test calls that server's model list. Save the model you want Assist to use.

## Ask

In a local or SSH terminal, at the prompt:

- Type `# find the 10 biggest files in this folder` and press Enter. The line
  is not sent to the shell. A leading `#` with no space after it is still a
  shell comment.
- Or press **⌘I** (Ctrl+I on Windows and Linux) and type the request.

The reply streams in. When it is a command, it sits in an editable box:

- **Insert** puts it on the prompt. You press Enter to run it.
- **Run** sends it and Enter. Nothing runs until you press Run.
- **Copy** puts it on the clipboard.
- **Discard** throws it away.

If the command looks destructive (`rm -rf`, a disk format, `DROP TABLE`, a
shutdown, and the like), Assist says so. Run then asks you to press **Run
anyway**.

## Explain and fix

Select a command or a block of output and press **⌘I**, or choose **Send
selection to Assist**. Assist explains it. It does not run anything.

When a command exits non-zero, the prompt offers **Suggest a fix**. That is
also a key you press. The suggestion is a command you can edit, insert, or run.

## What the model is told

Each request includes the shell (bash, zsh, PowerShell, pwsh, or cmd, when
Tethra knows it), the operating system of the machine that shell is on, the
current directory, and the host name you gave that machine. Recent output is
included only when you check **Include recent output**, or when you ask for
an explanation or a fix.

Vault items are not sent: not passwords, not private keys, not other hosts'
secrets. Before the request leaves the app, obvious secrets in the text are
replaced (a private-key block, a token that looks like a provider key, a
`password=` or `api_key=` assignment). That scrub is a backstop. Do not paste
a secret into the request.

If the shell or the operating system is unknown, Assist says so and prefers a
POSIX command. On a remote host the operating system is read once, when a
tools probe can answer, and remembered for the next request.

## Built-in Assist

A signed-in device calls `POST /v1/assist` on the sync server. The server
checks the same device session as the rest of sync (an open server still
refuses this route), then forwards the request to an OpenAI-compatible chat
completions endpoint. The endpoint, the deployment name, and the key come
only from the server's environment. The desktop never sees that key. The
client cannot replace the system prompt: the server ignores any `system` or
`messages` field and writes its own.

This breaks end-to-end encryption for Assist only. The prompt and the reply
are plaintext on the sync server for that hop, protected by TLS on the way
in and by the upstream's own connection on the way out. They are not written
to logs. Logs keep the status, the latency, the byte counts, and an estimated
token count. Vault items are still not part of the request. The client
strips obvious secrets before sending, and the server strips them again.

Bring-your-own-key stays available. Those requests go from the device
straight to the provider you named. The sync server does not see them, and
the key remains ciphertext in the vault.

When the three environment variables are unset, `/v1/assist` answers 503 and
the app uses a saved key if you have one. When the device is over its limit,
the answer is 429 with `Retry-After`, and the app does not switch to your
own key for that request.

Limits, per session token (signing in again starts a new window, because a
session is the only per-device handle):

| Limit | Value |
|---|---|
| Requests | 30 per 10 minutes |
| Estimated tokens | 100,000 per UTC day (about 4 characters each) |
| Request body | 32 KiB |
| Text sent to the model | 16,000 characters |
| Reply streamed back | 12,000 characters |

With Redis configured, the counters are shared by every replica. Without it
they live in that process's memory. See [`SYNC-SERVER-DEPLOY.md`](SYNC-SERVER-DEPLOY.md)
for the environment variables.
