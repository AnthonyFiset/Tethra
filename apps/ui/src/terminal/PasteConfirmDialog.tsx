/**
 * The question Tethra asks before it writes text to a terminal that could
 * run something the user has not read. It says what will happen and shows
 * the text with its real line numbers. Everything in the text can be reached
 * from here, and nothing in it is drawn as nothing.
 */

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "../components/ui/Button";
import { Dialog } from "../components/ui/Dialog";
import { cn } from "../lib/cn";
import { onVaultLocked, onVaultStatus, writeClipboardText } from "../lib/ipc";
import {
  CONFIRM_DELAY_MS,
  answerPasteQuestion,
  cancelPasteQuestion,
  getPasteQuestion,
  subscribePasteQuestions,
  type PasteQuestion,
} from "./paste";
import { DISPLAY_MARK } from "./pure/displaySafe";
import {
  hasLineLongerThan,
  pastePreview,
  pasteQuestionCopy,
  previewHoldsAll,
  type PreviewLine,
} from "./pure/pasteQuestion";
import { countText } from "./pure/sizeText";
import { focusTerminal } from "./registry";

/**
 * Whether a yes given at `now` counts for a question that has been on show
 * since `shownAt`: not before it can have been read, nor while it is still to
 * be drawn.
 */
export function mayConfirm(shownAt: number | undefined, now: number): boolean {
  return shownAt !== undefined && now - shownAt >= CONFIRM_DELAY_MS;
}

/** The narrower panel holds about this many characters of a line. */
const NARROW_LINE_CHARS = 44;

/** How a tab is drawn: an arrow, as editors that show white space draw it. */
const TAB_MARK = "\u2192";
/** Stands in the number column where lines are left out. */
const GAP_MARK = "\u22ee";

/** The question a session's terminal has on show, if any. */
export function usePendingPaste(sessionId: string): PasteQuestion | undefined {
  const read = (): PasteQuestion | undefined => getPasteQuestion(sessionId);
  return useSyncExternalStore(subscribePasteQuestions, read, read);
}

/** Where a session's terminal stands for the user. */
interface Place {
  /** It is on screen. */
  visible: boolean;
  /** It is the one in use: of the panes of a split, one is. */
  active: boolean;
}

/**
 * Whether the keyboard goes back to where it was before a question, which
 * came up when the terminal stood at `then`. Once the user has gone to
 * another terminal it does not: what they type next is for that one.
 */
export function takesKeyboardBack(then: Place, now: Place): boolean {
  return now.visible && (now.active || !then.active);
}

interface PasteConfirmDialogProps extends Place {
  sessionId: string;
}

/**
 * Asks a session's question, when it has one and its terminal is on screen.
 * Draws nothing otherwise.
 */
export function PasteConfirmDialog({
  sessionId,
  visible,
  active,
}: PasteConfirmDialogProps): React.JSX.Element | null {
  const question = usePendingPaste(sessionId);
  const place = useRef<Place>({ visible, active });
  place.current = { visible, active };
  /** The question that was on show while the terminal was the one in use. */
  const [metInUse, setMetInUse] = useState<number>();
  if (question && active && metInUse !== question.id) setMetInUse(question.id);
  // The user agrees to a text for the terminal they work in. Once that is
  // another one, the home screen, or this view is gone, the answer is no. Of
  // two panes on screen nothing in the question says which one it is about.
  // It is gone in the same step, before the other terminal takes the keyboard.
  const left = !visible || (!active && question !== undefined && metInUse === question.id);
  useEffect(() => {
    if (question && left) cancelPasteQuestion(sessionId);
  }, [question, left, sessionId]);
  useEffect(() => () => cancelPasteQuestion(sessionId), [sessionId]);
  return question && !left ? <QuestionDialog question={question} place={place} /> : null;
}

/** What the user has opened or ticked in one question. */
interface Opened {
  /** The question these belong to; a question that replaces it starts closed. */
  id: number;
  all: boolean;
  lines: ReadonlySet<number>;
  stopAsking: boolean;
}

function nothingOpened(id: number): Opened {
  return { id, all: false, lines: new Set(), stopAsking: false };
}

interface QuestionDialogProps {
  question: PasteQuestion;
  /** Where the session's terminal stands, also after this dialog is gone. */
  place: RefObject<Place>;
}

