# Assist

Assist turns a plain-language request into one shell command, in the terminal
you are already using. It does not run the command. You read it, edit it if
you want, then Insert it onto the prompt or Run it with one key.

Until a provider is saved, Assist stays off. The terminal and the Assist
sidebar show a setup prompt instead of a request that cannot be answered.

## Set it up

Open **Assist** in the sidebar (or choose Set up Assist from the terminal).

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

## A server-side proxy, later

Not built, and not required. Each device holds the provider key in the vault,
so a new device receives it when sync is on.

A later option is a proxy on the sync server: the server would store the
provider key and forward prompts, and a device would not need its own key.
That puts the prompt on the server. The vault promise is that the server
never sees plaintext, so this stays a design note until that tradeoff is
accepted on purpose. The desktop already talks to the provider directly; a
proxy would be another transport beside that, not a change to how commands
are inserted or run. See the roadmap's note on managed inference.
