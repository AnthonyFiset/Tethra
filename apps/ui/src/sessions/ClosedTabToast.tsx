/** What has just been closed, for as long as it can be brought back. */
import { Button } from "../components/ui/Button";
import { cn } from "../lib/cn";
import { closedNotice } from "./closeDecision";
import type { ClosedTab, Pane } from "./tabState";

/** Something to say about a tab that is not there any more. */
export interface TabNote {
  text: string;
  tone: "quiet" | "danger";
}

const ROW =
  "pointer-events-auto flex max-w-full items-center gap-x-3 gap-y-1.5 rounded-md border bg-elevated px-3 py-2 text-micro text-fg shadow-lg shadow-shade/85";

export function ClosedTabToast({
  closed,
  note,
  hostName,
  reopenKeys,
  onReopen,
  onEnd,
  onDismissNote,
}: {
  closed: readonly ClosedTab[] | undefined;
  note: TabNote | undefined;
  /** The name of a pane's host; unset for this computer. */
  hostName: (pane: Pane) => string | undefined;
  reopenKeys: string;
  onReopen: (id: string) => void;
  onEnd: (id: string) => void;
  onDismissNote: () => void;
}): React.JSX.Element {
  const id = closed?.at(-1)?.id;
  const group = closed?.filter((entry) => entry.id === id) ?? [];
  const notice = closedNotice(
    group.flatMap((entry) =>
      entry.panes.map((pane) => ({ verdict: entry.verdicts[pane.id], host: hostName(pane) })),
    ),
  );
  return (
    // It is there before it has something to say, or a screen reader says
    // nothing the first time.
    <div
      role="status"
      data-closed-tab-toast
      className="flex max-w-full flex-col items-end gap-2"
    >
      {note && (
        <button
          type="button"
          title="Dismiss"
          onClick={onDismissNote}
          className={cn(
            ROW,
            "cursor-pointer text-left",
            note.tone === "danger" ? "border-danger/40 text-danger" : "border-line-strong",
          )}
        >
          <span className="min-w-0 wrap-anywhere">{note.text}</span>
        </button>
      )}
      {id !== undefined && group.length > 0 && (
        <div className={cn(ROW, "border-line-strong max-[480px]:flex-wrap")}>
          <span className="min-w-0 wrap-anywhere">{notice.text}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {notice.endLabel && (
              <Button size="sm" variant="danger" onClick={() => onEnd(id)}>
                {notice.endLabel}
              </Button>
            )}
            <Button size="sm" onClick={() => onReopen(id)}>
              Reopen
              <kbd className="font-sans text-fg-subtle">{reopenKeys}</kbd>
            </Button>
          </span>
        </div>
      )}
    </div>
  );
}