function QuestionDialog({ question, place }: QuestionDialogProps): React.JSX.Element {
  const { sessionId, id, text } = question;
  const copy = pasteQuestionCopy(question);
  const [stored, setOpened] = useState(() => nothingOpened(id));
  const opened = stored.id === id ? stored : nothingOpened(id);
  const previewRef = useRef<HTMLDivElement>(null);
  const wide = useMemo(() => hasLineLongerThan(text, NARROW_LINE_CHARS), [text]);

  // The keyboard goes back to where it was when the question appeared. That
  // may be gone by now, a menu or a panel that closed as the question came
  // up; then the terminal takes it, or the next key would go nowhere.
  const [returnTo] = useState(() =>
    typeof document === "undefined" ? null : document.activeElement,
  );
  const [placeThen] = useState(() => place.current);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
      // After the dialog has let go of the keyboard. A development build
      // mounts twice; then the dialog is still up and keeps the keyboard.
      window.setTimeout(() => {
        if (shown.current || !takesKeyboardBack(placeThen, place.current)) return;
        if (document.activeElement !== document.body) return; // something else has it by now
        if (returnTo instanceof HTMLElement && returnTo !== document.body && returnTo.isConnected) {
          returnTo.focus({ preventScroll: true });
        } else {
          focusTerminal(sessionId);
        }
      }, 0);
    };
  }, [returnTo, sessionId, placeThen, place]);

  // The lock screen comes up over the terminal and takes the keyboard for the
  // password. A question that is still there would take it back.
  useEffect(() => {
    const lock = (): void => cancelPasteQuestion(sessionId);
    const watches = [
      onVaultStatus((status) => {
        if (!status.unlocked) lock();
      }),
      onVaultLocked(lock),
    ];
    return () => {
      for (const watch of watches) void watch.then((stop) => stop());
    };
  }, [sessionId]);

  // When the question was on show, which is not when it was put: a busy window
  // draws it late, and the Enter it must not take for a yes is waiting by then.
  // That key is handled before this timer, or right after it.
  const drawn = useRef<{ id: number; at: number }>(undefined);
  const confirmButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      drawn.current = { id, at: Date.now() };
      // The app takes the keyboard for the prompt box when a command ends, or
      // for the terminal when a program fills its screen. The dialog then
      // gives it back to the control it has seen take it. It has seen none:
      // the button had it before the dialog began to look. So it is told.
      document.activeElement?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    }, 0);
    // The palette or Settings can be opened over the question, by a shortcut.
    // When that is closed nobody has the keyboard, and the prompt box sends a
    // key that is nobody's to the shell. So the question takes it, and is on
    // show from now: an Enter meant for the other one is no yes to this.
    const closed = new MutationObserver(() => {
      if (document.activeElement !== document.body) return;
      drawn.current = { id, at: Date.now() };
      confirmButton.current?.focus({ preventScroll: true });
    });
    closed.observe(document.body, { childList: true });
    return () => {
      window.clearTimeout(timer);
      closed.disconnect();
    };
  }, [id]);

  const cancel = (): void => answerPasteQuestion(sessionId, id, { go: false });
  const confirm = (): void => {
    const shownAt = drawn.current?.id === id ? drawn.current.at : undefined;
    if (!mayConfirm(shownAt, Date.now())) return;
    answerPasteQuestion(sessionId, id, {
      go: true,
      stopAsking: question.canStopAsking && opened.stopAsking,
    });
  };
  // The control that opened something goes away with what it opened. When it
  // had the keyboard, the text takes it, so the arrow keys scroll at once.
  const keepKeyboard = (control: HTMLElement): void => {
    if (document.activeElement === control) previewRef.current?.focus({ preventScroll: true });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      title={copy.title}
      description={copy.sentences.map((sentence, index) => (
        <span key={sentence} className={cn("block max-w-[68ch]", index > 0 && "mt-1.5")}>
          {sentence}
        </span>
      ))}
      width={wide ? "lg" : "md"}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-x-2 gap-y-3">
          {question.canStopAsking && (
            <label className="mr-auto flex min-h-7 cursor-pointer items-center gap-2 text-ui text-fg-muted">
              <input
                type="checkbox"
                className="size-3.5 shrink-0"
                checked={opened.stopAsking}
                onChange={(event) => setOpened({ ...opened, stopAsking: event.target.checked })}
              />
              {"Don't ask again for multi-line pastes"}
            </label>
          )}
          {/* A pasted text is on the clipboard already. */}
          {question.kind === "insert" && <CopyButton key={id} text={text} />}
          <Button onClick={cancel}>Cancel</Button>
          <Button
            ref={confirmButton}
            variant="primary"
            autoFocus
            onClick={confirm}
            onKeyDown={(event) => {
              // A key that is still held from before is not an answer.
              if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
            }}
          >
            {copy.confirm}
          </Button>
        </div>
      }
    >
      <PastePreviewView
        text={text}
        label={question.kind === "insert" ? "Text to insert" : "Text to paste"}
        tabIsReason={question.reasons.includes("tab")}
        all={opened.all}
        openLines={opened.lines}
        regionRef={previewRef}
        onShowAll={(control) => {
          keepKeyboard(control);
          setOpened({ ...opened, all: true });
        }}
        onOpenLine={(number, control) => {
          keepKeyboard(control);
          setOpened({ ...opened, lines: new Set(opened.lines).add(number) });
        }}
      />
    </Dialog>
  );
}

