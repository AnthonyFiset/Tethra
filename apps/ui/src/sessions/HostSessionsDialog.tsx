/**
 * The sessions that go on at a host without a tab. The host is asked when this
 * is opened, after one is ended here, and at no other time.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/Button";
import { Dialog } from "../components/ui/Dialog";
import { type MuxSessionDto, listMuxSessions } from "../lib/ipc";
import { displaySafe } from "../terminal/pure/displaySafe";
import { replaceKnown } from "./keptSessions";

type Answer =
  | { s: "asking" }
  | { s: "failed"; error: string }
  | { s: "here"; sessions: MuxSessionDto[]; at: number };

/** How long ago, in the one unit that says enough. */
export function startedAgo(created: number, now: number): string {
  const minutes = Math.floor((now / 1_000 - created) / 60);
  if (minutes < 1) return "Started just now";
  if (minutes < 60) return `Started ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Started ${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `Started ${days} ${days === 1 ? "day" : "days"} ago`;
}

export function HostSessionsDialog({
  host,
  elsewhere,
  onReattach,
  onEnd,
  onClose,
}: {
  host: { id: string; label: string };
  /** Sessions that have a tab, or a project to open them with. */
  elsewhere: ReadonlySet<string>;
  onReattach: (name: string) => void;
  onEnd: (name: string) => Promise<void>;
  onClose: () => void;
}): React.JSX.Element {
  const [answer, setAnswer] = useState<Answer>({ s: "asking" });
  const [ending, setEnding] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string>();
  const latest = useRef(0);

  const ask = useCallback(async (): Promise<void> => {
    const mine = (latest.current += 1);
    try {
      const sessions = await listMuxSessions(host.id);
      replaceKnown(
        host.id,
        sessions.map((session) => session.name),
      );
      if (mine === latest.current) setAnswer({ s: "here", sessions, at: Date.now() });
    } catch (reason) {
      if (mine === latest.current) setAnswer({ s: "failed", error: String(reason) });
    }
  }, [host.id]);

  useEffect(() => {
    void ask();
    return () => {
      latest.current += 1;
    };
  }, [ask]);

  async function end(name: string): Promise<void> {
    setFailure(undefined);
    setEnding((current) => new Set(current).add(name));
    try {
      await onEnd(name);
      await ask();
    } catch (reason) {
      setFailure(`It could not be ended. ${String(reason)}`);
    } finally {
      setEnding((current) => new Set([...current].filter((other) => other !== name)));
    }
  }

  const label = displaySafe(host.label, 60);
  const sessions =
    answer.s === "here" ? answer.sessions.filter(({ name }) => !elsewhere.has(name)) : [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Sessions on ${label}`}
      description="They keep running there without a tab."
      width="md"
    >
      <div aria-live="polite" className="flex flex-col gap-2">
        {answer.s === "asking" && <p className="m-0 text-ui text-fg-muted">Asking {label}…</p>}
        {answer.s === "failed" && (
          <div className="flex flex-col items-start gap-2.5">
            <p className="m-0 text-ui wrap-anywhere text-fg">
              {label} did not say what runs there. {displaySafe(answer.error, 300)}
            </p>
            <Button
              onClick={() => {
                setAnswer({ s: "asking" });
                void ask();
              }}
            >
              Try again
            </Button>
          </div>
        )}
        {answer.s === "here" && sessions.length === 0 && (
          <p className="m-0 text-ui text-fg-muted">
            Nothing runs there without a tab. A session you keep when you close its tab is listed
            here.
          </p>
        )}
        {answer.s === "here" &&
          sessions.map(({ name, created, attached, command }) => {
            const what = displaySafe(command, 60) || "Unknown program";
            return (
              <div
                key={name}
                data-host-session={name}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-line bg-base px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 basis-40">
                  <span className="block truncate font-mono text-ui text-fg">{what}</span>
                  <span className="block text-micro text-fg-subtle">
                    {startedAgo(created, answer.at)}
                    {attached && ", open in another window or on another computer"}
                  </span>
                </div>
                <span className="flex gap-1.5">
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={ending.has(name)}
                    aria-label={`End ${what}`}
                    onClick={() => void end(name)}
                  >
                    {ending.has(name) ? "Ending…" : "End"}
                  </Button>
                  <Button
                    size="sm"
                    disabled={ending.has(name)}
                    aria-label={`Reattach ${what}`}
                    onClick={() => onReattach(name)}
                  >
                    Reattach
                  </Button>
                </span>
              </div>
            );
          })}
        {failure && (
          <p className="m-0 text-micro wrap-anywhere text-danger">{displaySafe(failure, 300)}</p>
        )}
      </div>
    </Dialog>
  );
}
