import { useEffect, useRef, useState } from "react";
import {
  assistAsk,
  listApiKeys,
  onAssistDelta,
  probeHostTools,
  writeClipboardText,
  type AssistContextPayload,
} from "../lib/ipc";
import { detectChromeStyle } from "../lib/chrome";
import { getDefaultShell } from "../lib/prefs";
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
  const [hasKey, setHasKey] = useState<boolean | null>(null);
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
    void listApiKeys()
      .then((keys) => {
        if (gone) return;
        setHasKey(keys.length > 0);
        setApiKeyId(keys[0]?.id ?? "");
      })
      .catch((reason) => {
        if (!gone) setError(String(reason));
      });
    return () => {
      gone = true;
    };
  }, [reloadToken]);

  async function send(prompt: string): Promise<void> {
    const text = prompt.trim();
    if (!text) {
      setError("Enter a request.");
      return;
    }
    if (!apiKeyId) {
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
      const os = await osName(isLocal, hostId);
      const context: AssistContextPayload = {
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
      const result = await assistAsk({
        requestId,
        apiKeyId,
        mode: ask.mode,
        prompt: text,
        context,
      });
      if (result.command) {
        setCommand(result.command);
        setStream("");
      } else {
        setExplanation(result.text);
        setStream("");
      }
      setWarning(result.warning);
    } catch (reason) {
      setError(String(reason));
    } finally {
      unlisten();
      setBusy(false);
    }
  }

  useEffect(() => {
    if (started.current || hasKey !== true || !ask.prompt.trim()) return;
    started.current = true;
    void send(ask.prompt);
    // The opening request is sent once, when the key list has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasKey]);

  useEffect(() => {
    if (hasKey && !ask.prompt.trim()) field.current?.focus();
  }, [hasKey, ask.prompt]);

  if (hasKey === false) {
    return (
      <div className="border-t border-line bg-elevated px-3 py-3">
        <p className="m-0 text-ui text-fg">Assist is off until a provider is set up.</p>
        <p className="mt-1 mb-3 text-micro text-fg-muted">
          Add Azure OpenAI (endpoint, deployment name, and key) or any
          OpenAI-compatible API. Nothing is sent until you ask, and nothing runs
          until you press Run.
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
        <span className="truncate text-micro text-fg-muted">{hostLabel}</span>
        <button
          type="button"
          className="relative ml-auto text-micro text-fg-subtle after:absolute after:-inset-x-1.5 after:-top-2 after:-bottom-1.5 hover:text-fg"
          onClick={onClose}
        >
          Esc
        </button>
      </div>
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
            disabled={busy || hasKey === null}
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
            <Button variant="primary" type="submit" disabled={busy || hasKey === null}>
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