/** Takes the text without sending it. The question stays open. */
function CopyButton({ text }: { text: string }): React.JSX.Element {
  const [outcome, setOutcome] = useState<string>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async (): Promise<void> => {
    const copied = await writeClipboardText(text);
    setOutcome(copied ? "Copied" : "Could not copy");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOutcome(undefined), 1500);
  };
  return (
    <Button variant="ghost" className="mr-auto -ml-3" onClick={() => void copy()}>
      {outcome ?? "Copy"}
    </Button>
  );
}

interface PastePreviewViewProps {
  text: string;
  /** What the text is, for a reader who cannot see it. */
  label: string;
  /** Tabs are among the reasons the user is asked: their marks stand out. */
  tabIsReason: boolean;
  /** The fold is open. */
  all: boolean;
  /** The long lines the user has opened. */
  openLines: ReadonlySet<number>;
  onShowAll(control: HTMLElement): void;
  onOpenLine(number: number, control: HTMLElement): void;
  regionRef?: RefObject<HTMLDivElement | null>;
}

const TEXT_CONTROL =
  "-mx-1 min-h-7 cursor-pointer rounded px-1 font-sans text-micro text-accent hover:text-accent-hover hover:underline";
const TEXT_NOTE = "font-sans text-micro text-fg-subtle";

