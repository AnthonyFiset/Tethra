/**
 * What a session printed while this window had no connection to it. The host is
 * asked when the user wants to see it, and at no other time.
 *
 * It is shown here and not put into the terminal: the rows there would move,
 * and with them what the blocks know about them. Nothing that a program printed
 * is an order here either, it is drawn as text and nothing else.
 */
import { useEffect, useState } from "react";

import { Button } from "../components/ui/Button";
import { Dialog } from "../components/ui/Dialog";
import { muxKeptOutput, writeClipboardText } from "../lib/ipc";
import { displaySafe } from "../terminal/pure/displaySafe";
import type { MissedOutput } from "./reconnect";
import { missedLines } from "./resync";

/** A line longer than this is cut. No terminal is as wide. */
const LINE_MAX = 2_000;

type Answer =
  | { s: "asking" }
  | { s: "failed"; error: string }
  | { s: "here"; text: string; lines: number; whole: boolean };

async function load(sessionId: string, { before, now }: MissedOutput): Promise<Answer> {
  try {
    const { lines, whole } = missedLines(await muxKeptOutput(sessionId), before, now);
    const text = lines.map((line) => displaySafe(line, LINE_MAX)).join("\n");
    return { s: "here", text, lines: lines.length, whole };
  } catch (reason) {
    return { s: "failed", error: displaySafe(String(reason), 300) };
  }
}

export function MissedOutputDialog({
  missed,
  onClose,
}: {
  missed: MissedOutput & { sessionId: string };
  onClose: () => void;
}): React.JSX.Element {
  const [answer, setAnswer] = useState<Answer>({ s: "asking" });
  const [copied, setCopied] = useState(false);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    let wanted = true;
    void load(missed.sessionId, missed).then((said) => {
      if (wanted) setAnswer(said);
    });
    return () => {
      wanted = false;
    };
  }, [missed, asked]);

  const some = answer.s === "here" && answer.lines > 0;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Missed output"
      description="What the session printed while there was no connection, without colors."
      width="xl"
      scrollBody={false}
      footer={
        some ? (
          <Button
            onClick={() => void writeClipboardText(answer.text).then(() => setCopied(true))}
          >
            {copied ? "Copied" : "Copy all"}
          </Button>
        ) : undefined
      }
    >
      <div className="flex min-h-0 flex-col gap-2.5 px-5 py-4">
        <div aria-live="polite" className="flex flex-col gap-2.5 empty:hidden">
          {answer.s === "asking" && (
            <p className="m-0 text-ui text-fg-muted">Asking the host…</p>
          )}
          {answer.s === "failed" && (
            <div className="flex flex-col items-start gap-2.5">
              <p className="m-0 text-ui wrap-anywhere text-fg">
                The host did not send it. {answer.error}
              </p>
              <Button
                onClick={() => {
                  setAnswer({ s: "asking" });
                  setAsked((count) => count + 1);
                }}
              >
                Try again
              </Button>
            </div>
          )}
          {answer.s === "here" && !some && (
            <p className="m-0 text-ui text-fg-muted">
              Nothing is missing. The terminal shows everything the host has kept.
            </p>
          )}
          {some && !answer.whole && (
            <p className="m-0 text-ui text-fg-muted">
              The place where the connection was lost is not in here. These are the last{" "}
              {answer.lines} lines before the new screen.
            </p>
          )}
        </div>
        {some && (
          <pre
            tabIndex={0}
            aria-label="Missed output"
            data-missed-output
            className="m-0 max-h-[55vh] min-h-0 overflow-auto rounded-md border border-line bg-base px-3 py-2.5 font-mono text-ui whitespace-pre text-fg"
          >
            {answer.text}
          </pre>
        )}
      </div>
    </Dialog>
  );
}
