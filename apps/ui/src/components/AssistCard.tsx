import { useEffect, useRef, useState } from "react";
import {
  assistAsk,
  assistBuiltinAsk,
  assistBuiltinStatus,
  listApiKeys,
  onAssistDelta,
  probeHostTools,
  writeClipboardText,
  type AssistContextPayload,
} from "../lib/ipc";
import { detectChromeStyle } from "../lib/chrome";
import { getDefaultShell, getPref, setPref } from "../lib/prefs";
import {
  builtinFailureMessage,
  chooseAssistProvider,
  readBuiltinFailure,
  type AssistRoute,
  type BuiltinAssistKind,
} from "../assist/providerChoice";
import type { AssistAsk } from "../assist/ask";
import { reportedShell } from "../terminal/blocks";
import { armShellInjectGate, injectShellText } from "../terminal/inject";
import { recentTerminalOutput } from "../terminal/recentOutput";
import { Button } from "./ui/Button";
import { ErrorBanner, inputClass } from "./ui/Field";

const osByHost = new Map<string, string>();

function localOsName(): string {
  const style = detectChromeStyle();
  if (style === "mac") return "macos";
  if (style === "win") return "windows";
  return "linux";
}

function shellName(sessionId: string, isLocal: boolean): string {
  const reported = reportedShell(sessionId);
  if (reported) return reported;
  if (isLocal) {
    const pref = getDefaultShell().trim();
    const base = pref.split(/[/\\]/).pop()?.replace(/\.exe$/i, "");
    if (base) return base;
  }
  return "unknown";
}

async function osName(isLocal: boolean, hostId: string | undefined): Promise<string> {
  if (isLocal || !hostId) return localOsName();
  const cached = osByHost.get(hostId);
  if (cached) return cached;
  const probe = probeHostTools(hostId, [])
    .then((result) => {
      const name = result.platform || "unknown";
      osByHost.set(hostId, name);
      return name;
    })
    .catch(() => "unknown");
  return Promise.race([
    probe,
    new Promise<string>((resolve) => {
      window.setTimeout(() => resolve(osByHost.get(hostId) ?? "unknown"), 2500);
    }),
  ]);
}

interface AssistCardProps {
  ask: AssistAsk;
  cwd?: string;
  hostLabel: string;
  isLocal: boolean;
  hostId?: string;
  onOpenSettings: () => void;
  onClose: () => void;
  reloadToken?: number;
}

