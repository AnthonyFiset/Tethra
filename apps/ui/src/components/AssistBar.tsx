import { useEffect, useState } from "react";
import {
  assistExplain,
  assistPropose,
  listApiKeys,
  type ApiKeySummaryDto,
  type AssistContextPayload,
} from "../lib/ipc";
import { armShellInjectGate } from "../terminal/inject";
import { displaySafe } from "../terminal/pure/displaySafe";
import { Button } from "./ui/Button";
import { ErrorBanner, inputClass } from "./ui/Field";

interface AssistBarProps {
  context: AssistContextPayload;
  reloadToken?: number;
  onInsert: (command: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

export function AssistBar({
  context,
  reloadToken = 0,
  onInsert,
  onOpenSettings,
  onClose,
}: AssistBarProps): React.JSX.Element {
  const [keys, setKeys] = useState<ApiKeySummaryDto[]>([]);
  const [apiKeyId, setApiKeyId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [result, setResult] = useState<string>();
  const [mode, setMode] = useState<"command" | "explain">("command");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let gone = false;
    void listApiKeys()
      .then((next) => {
        if (gone) return;
        setKeys(next);
        setApiKeyId((current) =>
          next.some((key) => key.id === current) ? current : next[0]?.id || "",
        );
        setLoaded(true);
      })
      .catch((reason) => {
        if (!gone) setError(String(reason));
      });
    return () => {
      gone = true;
    };
  }, [reloadToken]);

  async function run(kind: "command" | "explain"): Promise<void> {
    setError(undefined);
    setResult(undefined);
    if (!apiKeyId) {
      setError("Add an Assist API key first.");
      return;
    }
    if (!prompt.trim()) {
      setError("Enter a prompt.");
      return;
    }
    setBusy(true);
    setMode(kind);
    try {
      if (kind === "command") {
        const proposed = await assistPropose(apiKeyId, prompt.trim(), context);
        setResult(proposed.command);
      } else {
        const explained = await assistExplain(apiKeyId, prompt.trim(), context);
        setResult(explained.text);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!loaded && !error) {
    return (
      <div className="border-b border-line bg-elevated px-3 py-2 text-micro text-fg-subtle">
        Assist
      </div>
    );
  }

  if (loaded && !error && keys.length === 0) {
    return (
      <div className="border-b border-line bg-elevated px-3 py-3">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-micro font-semibold tracking-[0.1em] text-fg-subtle uppercase">
            Assist
          </span>
          <button
            type="button"
            className="relative ml-auto text-micro text-fg-subtle after:absolute after:-inset-x-1.5 after:-top-2 after:-bottom-1.5 hover:text-fg"
            onClick={onClose}
          >
            Esc
          </button>
        </div>
        <p className="m-0 text-ui text-fg">Assist is off until a provider is set up.</p>
        <p className="mt-1 mb-3 text-micro text-fg-muted">
          Add Azure OpenAI (endpoint, deployment name, and key) or any
          OpenAI-compatible API. Nothing is sent until you ask.
        </p>
        <Button variant="primary" onClick={onOpenSettings}>
          Set up Assist
        </Button>
      </div>
    );
  }

  return (
    <div className="border-b border-line bg-elevated px-3 py-2">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-micro font-semibold tracking-[0.1em] text-fg-subtle uppercase">
          Assist
        </span>
        <span className="truncate text-micro text-fg-muted">
          {context.hostLabel}
          {context.cwd ? ` · ${displaySafe(context.cwd)}` : ""}
        </span>
        <button
          type="button"
          className="relative ml-auto text-micro text-accent after:absolute after:inset-x-0 after:-top-2 after:-bottom-1.5 hover:underline"
          onClick={onOpenSettings}
        >
          Providers
        </button>
        <button
          type="button"
          className="relative text-micro text-fg-subtle after:absolute after:-inset-x-1.5 after:-top-2 after:-bottom-1.5 hover:text-fg"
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

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={apiKeyId}
          onChange={(event) => setApiKeyId(event.target.value)}
          disabled={busy || keys.length === 0}
          className={`${inputClass} w-40`}
        >
          {keys.length === 0 && <option value="">No API keys</option>}
          {keys.map((key) => (
            <option key={key.id} value={key.id}>
              {key.label}
            </option>
          ))}
        </select>
        <input
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void run("command");
            }
            if (event.key === "Escape") onClose();
          }}
          placeholder="Ask for a command… (never auto-runs)"
          disabled={busy}
          autoFocus
          className={`${inputClass} min-w-[16rem] flex-1`}
        />
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void run("command")}
        >
          {busy && mode === "command" ? "…" : "Propose"}
        </Button>
        <Button
          variant="subtle"
          disabled={busy}
          onClick={() => void run("explain")}
        >
          {busy && mode === "explain" ? "…" : "Explain"}
        </Button>
      </div>

      {result && (
        <div className="mt-2 flex flex-col gap-2 rounded-md border border-line bg-base px-3 py-2">
          <pre
            className="m-0 max-h-32 overflow-auto whitespace-pre-wrap font-mono text-micro text-fg"
            data-selectable
          >
            {result}
          </pre>
          <div className="flex justify-end gap-2">
            <Button
              variant="subtle"
              onClick={() => {
                setResult(undefined);
              }}
            >
              Discard
            </Button>
            {mode === "command" && result && (
              <Button
                variant="primary"
                onPointerDown={(event) => {
                  event.preventDefault();
                  armShellInjectGate();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onInsert(result);
                  onClose();
                }}
              >
                Insert
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
