/**
 * What the dialogs have in common that ask the user something for one
 * terminal: when the question goes away unanswered, when a yes counts, and
 * where the keyboard goes afterwards.
 */

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";

import type { Button } from "../components/ui/Button";
import { cn } from "../lib/cn";
import { onVaultLocked, onVaultStatus } from "../lib/ipc";
import { CONFIRM_DELAY_MS } from "./paste";
import { focusTerminal } from "./registry";

/**
 * Whether a yes given at `now` counts for a question that has been on show
 * since `shownAt`: not before it can have been read, nor while it is still to
 * be drawn.
 */
export function mayConfirm(shownAt: number | undefined, now: number): boolean {
  return shownAt !== undefined && now - shownAt >= CONFIRM_DELAY_MS;
}

/** Where a session's terminal stands for the user. */
export interface Place {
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

/** Says no to whatever a session is asking. */
type Cancel = (sessionId: string) => void;

/**
 * Whether a session's question, with the number `id`, may be on show while
 * its terminal stands at `now`; it is cancelled once it may not.
 */
export function useQuestionPlace(
  sessionId: string,
  id: number | undefined,
  now: Place,
  cancel: Cancel,
): { onShow: boolean; place: RefObject<Place> } {
  const { visible, active } = now;
  const place = useRef<Place>(now);
  place.current = { visible, active };
  /** The question that was on show while the terminal was the one in use. */
  const [metInUse, setMetInUse] = useState<number>();
  if (id !== undefined && active && metInUse !== id) setMetInUse(id);
  // The user agrees to something for the terminal they work in. Once that is
  // another one, the home screen, or this view is gone, the answer is no. Of
  // two panes on screen nothing in the question says which one it is about.
  // It is gone in the same step, before the other terminal takes the keyboard.
  const left = !visible || (!active && id !== undefined && metInUse === id);
  useEffect(() => {
    if (id !== undefined && left) cancel(sessionId);
  }, [id, left, sessionId, cancel]);
  useEffect(() => () => cancel(sessionId), [sessionId, cancel]);
  return { onShow: id !== undefined && !left, place };
}

interface OnShow {
  sessionId: string;
  id: number;
  /** Where the session's terminal stands, also after the dialog is gone. */
  place: RefObject<Place>;
  cancel: Cancel;
}

/** The keyboard and the timing of one question while it is on show. */
export function useQuestionOnShow({ sessionId, id, place, cancel }: OnShow): {
  /** For the button that goes ahead. */
  confirmProps: Pick<ComponentProps<typeof Button>, "ref" | "autoFocus" | "onKeyDown">;
  /** Whether a yes given now counts. */
  mayAnswer(): boolean;
} {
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
    const lock = (): void => cancel(sessionId);
    const watches = [
      onVaultStatus((status) => {
        if (!status.unlocked) lock();
      }),
      onVaultLocked(lock),
    ];
    return () => {
      for (const watch of watches) void watch.then((stop) => stop());
    };
  }, [sessionId, cancel]);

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

  return {
    confirmProps: {
      ref: confirmButton,
      autoFocus: true,
      onKeyDown: (event) => {
        // A key that is still held from before is not an answer.
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      },
    },
    mayAnswer: () =>
      mayConfirm(drawn.current?.id === id ? drawn.current.at : undefined, Date.now()),
  };
}

/** What the user is told, one sentence or thought per paragraph. */
export function QuestionSentences({ sentences }: { sentences: readonly string[] }): React.JSX.Element {
  return (
    <>
      {sentences.map((sentence, index) => (
        <span
          key={sentence}
          className={cn("block max-w-[68ch] wrap-anywhere", index > 0 && "mt-1.5")}
        >
          {sentence}
        </span>
      ))}
    </>
  );
}
