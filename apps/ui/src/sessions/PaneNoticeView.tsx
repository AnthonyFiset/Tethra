import { useEffect, useState } from "react";
import { Button } from "../components/ui/Button";
import { cn } from "../lib/cn";
import { type PaneActionId, type PaneNotice, paneNotice } from "./paneStatus";
import type { PaneView } from "./paneView";

const DOT: Record<PaneNotice["tone"], string> = {
  busy: "bg-warning",
  quiet: "bg-line-strong",
  danger: "bg-danger",
};

/** The pane's notice, counting down while it waits. */
export function usePaneNotice(
  pane: Pick<PaneView, "kind" | "status" | "everConnected" | "hostId">,
  place: string,
): PaneNotice | null {
  const [now, setNow] = useState(() => Date.now());
  const waiting = pane.status.s === "waiting";
  useEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waiting, pane.status]);
  return paneNotice(pane, place, now);
}

/**
 * Says what became of a pane's session and offers what can be done.
 *
 * `strip`: one row under the terminal, whose last output can still be read.
 * `page`: the pane never had a session, so the notice is all there is in it.
 */
export function PaneNoticeView({
  notice,
  shape,
  inert,
  onAction,
}: {
  notice: PaneNotice;
  shape: "strip" | "page";
  /** The pane is mounted but not seen: the keyboard must not get to its buttons. */
  inert: boolean;
  onAction: (action: PaneActionId) => void;
}): React.JSX.Element {
  const page = shape === "page";
  // The seconds change all the time: a screen reader hears what happened, once.
  const text = (
    <div className={cn("min-w-0", page ? "max-w-[52ch]" : "flex-1 basis-60")}>
      <p
        role="status"
        className={cn("flex items-baseline gap-2 text-fg", page ? "text-[15px] font-semibold" : "text-ui")}
      >
        <span
          aria-hidden="true"
          className={cn("size-[7px] shrink-0 -translate-y-px rounded-full", DOT[notice.tone])}
        />
        <span className="min-w-0 break-words" data-selectable>
          {notice.title}
        </span>
      </p>
      {notice.detail && (
        <p
          className={cn(
            "pl-[15px] break-words text-fg-muted tabular-nums",
            page ? "mt-1.5 text-ui" : "text-micro",
          )}
          data-selectable
        >
          {notice.detail}
        </p>
      )}
    </div>
  );
  const actions = (
    <div className={cn("flex flex-wrap items-center gap-1.5", page && "mt-4 pl-[15px]")}>
      {notice.actions.map((action, index) => (
        <Button
          key={action.id}
          type="button"
          size={page ? "md" : "sm"}
          variant={action.id === "endSession" ? "danger" : index === 0 ? "subtle" : "ghost"}
          onClick={() => onAction(action.id)}
        >
          {action.label}
        </Button>
      ))}
    </div>
  );
  return page ? (
    <div
      data-pane-notice={notice.tone}
      inert={inert}
      className="absolute inset-0 z-10 flex flex-col items-start justify-center overflow-y-auto bg-base px-6 py-8 sm:px-12"
    >
      {text}
      {actions}
    </div>
  ) : (
    <div
      data-pane-notice={notice.tone}
      inert={inert}
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-surface px-3 py-2"
    >
      {text}
      {actions}
    </div>
  );
}
