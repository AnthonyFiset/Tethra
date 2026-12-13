import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "../lib/cn";
import {
  dismissNotice,
  drawnNotices,
  getNotices,
  holdNotice,
  progressFraction,
  setNoticesName,
  setNoticesShown,
  subscribeNotices,
  type DrawnNotice,
  type Notice,
  type NoticeTone,
} from "./notices";
import { focusTerminal } from "./registry";

/** How long a row takes to fade out; matches the transition on the row. */
const FADE_MS = 120;

/** State is a dot and plain text: the colour is on the dot only. */
const TONE_DOT: Record<NoticeTone, string> = {
  info: "bg-fg-subtle",
  success: "bg-success",
  warning: "bg-warning",
};

/** The rows of a session's notice strip, oldest first. */
export function useNotices(sessionId: string): readonly Notice[] {
  const read = (): readonly Notice[] => getNotices(sessionId);
  return useSyncExternalStore(subscribeNotices, read, read);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** The session's rows plus the ones still fading out. */
function useDrawnNotices(sessionId: string): readonly DrawnNotice[] {
  const live = useNotices(sessionId);
  const [seen, setSeen] = useState(live);
  const [drawn, setDrawn] = useState<readonly DrawnNotice[]>(() =>
    drawnNotices([], live),
  );
  if (seen !== live) {
    // Worked out while rendering, so a new row is drawn in the same frame as
    // the change that brought it.
    setSeen(live);
    setDrawn(drawnNotices(prefersReducedMotion() ? [] : drawn, live));
  }

  const fades = useRef(new Map<number, number>());
  useEffect(() => {
    for (const { notice, leaving } of drawn) {
      if (!leaving || fades.current.has(notice.id)) continue;
      const timer = window.setTimeout(() => {
        fades.current.delete(notice.id);
        setDrawn((rows) => rows.filter((row) => row.notice.id !== notice.id));
      }, FADE_MS);
      fades.current.set(notice.id, timer);
    }
  }, [drawn]);
  useEffect(() => {
    const pending = fades.current;
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return drawn;
}

function NoticeRow({ notice, leaving }: DrawnNotice): React.JSX.Element {
  const { sessionId, key, action, progress } = notice;
  const textId = useId();

  // The pointer over the row, or the keyboard on its button, keeps the row:
  // it must not go while someone is about to use it.
  const holds = useRef<{ pointer?: () => void; keyboard?: () => void }>({});
  const hold = (by: "pointer" | "keyboard"): void => {
    holds.current[by] ??= holdNotice(sessionId, key);
  };
  const letGo = (by: "pointer" | "keyboard"): void => {
    holds.current[by]?.();
    holds.current[by] = undefined;
  };
  useEffect(() => {
    const held = holds.current;
    return () => {
      held.pointer?.();
      held.keyboard?.();
    };
  }, []);

  return (
    <div
      data-notice-key={key}
      data-notice-tone={notice.tone}
      aria-atomic="true"
      // A row that shows progress is read out when it appears, not each time
      // its numbers move.
      aria-live={progress ? "off" : undefined}
      className={cn(
        // As wide as its text needs, up to 420px or the whole strip in a
        // narrow terminal. A notice that is cut short says the wrong thing,
        // so in a strip too narrow for both the button goes below the text.
        "pointer-events-auto flex max-w-[min(420px,100%)] items-start gap-x-2 gap-y-1.75 @max-[14.5rem]:flex-wrap rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 text-micro text-fg-muted shadow-lg shadow-shade/85 select-none",
        "transition-opacity duration-120 starting:opacity-0",
        leaving && "pointer-events-none opacity-0",
      )}
      // A click in the strip must not take the keyboard away from the
      // terminal or the prompt box.
      onMouseDown={(event) => event.preventDefault()}
      // A notice has no menu of its own, and the terminal's menu (Copy,
      // Paste, Clear) is not about the notice.
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerEnter={() => hold("pointer")}
      onPointerLeave={() => letGo("pointer")}
      onFocus={() => hold("keyboard")}
      onBlur={() => letGo("keyboard")}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2 @max-[14.5rem]:basis-full">
        <span aria-hidden="true" className="flex h-[1.4em] shrink-0 items-center">
          <span className={cn("size-1.5 rounded-full", TONE_DOT[notice.tone])} />
        </span>
        <div className="min-w-0 flex-1">
          <p
            id={textId}
            className="line-clamp-5 wrap-anywhere"
            onClick={() => dismissNotice(sessionId, key)}
          >
            {notice.text}
          </p>
          {progress && (
            <span
              role="progressbar"
              aria-labelledby={textId}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progressFraction(progress) * 100)}
              className="mt-1 mb-0.5 block h-0.5 overflow-hidden rounded-full bg-line-strong"
            >
              <span
                className="block h-full rounded-full bg-accent"
                style={{ width: `${progressFraction(progress) * 100}%` }}
              />
            </span>
          )}
        </div>
      </div>
      {action && (
        <button
          type="button"
          // A row that is fading out is no longer there to be used.
          tabIndex={leaving ? -1 : undefined}
          // Negative margins make the target as tall as a one-line row,
          // border included, without making the row taller. The focus ring
          // is drawn inside the button so that it stays inside the row.
          //
          // Beside the text a label takes at most half of the strip and goes
          // on in a second line after that: a long one would leave the text
          // no room otherwise.
          className="-my-1.75 -mr-1 ml-auto max-w-[50cqw] @max-[14.5rem]:max-w-full shrink-0 cursor-pointer rounded px-1 py-1.75 text-left wrap-anywhere text-accent outline-none hover:text-accent-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          onClick={() => {
            if (leaving) return;
            // Dismiss first: the action may show a new notice under this key.
            // If the keyboard is on this button, the strip gives it back to
            // the terminal as the row goes, before the action runs.
            dismissNotice(sessionId, key);
            action.run();
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

interface TerminalNoticesProps {
  sessionId: string;
  /** What the user calls the session. */
  label?: string;
  /** Whether the session's terminal is on screen. */
  visible: boolean;
  /** The find bar is open: the strip sits below it. */
  findOpen: boolean;
}

/**
 * Up to three short rows at the top right of a terminal: what a program did,
 * or what Tethra refused. An overlay that takes no room from the terminal and
 * no pointer events outside its rows.
 */
export function TerminalNotices({
  sessionId,
  label,
  visible,
  findOpen,
}: TerminalNoticesProps): React.JSX.Element {
  const drawn = useDrawnNotices(sessionId);

  useEffect(() => setNoticesName(sessionId, label ?? ""), [sessionId, label]);

  // Rows keep their time while nobody can see them.
  useEffect(() => {
    setNoticesShown(sessionId, visible);
    return () => setNoticesShown(sessionId, false);
  }, [sessionId, visible]);

  // A button that is taken away while the keyboard is on it leaves the
  // keyboard nowhere. So when the rows change and the button under the
  // keyboard is about to go, the keyboard returns to the terminal, as it does
  // when the find bar closes. The store tells its listeners before the page
  // is redrawn, so the button is still there to be asked.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(
    () =>
      subscribeNotices(() => {
        const focused = document.activeElement;
        if (!focused || !strip.current?.contains(focused)) return;
        const key = focused.closest<HTMLElement>("[data-notice-key]")?.dataset
          .noticeKey;
        const notice = getNotices(sessionId).find((row) => row.key === key);
        if (!notice?.action) focusTerminal(sessionId);
      }),
    [sessionId],
  );

  return (
    <div
      ref={strip}
      // Always present, so a screen reader is already listening when the
      // first row arrives; it reads each new row once, by itself.
      role="status"
      aria-live="polite"
      aria-atomic="false"
      data-terminal-notices
      className={cn(
        // They stand below a pinned header, as the find bar does (blockChrome.ts
        // says how far it reaches).
        "pointer-events-none absolute z-30 @container mt-(--block-pinned-h) flex flex-col items-end gap-1.5",
        // Below the find bar, the rows share its right edge.
        findOpen ? "inset-x-2 top-13" : "inset-x-3 top-2",
      )}
    >
      {visible &&
        drawn.map((row) => <NoticeRow key={row.notice.id} {...row} />)}
    </div>
  );
}
