/**
 * The blocks and the keyboard.
 *
 * Blocks are chosen in a list beside the prompt (see blockChrome.ts). Command
 * with the up arrow goes from the prompt, or from a program that runs, into the
 * list; from there on the arrows move in it. `listKey` and `promptKey` are the
 * tables of the keys, and `pressBlockKey` carries them out.
 *
 * Two rules stand above them. A chord that the prompt, a program, a menu or the
 * app has a use for keeps it. And what is typed is never lost: a key the list
 * has no use for gives the keyboard back to the session and is typed there.
 *
 * Enter on a focused button presses it here, before anything else sees the key.
 * A button has a name (`data-button`) by which it is found again when the menu
 * it opened closes: the element may have been made anew meanwhile.
 */

import type { ChoiceStep } from "./blockChoice";
import { copyChosen, insertFrom } from "./blockMenuBridge";
import { chosenBlocks, endChoice, hasChoice, stepChoice, type BlockChromeEntry } from "./blocks";
import { focusSessionInput } from "./input/focus";

/** The fields of a key event that the tables read. */
export interface BlockKeyEvent {
  key: string;
  code: string;
  keyCode: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
}

export type BlockKey =
  /** Choose another block, or with `extend` one more. */
  | { do: "step"; to: ChoiceStep; extend: boolean }
  | { do: "copy"; what: "copyCommand" | "copyOutput" | "copyBlock" }
  /** Put the command at the prompt. It is not run. */
  | { do: "insert" }
  | { do: "menu" }
  /** Go to the block's buttons. */
  | { do: "tools" }
  /** End the choice and go back to the prompt. */
  | { do: "leave" }
  /** End the choice, and nothing else. A shell takes Esc for the first half of a
   * key, and would keep the next letter. */
  | { do: "letGo" }
  /** End the choice. The key is the session's all the same. */
  | { do: "drop" }
  | { do: "scroll"; pages: 1 | -1 }
  /** Go to the last row. The keyboard stays where it is. */
  | { do: "end" }
  /** Go back to the prompt and type the key there. */
  | { do: "type" }
  /** Go back to the prompt. Whoever has the key types something there. */
  | { do: "release" }
  /** The key of a list, with nothing to do in this one. */
  | { do: "nothing" }
  /** Not a key of the blocks. */
  | null;

const step = (to: ChoiceStep, extend: boolean): BlockKey => ({ do: "step", to, extend });

const UP_AND_DOWN: Readonly<Record<string, ChoiceStep>> = {
  ArrowUp: "previous",
  ArrowDown: "next",
};
const IN_LIST: Readonly<Record<string, ChoiceStep>> = {
  ...UP_AND_DOWN,
  Home: "oldest",
  End: "newest",
};

/** Keys that do nothing by themselves. */
const ALONE: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Fn",
  "FnLock",
  "NumLock",
]);

/** The key code of a key that an input method has. */
const TAKEN = 229;

/**
 * The chords of the blocks: on a Mac with Command, which no shell and no
 * program gets. On Windows and Linux the app's own chords are Control with
 * Shift, so nothing is left there to extend a choice with; the list itself has
 * Shift for that.
 */
function chord(event: BlockKeyEvent, mac: boolean): BlockKey {
  const { key, shiftKey: shift, ctrlKey: ctrl, altKey: alt, metaKey: meta } = event;
  if (mac ? !meta || ctrl : meta || !ctrl || !shift) return null;
  const to = UP_AND_DOWN[key];
  if (to && !alt) return step(to, mac && shift);
  // With Option the key types another character.
  if (key.toLowerCase() !== "c" && !(alt && event.code === "KeyC")) return null;
  if (!mac) return alt ? null : { do: "copy", what: "copyBlock" };
  if (shift) return { do: "copy", what: alt ? "copyOutput" : "copyCommand" };
  return alt ? null : { do: "copy", what: "copyBlock" };
}

/**
 * What a key does while the prompt or the terminal has the keyboard. While no
 * block is chosen only Command with an arrow means anything: up goes to the
 * blocks, and down goes back to the last row when that is out of view (`away`).
 */
