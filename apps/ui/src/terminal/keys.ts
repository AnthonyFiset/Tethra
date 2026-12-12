/**
 * The keyboard: what Tethra does with a key before xterm sees it, and the
 * chords that work wherever the keyboard is in the window.
 */

import { getPref } from "../lib/prefs";
import type { FeatureContext } from "./features";
import { stopPasteInFlight } from "./paste";
import { keyAction, zoomStep } from "./pure/keyTable";
import {
  optionAction,
  optionKeyAction,
  trackOption,
  type OptionKeyAction,
  type OptionState,
} from "./pure/optionKey";
import { zoomTerminal } from "./zoom";

function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

/** The key code of a key that an input method has taken. */
const INPUT_METHOD = 229;

/**
 * The Option keys that are down. One state for the window: the key may have
 * gone down while something else than the terminal had the keyboard.
 */
const heldOptions: OptionState = { left: false, right: false };

/**
 * Whether an input method has this key. The start of an accent comes as such a
 * key, too; but with Option held, whether there is to be one is for the user's
 * setting to say.
 */
function inputMethodHas(event: KeyboardEvent): boolean {
  if (event.key === "Dead" && event.altKey && isMac()) return false;
  return event.isComposing || event.keyCode === INPUT_METHOD;
}

/**
 * What an Option chord comes to under the user's setting, for a part of the
 * app that turns keys into bytes itself. Null when it is no Option chord, or
 * one the setting says nothing about, and always away from a Mac.
 */
export function optionKeyFor(event: KeyboardEvent): OptionKeyAction | null {
  if (!isMac() || inputMethodHas(event)) return null;
  return optionKeyAction(event, getPref("optionKey"), heldOptions);
}

/** Handle the keys of one terminal. */
export function installKeys(ctx: FeatureContext): void {
  const { sessionId, terminal, lane } = ctx;

  // Called for every keydown, keypress and keyup. False keeps the event from
  // xterm; the page's own handlers still get it unless it is prevented.
  terminal.attachCustomKeyEventHandler((event) => {
    const mac = isMac();
    trackOption(heldOptions, event);

    if (inputMethodHas(event)) {
      // The input method has this key. What it types reaches xterm as text,
      // unless xterm takes the Option key for Meta and looks no further.
      if (mac && event.altKey) terminal.options.macOptionIsMeta = false;
      return true;
    }

    // While a large paste is going out, Esc stops it. The key is then not
    // the program's to see: it would arrive in the middle of the pasted text.
    if (
      event.key === "Escape" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      stopPasteInFlight(sessionId)
    ) {
      event.preventDefault();
      return false;
    }

    if (mac && event.type === "keydown") {
      const option = optionAction(event, ctx.pref("optionKey"), heldOptions);
      if (option.kind === "ascii") {
        event.preventDefault();
        terminal.input(option.char);
        return false;
      }
      if (option.kind === "meta" && event.key === "Dead") {
        event.preventDefault();
        // WebKit has begun the accent before it tells of the key, so that
        // preventing the key is too late. An accent ends, for macOS too, when
        // the field it stands in is emptied; left there, it would go into the
        // next letter.
        if (terminal.textarea) terminal.textarea.value = "";
        const chord = optionKeyAction(event, ctx.pref("optionKey"), heldOptions);
        if (chord && "send" in chord) terminal.input(chord.send);
        return false;
      }
      // xterm looks at this for every key it is given.
      if (option.kind !== "none") terminal.options.macOptionIsMeta = option.kind === "meta";
    }

    const action = keyAction(event, mac);
    if (action.kind === "terminal") return true;
    if (action.kind !== "app" && event.type === "keydown") {
      event.preventDefault();
      if (action.kind === "selectAll") {
        terminal.selectAll();
      } else {
        ctx.afterInput();
        lane.user(action.data);
      }
    }
    return false;
  });
}

/**
 * The zoom keys, wherever the keyboard is: in the terminal, in the prompt box
 * or in a dialog. Seen before anything in the page, and then nobody else's.
 */
export function handleGlobalTerminalShortcut(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return;
  const step = zoomStep(event, isMac());
  if (step === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  zoomTerminal(step);
}

/** Listen to the whole window. Returns how to stop. */
function watchWindow(): () => void {
  const onKey = (event: KeyboardEvent): void => trackOption(heldOptions, event);
  const onBlur = (): void => {
    heldOptions.left = false;
    heldOptions.right = false;
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("blur", onBlur);
  window.addEventListener("keydown", handleGlobalTerminalShortcut, true);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("keydown", handleGlobalTerminalShortcut, true);
  };
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const unwatch = watchWindow();
  // Vite loads a changed module next to the old one; one of them may listen.
  import.meta.hot?.dispose(unwatch);
}