export function AssistCard({
  ask,
  cwd,
  hostLabel,
  isLocal,
  hostId,
  onOpenSettings,
  onClose,
  reloadToken = 0,
}: AssistCardProps): React.JSX.Element {
  const [route, setRoute] = useState<AssistRoute | null>(null);
  const [apiKeyId, setApiKeyId] = useState("");
  const [draft, setDraft] = useState(ask.prompt);
  const [includeOutput, setIncludeOutput] = useState(ask.includeOutput);
  const [stream, setStream] = useState("");
  const [command, setCommand] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [confirmRun, setConfirmRun] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const started = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let gone = false;
    void Promise.all([assistBuiltinStatus(), listApiKeys()])
      .then(([status, keys]) => {
        if (gone) return;
        setApiKeyId(keys[0]?.id ?? "");
        const kind = status.kind as BuiltinAssistKind;
        setRoute(
          chooseAssistProvider({
            ownProvider: getPref("assistOwnProvider"),
            noticeSeen: getPref("assistProxyNoticeSeen"),
            status: {
              kind:
                kind === "available" ||
                kind === "unconfigured" ||
                kind === "offline" ||
                kind === "locked" ||
                kind === "no_sync" ||
                kind === "rate_limited"
                  ? kind
                  : "offline",
              retryAfterSecs: status.retryAfterSecs ?? undefined,
            },
            hasByok: keys.length > 0,
          }),
        );
      })
      .catch((reason) => {
        if (!gone) setError(String(reason));
      });
    return () => {
      gone = true;
    };
  }, [reloadToken]);

  async function contextFor(text: string): Promise<AssistContextPayload> {
    const os = await osName(isLocal, hostId);
    return {
      cwd,
      hostLabel,
      isLocal,
      shell: shellName(ask.sessionId, isLocal),
      os,
      transcriptTail: includeOutput ? recentTerminalOutput(ask.sessionId) : "",
      includeOutput,
      selection: ask.mode === "explain" ? text : undefined,
      lastCommand: ask.mode === "fix" ? text : undefined,
    };
  }

  async function send(prompt: string): Promise<void> {
    const text = prompt.trim();
    if (!text) {
      setError("Enter a request.");
      return;
    }
    const usingBuiltin = route?.kind === "builtin";
    if (!usingBuiltin && !apiKeyId) {
      setError("Add a provider first.");
      return;
    }
    setBusy(true);
    setError(undefined);
    setStream("");
    setCommand(null);
    setExplanation(null);
    setWarning(null);
    setConfirmRun(false);
    const requestId = crypto.randomUUID();
    const unlisten = await onAssistDelta((delta) => {
      if (delta.requestId !== requestId) return;
      setStream((current) => current + delta.text);
    });
    try {
      const context = await contextFor(text);
      const result = usingBuiltin
        ? await assistBuiltinAsk({ requestId, mode: ask.mode, prompt: text, context })
        : await assistAsk({ requestId, apiKeyId, mode: ask.mode, prompt: text, context });
      if (result.command) {
        setCommand(result.command);
        setStream("");
      } else {
        setExplanation(result.text);
        setStream("");
      }
      setWarning(result.warning ?? null);
    } catch (reason) {
      const failure = readBuiltinFailure(String(reason));
      if (failure?.kind === "rate_limited") {
        setError(builtinFailureMessage(failure));
      } else if (
        usingBuiltin &&
        apiKeyId &&
        (failure?.kind === "unconfigured" || failure?.kind === "offline")
      ) {
        setRoute({
          kind: "byok",
          note: `Using your own provider. ${builtinFailureMessage(failure)}`,
        });
        try {
          const context = await contextFor(text);
          const result = await assistAsk({
            requestId,
            apiKeyId,
            mode: ask.mode,
            prompt: text,
            context,
          });
          if (result.command) setCommand(result.command);
          else setExplanation(result.text);
          setWarning(result.warning ?? null);
          setStream("");
        } catch (fallback) {
          setError(String(fallback));
        }
      } else if (failure) {
        setError(builtinFailureMessage(failure));
      } else {
        setError(String(reason));
      }
    } finally {
      unlisten();
      setBusy(false);
    }
  }

  useEffect(() => {
    if (started.current || !route || !ask.prompt.trim()) return;
    if (route.kind === "builtin" && route.needsNotice) return;
    if (route.kind === "unavailable" || route.kind === "rate_limited") return;
    if (route.kind === "byok" && !apiKeyId) return;
    started.current = true;
    void send(ask.prompt);
    // The opening request is sent once, after the provider is chosen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, apiKeyId]);

  useEffect(() => {
    if (route && route.kind !== "unavailable" && !ask.prompt.trim()) field.current?.focus();
  }, [route, ask.prompt]);

  if (route?.kind === "builtin" && route.needsNotice) {
    return (
      <div className="border-t border-line bg-elevated px-3 py-3">
        <p className="m-0 text-ui text-fg">Tethra (built-in)</p>
        <p className="mt-1 mb-3 text-micro text-fg-muted">
          Built-in Assist sends this request to your sync server over TLS, then
          to the model. This path is not end-to-end encrypted. Vault passwords
          and keys are not included, and obvious tokens are removed before
          anything is sent. Nothing runs until you press Run.
        </p>
        <div className="flex gap-2">
          <Button
            variant="primary"
            onClick={() => {
              setPref("assistProxyNoticeSeen", true);
              setRoute({ kind: "builtin", needsNotice: false });
              if (ask.prompt.trim()) {
                started.current = true;
                void send(ask.prompt);
              }
            }}
          >
            Continue
          </Button>
          <Button variant="subtle" onClick={onClose}>
            Not now
          </Button>
        </div>
      </div>
    );
  }

  if (route?.kind === "unavailable" || route?.kind === "rate_limited") {
    return (
      <div className="border-t border-line bg-elevated px-3 py-3">
        <p className="m-0 text-ui text-fg">{route.message}</p>
        <p className="mt-1 mb-3 text-micro text-fg-muted">
          You can add Azure OpenAI or any OpenAI-compatible API under Advanced
          and turn on Use my own provider. Nothing runs until you press Run.
        </p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={onOpenSettings}>
            Set up Assist
          </Button>
          <Button variant="subtle" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  }

  const title =
    ask.mode === "explain" ? "Explain" : ask.mode === "fix" ? "Suggest a fix" : "Assist";

  return (
    <div className="border-t border-line bg-elevated px-3 py-2">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-micro font-semibold tracking-[0.1em] text-fg-subtle uppercase">
          {title}
        </span>
        <span className="truncate text-micro text-fg-muted">
          {route?.kind === "builtin" ? "Tethra (built-in)" : hostLabel}
        </span>
        <button
          type="button"
          className="relative ml-auto text-micro text-fg-subtle after:absolute after:-inset-x-1.5 after:-top-2 after:-bottom-1.5 hover:text-fg"
          onClick={onClose}
        >
          Esc
        </button>
      </div>
      {route?.kind === "byok" && route.note && (
        <p className="mb-2 text-micro text-fg-muted">{route.note}</p>
      )}
      {error && (
        <div className="mb-2">
          <ErrorBanner>{error}</ErrorBanner>
        </div>
      )}
      {command === null && explanation === null && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            ref={field}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send(draft);
              }
              if (event.key === "Escape") onClose();
            }}
            placeholder="Ask for a command… nothing runs until you press Run"
            disabled={busy || route === null}
            rows={2}
            className={`${inputClass} h-auto py-1.5`}
          />
          <label className="flex items-center gap-2 text-micro text-fg-muted">
            <input
              type="checkbox"
              checked={includeOutput}
              onChange={(event) => setIncludeOutput(event.target.checked)}
            />
            Include recent output
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="primary" type="submit" disabled={busy || route === null}>
              {busy ? "…" : "Ask"}
            </Button>
          </div>
        </form>
      )}
      {busy && stream && command === null && (
        <pre className="m-0 max-h-32 overflow-auto whitespace-pre-wrap font-mono text-micro text-fg">
          {stream}
        </pre>
      )}
      {explanation && (
        <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-micro text-fg">
          {explanation}
        </pre>
      )}
      {command !== null && (
        <div className="flex flex-col gap-2">
          {warning && (
            <p className="m-0 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-micro text-danger" role="alert">
              {warning}
            </p>
          )}
          <textarea
            value={command}
            onChange={(event) => {
              setCommand(event.target.value);
              setConfirmRun(false);
            }}
            rows={Math.min(6, command.split("\n").length + 1)}
            spellCheck={false}
            className={`${inputClass} h-auto py-1.5 font-mono`}
            aria-label="Suggested command"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="subtle" onClick={onClose}>
              Discard
            </Button>
            <Button
              variant="subtle"
              onClick={() => void writeClipboardText(command)}
            >
              Copy
            </Button>
            <Button
              variant="subtle"
              onPointerDown={(event) => {
                event.preventDefault();
                armShellInjectGate();
              }}
              onClick={() => {
                void injectShellText(ask.sessionId, command, { run: false });
                onClose();
              }}
            >
              Insert
            </Button>
            <Button
              variant="primary"
              onPointerDown={(event) => {
                event.preventDefault();
                armShellInjectGate();
              }}
              onClick={() => {
                if (warning && !confirmRun) {
                  setConfirmRun(true);
                  return;
                }
                void injectShellText(ask.sessionId, command, { run: true, clearLine: true });
                onClose();
              }}
            >
              {warning && confirmRun ? "Run anyway" : "Run"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