export function promptKey(
  event: BlockKeyEvent,
  mac: boolean,
  chosen: boolean,
  away = false,
): BlockKey {
  const found = chord(event, mac);
  if (!chosen) {
    if (found?.do !== "step" || found.extend) return null;
    if (found.to === "previous") return found;
    return found.to === "next" && away ? { do: "end" } : null;
  }
  const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  if (event.key === "Escape" && bare) return { do: "letGo" };
  // What is typed goes where it would, and is not about the blocks.
  const types = event.key.length === 1 && !event.metaKey && !event.ctrlKey;
  if (types || (event.key === "Enter" && bare) || event.key === "Backspace") return { do: "drop" };
  return found;
}

/** What a key does while the list has the keyboard. */
export function listKey(event: BlockKeyEvent, mac: boolean): BlockKey {
  const { key, shiftKey: shift, ctrlKey: ctrl, altKey: alt, metaKey: meta } = event;
  if (ALONE.has(key)) return null;
  // An input method or an accent goes on in the field that has the keyboard.
  if (event.isComposing || event.keyCode === TAKEN || key === "Dead") return { do: "release" };
  const found = chord(event, mac);
  if (found) return found;
  if (meta) {
    // Paste goes to the prompt, and so does what is pressed after it.
    if (mac && key.toLowerCase() === "v") return { do: "release" };
    return mac && key === "Backspace" ? { do: "type" } : null;
  }
  if (!mac && ctrl && shift) return key.toLowerCase() === "v" ? { do: "release" } : null;
  if (key === "ContextMenu" || (key === "F10" && shift)) return { do: "menu" };
  if (key === "Enter") return ctrl ? { do: "menu" } : { do: "insert" };
  if (ctrl || alt) return (key === "Tab" || key === "Escape") && ctrl ? null : { do: "type" };
  const to = IN_LIST[key];
  if (to) return step(to, shift);
  switch (key) {
    case "ArrowLeft":
    case "ArrowRight":
      return { do: "nothing" };
    case "PageUp":
      return { do: "scroll", pages: -1 };
    case "PageDown":
      return { do: "scroll", pages: 1 };
    case "Tab":
      return shift ? null : { do: "tools" };
    case "Escape":
      return { do: "leave" };
    default:
      return { do: "type" };
  }
}

/** What a key does on a block's buttons. They are one stop for Tab, and the
 * arrows go from one to the other. Enter and Space press them. */
export function toolKey(event: BlockKeyEvent, mac: boolean): BlockKey | { do: "move"; by: 1 | -1 } | { do: "list" } {
  const { key, shiftKey: shift, ctrlKey: ctrl, altKey: alt, metaKey: meta } = event;
  if (!meta && !ctrl && !alt) {
    if (key === "ArrowLeft" || key === "ArrowRight") return { do: "move", by: key === "ArrowLeft" ? -1 : 1 };
    if (key === "Tab") return shift ? { do: "list" } : { do: "leave" };
    if (key === "Escape") return { do: "list" };
    if (key === "Enter" || key === " ") return null;
  }
  return listKey(event, mac);
}

/** What the keys move in: the overlay of one terminal. */
export interface BlockSurface {
  /** Puts the keyboard on the list. */
  focusList(): void;
  /** Puts the keyboard on a button of the chosen block, the one that far from
   * the one that has it. Returns whether there is one. */
  focusTool(by?: 1 | -1): boolean;
  /** Scrolls until the block is on screen. */
  reveal(block: BlockChromeEntry): void;
  /** Opens the menu of the chosen blocks. */
  openMenu(): void;
  scrollPages(pages: 1 | -1): void;
  scrollToPrompt(): void;
  /** Whether the last row that says something is in view. */
  endInView(): boolean;
}

export interface BlockKeyPlace {
  sessionId: string;
  surface: BlockSurface;
  /** What has the keyboard. */
  at: "list" | "tools" | "prompt";
  mac: boolean;
  /** Text is selected, in the terminal, in the prompt box or beside them. Copy
   * means that. */
  selection: boolean;
}

/**
 * Does what a key-down means to the blocks. An event that was used is marked as
 * handled, and nothing else sees it.
 */