/** The text of a question: numbered lines, a fold, and marks for what has no shape. */
export function PastePreviewView({
  text,
  label,
  tabIsReason,
  all,
  openLines,
  onShowAll,
  onOpenLine,
  regionRef,
}: PastePreviewViewProps): React.JSX.Element {
  const preview = useMemo(
    () => pastePreview(text, { all, open: openLines }),
    [text, all, openLines],
  );
  const drawn = [...preview.head, ...preview.tail];
  const hasTab = drawn.some((line) => line.parts.length > 1);
  const hasMark = drawn.some((line) => line.parts.some((part) => part.includes(DISPLAY_MARK)));
  // Only then does opening the fold show every line.
  const allFit = useMemo(() => previewHoldsAll(text), [text]);

  const row = (line: PreviewLine): ReactNode => (
    <Fragment key={line.number}>
      <span className="text-right text-fg-subtle tabular-nums">{line.number}</span>
      {/* Logical order, left to right, whatever the script: the order in
          which the characters are sent. */}
      <span
        data-selectable
        className="min-w-0 whitespace-pre-wrap [direction:ltr] [overflow-wrap:anywhere] [unicode-bidi:bidi-override]"
      >
        {line.open ? (
          // An opened line can be a hundred times as long as any other.
          textSections(line.parts.join("\t")).map((section, index) => (
            <span key={index} className="inline-block w-full [unicode-bidi:bidi-override]">
              <Tabbed parts={section.split("\t")} standOut={tabIsReason} />
            </span>
          ))
        ) : (
          <Tabbed parts={line.parts} standOut={tabIsReason} />
        )}
        {line.cut > 0 &&
          (line.open ? (
            <span className={cn("ml-2", TEXT_NOTE)}>
              {countText(line.cut, "more character")} not shown: the line is too long to draw
              in full.
            </span>
          ) : (
            <button
              type="button"
              className={cn("ml-2", TEXT_CONTROL)}
              onClick={(event) => onOpenLine(line.number, event.currentTarget)}
            >
              Show {countText(line.cut, "more character")}
            </button>
          ))}
      </span>
    </Fragment>
  );

  return (
    <>
      <div
        ref={regionRef}
        role="group"
        aria-label={label}
        tabIndex={0}
        // The font would join "->" into an arrow, the mark of a tab.
        className="rounded-md border border-line bg-base px-3 py-2 font-mono text-ui text-fg [font-variant-ligatures:none]"
      >
        <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3">
          {preview.head.map(row)}
          {preview.hidden > 0 && (
            <>
              <span aria-hidden className="self-center text-right text-fg-subtle">
                {GAP_MARK}
              </span>
              {all ? (
                <span className={cn("py-1.5", TEXT_NOTE)}>
                  {countText(preview.hidden, "line")} in between{" "}
                  {preview.hidden === 1 ? "is" : "are"} not shown: the text is too long to draw
                  in full.
                </span>
              ) : (
                <span>
                  <button
                    type="button"
                    className={TEXT_CONTROL}
                    onClick={(event) => onShowAll(event.currentTarget)}
                  >
                    {allFit ? `Show all ${countText(preview.total, "line")}` : "Show more lines"}
                  </button>
                </span>
              )}
            </>
          )}
          {preview.tail.map(row)}
        </div>
      </div>
      {(hasTab || hasMark) && (
        <p className="mt-2 mb-0 text-micro text-fg-subtle">
          {hasTab && (
            <>
              <span className={cn("font-mono", tabIsReason && "text-warning")}>{TAB_MARK}</span>{" "}
              is a tab.{" "}
            </>
          )}
          {hasMark && (
            <>
              <span className="font-mono text-warning">{DISPLAY_MARK}</span> stands for a
              character that cannot be seen. It is sent as it is.
            </>
          )}
        </p>
      )}
    </>
  );
}

/** Parts of a line with a mark for the tab between every two of them. */
function Tabbed({
  parts,
  standOut,
}: {
  parts: readonly string[];
  standOut: boolean;
}): React.JSX.Element {
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <span
              role="img"
              aria-label="tab"
              className={cn(
                "inline-block min-w-[2ch] text-center",
                standOut ? "text-warning" : "text-fg-subtle",
              )}
            >
              {TAB_MARK}
            </span>
          )}
          <Marked text={part} />
        </Fragment>
      ))}
    </>
  );
}

/** A part of a line, with each stand-in for an unseen character set apart. */
function Marked({ text }: { text: string }): React.JSX.Element {
  if (!text.includes(DISPLAY_MARK)) return <>{textRuns(text)}</>;
  return (
    <>
      {text.split(DISPLAY_MARK).map((piece, index) => (
        <Fragment key={index}>
          {index > 0 && (
            // A box of its own: WebKit needs ten seconds to lay out a line
            // with sixteen thousand of these as plain inline elements.
            <span
              role="img"
              aria-label="unseen character"
              className="inline-block text-warning"
            >
              {DISPLAY_MARK}
            </span>
          )}
          {textRuns(piece)}
        </Fragment>
      ))}
    </>
  );
}

// WebKit lays out a long run of text again from its start for every row it
// breaks, and looks through everything that stands in one line of text for
// each of them. With letters that join or carry marks a few kilobytes of
// pasted text held the window for seconds. So text is drawn in runs that fit
// in a row, each a text node of its own, and a line the user has opened in
// sections, each laid out by itself.
//
// Both are counted in letters: an accent stays with its letter and an emoji
// with its parts, up to eight of them, since a text can pile up thousands.
const RUN = /(?:[^](?:[\p{M}\p{Emoji_Modifier}]|\u200d[^]){0,8}){1,24}/gu;
const SECTION = /(?:[^](?:[\p{M}\p{Emoji_Modifier}]|\u200d[^]){0,8}){1,2000}/gu;

/** `text` in pieces that are drawn as one text node each. */
export function textRuns(text: string): string[] {
  return text.match(RUN) ?? [];
}

/** `text` in pieces that are laid out one by one. */
export function textSections(text: string): string[] {
  return text.match(SECTION) ?? [];
}
