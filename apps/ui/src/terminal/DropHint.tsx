import { useSyncExternalStore } from "react";
import { getDropTarget, subscribeDropTarget } from "./fileDrop";

/** While files are held over a session's terminal: where they would go, and what that does. */
export function DropHint({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const target = useSyncExternalStore(subscribeDropTarget, getDropTarget, getDropTarget);
  if (target !== sessionId) return null;
  return (
    <div
      data-drop-hint
      className="pointer-events-none absolute inset-0 z-30 flex items-end justify-center p-3 ring-2 ring-accent ring-inset"
    >
      <span className="rounded-md border border-line-strong bg-elevated px-3 py-1.5 text-ui text-fg">
        Drop to insert the path
      </span>
    </div>
  );
}