export function pressBlockKey(event: KeyboardEvent, place: BlockKeyPlace): void {
  const { sessionId, surface, at, mac } = place;
  const what =
    at === "list"
      ? listKey(event, mac)
      : at === "tools"
        ? toolKey(event, mac)
        : promptKey(event, mac, hasChoice(sessionId), !surface.endInView());
  if (!what) return;
  const used = (): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  // Held until it is let go: what it does moves the keyboard, and there the
  // rest of the press would be typed.
  const once = (): void => {
    used();
    pressedWith = event.code;
  };
  // It went down somewhere else and is only still held.
  if (event.repeat && (what.do === "insert" || what.do === "menu" || what.do === "leave")) {
    used();
    return;
  }
  switch (what.do) {
    case "step": {
      const to = stepChoice(sessionId, what.to, what.extend);
      if (to === "end") {
        once();
        surface.scrollToPrompt();
        focusSessionInput(sessionId);
      } else if (to) {
        used();
        surface.reveal(to);
        surface.focusList();
      } else if (at !== "prompt" || hasChoice(sessionId)) {
        // There is nothing further up, and the keyboard goes where it would.
        used();
        surface.focusList();
      }
      return;
    }
    case "end":
      used();
      surface.scrollToPrompt();
      return;
    case "copy":
      if (place.selection || !hasChoice(sessionId)) return;
      used();
      if (!event.repeat) void copyChosen(sessionId, what.what);
      return;
    case "insert": {
      once();
      const focus = chosenBlocks(sessionId)?.focus;
      if (focus && insertFrom(sessionId, focus)) focusSessionInput(sessionId);
      return;
    }
    case "menu":
      once();
      surface.openMenu();
      return;
    case "tools":
      used();
      if (!surface.focusTool()) focusSessionInput(sessionId);
      return;
    case "move":
      used();
      surface.focusTool(what.by);
      return;
    case "list":
      once();
      if (hasChoice(sessionId)) surface.focusList();
      else focusSessionInput(sessionId);
      return;
    case "leave":
      once();
      // From the buttons Tab only goes on to the prompt.
      if (at === "list") endChoice(sessionId);
      focusSessionInput(sessionId);
      return;
    case "letGo":
      once();
      endChoice(sessionId);
      return;
    case "drop":
      endChoice(sessionId);
      return;
    case "scroll":
      used();
      surface.scrollPages(what.pages);
      return;
    case "type":
      typeInSession(sessionId, event);
      return;
    case "release":
      focusSessionInput(sessionId);
      return;
    case "nothing":
      used();
  }
}

/**
 * Gives the keyboard to the session and the key to what has it then. A
 * character gets into the terminal by itself: the press goes on there. The
 * prompt box reads the key-down, and a key without a character is nothing but
 * its key-down, so those are sent on.
 */
function typeInSession(sessionId: string, event: KeyboardEvent): void {
  const to = focusSessionInput(sessionId);
  if (to === "none") return;
  const { key, code, keyCode, location, ctrlKey, shiftKey, altKey, metaKey } = event;
  if (to === "terminal" && key.length === 1 && !metaKey && (altKey || !ctrlKey)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      code,
      keyCode,
      location,
      ctrlKey,
      shiftKey,
      altKey,
      metaKey,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** Puts the focus on the button of that name, when it is still there. */
export function focusButton(root: HTMLElement, name: string): void {
  for (const button of root.querySelectorAll<HTMLElement>("[data-button]")) {
    if (button.dataset.button !== name) continue;
    button.focus({ preventScroll: true });
    return;
  }
}

/** The key that pressed a button, until another one goes down. */
let pressedWith: string | null = null;

/**
 * Listens on the window, before the prompt box does. Enter and Space press a
 * focused button. Every other key goes on as before, so typing still reaches
 * the prompt whatever has the focus.
 *
 * A key that is held presses once. By the time it repeats the button may have
 * opened its menu or put a command at the prompt and the focus there, and the
 * repeated Enter would choose a menu item or run the command.
 */
export function pressFocusedButton(event: KeyboardEvent): void {
  if (event.repeat && event.code === pressedWith) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  pressedWith = null;
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as Partial<Element> | null;
  const button = target?.closest?.<HTMLElement>("button[data-button]");
  if (!button) return;
  // Handled: the prompt box leaves alone what is marked so.
  event.preventDefault();
  pressedWith = event.code;
  button.click();
}
