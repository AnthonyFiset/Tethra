import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { cn } from "../lib/cn";
import {
  clearTerminalSearch,
  findInTerminal,
  findTerminalNext,
  findTerminalPrevious,
  limitTerminalSearch,
  onTerminalSearchResults,
} from "./registry";
import { chosenPlace, chosenRows, setFindOpener, type FindPlace } from "./blockFind";
import { subscribeBlockChanges } from "./blocks";
import { focusSessionInput } from "./input/focus";

interface TerminalFindBarProps {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  /** Opens the bar. The menu of a block has Find only where this is given. */
  onOpen?: () => void;
}

export function TerminalFindBar({
  sessionId,
  open,
  onClose,
  onOpen,
}: TerminalFindBarProps): React.JSX.Element | null {
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The chosen blocks that Find is limited to. null: it looks everywhere.
  const [place, setPlace] = useState<FindPlace | null>(null);
  const placeKey = place?.key;
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [resultIndex, setResultIndex] = useState(-1);
  const [resultCount, setResultCount] = useState(0);

  const closeRef = useRef(onClose);
  const openRef = useRef(onOpen);
  useEffect(() => {
    closeRef.current = onClose;
    openRef.current = onOpen;
  });

  // Opened with a block chosen, the bar is for that block, also when it was
  // open already and is asked for from the block's menu.
  useEffect(() => {
    setPlace(open ? chosenPlace(sessionId) : null);
  }, [open, sessionId]);

  const opens = onOpen !== undefined;
  useEffect(() => {
    if (!opens) return;
    return setFindOpener(sessionId, () => {
      openRef.current?.();
      setPlace(chosenPlace(sessionId));
      inputRef.current?.focus();
    });
  }, [opens, sessionId]);

  // It goes with the choice to another block, and ends when the choice does.
  useEffect(() => {
    if (!open || placeKey === undefined) return;
    return subscribeBlockChanges(sessionId, () => {
      const now = chosenPlace(sessionId);
      if (now) {
        setPlace((was) => (was?.key === now.key && was.label === now.label ? was : now));
        return;
      }
      // What ended it may have taken the keyboard already.
      const typing = barRef.current?.contains(document.activeElement) ?? false;
      closeRef.current();
      if (typing) focusSessionInput(sessionId);
    });
  }, [open, placeKey, sessionId]);

  useEffect(() => {
    if (!open) return;
    limitTerminalSearch(sessionId, placeKey === undefined ? null : () => chosenRows(sessionId));
    const unlisten = onTerminalSearchResults(sessionId, (index, count) => {
      setResultIndex(index);
      setResultCount(count);
    });
    return () => {
      unlisten();
      limitTerminalSearch(sessionId, null);
    };
  }, [open, placeKey, sessionId]);

  useEffect(() => {
    if (!open) {
      clearTerminalSearch(sessionId);
      setQuery("");
      setResultIndex(-1);
      setResultCount(0);
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open, sessionId]);

  useEffect(() => {
    if (!open) return;
    if (!query) {
      clearTerminalSearch(sessionId);
      setResultIndex(-1);
      setResultCount(0);
      return;
    }
    findInTerminal(sessionId, query, caseSensitive);
  }, [query, caseSensitive, open, placeKey, sessionId]);

  if (!open) return null;

  function close(): void {
    clearTerminalSearch(sessionId);
    onClose();
    focusSessionInput(sessionId);
  }

  function next(): void {
    if (!query) return;
    findTerminalNext(sessionId, query, { caseSensitive });
  }

  function prev(): void {
    if (!query) return;
    findTerminalPrevious(sessionId, query, { caseSensitive });
  }

  const countLabel =
    resultCount === 0
      ? "No results"
      : `${Math.max(1, resultIndex + 1)} of ${resultCount}`;

  return (
    <div
      ref={barRef}
      // Below a pinned header (blockChrome.ts says how far it reaches).
      className="absolute top-2 right-2 z-40 mt-(--block-pinned-h) flex max-w-[calc(100%-16px)] items-center gap-1 rounded-md border border-line-strong bg-elevated px-1.5 py-1 shadow-lg shadow-shade/65"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        // On a button of the bar, Enter presses that button.
        if (event.key === "Enter" && event.target === inputRef.current) {
          event.preventDefault();
          event.stopPropagation();
          // Up, from the newest match to older ones.
          if (event.shiftKey) next();
          else prev();
        }
      }}
    >
      {place ? (
        <span className="flex h-7 max-w-48 min-w-16 shrink-[2] items-center gap-0.5 rounded bg-active pl-2 text-ui text-fg">
          <span className="truncate font-mono text-micro" title={`Only in: ${place.label}`}>
            {place.label}
          </span>
          <button
            type="button"
            title="Search everything"
            aria-label={`Only in ${place.label}. Search everything`}
            onClick={() => {
              setPlace(null);
              inputRef.current?.focus();
            }}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X size={12} />
          </button>
        </span>
      ) : null}
      <input
        ref={inputRef}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={place ? "Find in block" : "Find"}
        aria-label={place ? `Find in ${place.label}` : "Find in terminal"}
        className="h-7 w-40 min-w-0 shrink rounded border border-line bg-base px-2 text-ui text-fg outline-none focus:border-accent"
      />
      <span
        className={cn(
          "min-w-14 shrink-0 text-center font-mono text-micro",
          resultCount === 0 && query ? "text-fg-subtle" : "text-fg-muted",
        )}
      >
        {query ? countLabel : ""}
      </span>
      <button
        type="button"
        title="Previous (Enter)"
        aria-label="Previous match"
        onClick={prev}
        className="grid size-7 cursor-pointer place-items-center rounded text-fg-muted hover:bg-hover hover:text-fg"
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        title="Next (Shift+Enter)"
        aria-label="Next match"
        onClick={next}
        className="grid size-7 cursor-pointer place-items-center rounded text-fg-muted hover:bg-hover hover:text-fg"
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        title="Match case"
        aria-pressed={caseSensitive}
        onClick={() => setCaseSensitive((value) => !value)}
        className={cn(
          "grid h-7 min-w-7 cursor-pointer place-items-center rounded px-1 font-mono text-micro font-semibold",
          caseSensitive
            ? "bg-accent/20 text-accent"
            : "text-fg-muted hover:bg-hover hover:text-fg",
        )}
      >
        Aa
      </button>
      <button
        type="button"
        title="Close (Esc)"
        aria-label="Close find"
        onClick={close}
        className="grid size-7 cursor-pointer place-items-center rounded text-fg-muted hover:bg-hover hover:text-fg"
      >
        <X size={14} />
      </button>
    </div>
  );
}
