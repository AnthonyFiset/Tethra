/**
 * What an Option chord does, for everything in the app that turns keys into
 * bytes. Pure: the caller keeps track of which Option keys are down and
 * applies the answer. pure/__tests__/optionKeyVectors.json holds the same
 * rules as a table of key presses, for a part of the app that cannot call
 * this module.
 */

/** The preference `optionKey`. */
export type OptionKeyPref = "meta" | "compose" | "leftMeta" | "rightMeta";

export type OptionSide = "left" | "right";

/** Which Option keys are down. */
export interface OptionState {
  left: boolean;
  right: boolean;
}

/** Whether an Option key is Meta, by the preference and the side of the key. */
const IS_META: Record<OptionKeyPref, Record<OptionSide, boolean>> = {
  meta: { left: true, right: true },
  compose: { left: false, right: false },
  leftMeta: { left: true, right: false },
  rightMeta: { left: false, right: true },
};

/** Update the state from every keydown and keyup, modifier-only events included. */
export function trackOption(
  state: OptionState,
  ev: { type: string; code: string; altKey: boolean },
): void {
  if (ev.code === "AltLeft") state.left = ev.type === "keydown";
  if (ev.code === "AltRight") state.right = ev.type === "keydown";
  if (!ev.altKey) {
    // The event itself says that no Option is held. A keyup can be missed, for
    // example because another window had the keyboard.
    state.left = false;
    state.right = false;
  }
}

/**
 * The side a chord counts for. It is the right one only when that is known:
 * with both keys down, or neither seen going down, it is the left one, which
 * is the key every keyboard has.
 */
function sideOf(state: Readonly<OptionState>): OptionSide {
  return state.right && !state.left ? "right" : "left";
}

/** The fields of a key event that an Option chord is told by. */
export interface OptionEvent {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

export type OptionAction =
  /** Not an Option chord. */
  | { kind: "none" }
  /**
   * Option is not Meta: macOS types the layout's character or begins an
   * accent. With Ctrl held there is none, and the chord is the one without
   * Option.
   */
  | { kind: "compose" }
  /** Send ESC and the key without Option. */
  | { kind: "meta" }
  /** The layout puts an ASCII character on this chord: type it. */
  | { kind: "ascii"; char: string };

/**
 * A key that has a name instead of a character: "ArrowLeft", "F5". ("Dead",
 * the start of an accent, is not such a key: it is on its way to a character.)
 */
function isNamedKey(key: string): boolean {
  return key !== "Dead" && /^[A-Z][A-Za-z0-9]+$/.test(key);
}

/** For a Mac only; see `optionKeyAction`. */
export function optionAction(
  ev: OptionEvent,
  pref: OptionKeyPref,
  state: Readonly<OptionState>,
): OptionAction {
  if (!ev.altKey || ev.metaKey || ev.key === "Alt") return { kind: "none" };
  // A key with a name types no character: nothing is there to leave to macOS.
  if (isNamedKey(ev.key)) return { kind: "meta" };
  if (!IS_META[pref][sideOf(state)]) return { kind: "compose" };
  // On many layouts Option is the only way to @ [ ] { } | \ ~ or #. A chord
  // that gives one printable ASCII character is that character, not Meta, or
  // it could not be typed at all. A US layout has one such chord, the
  // backquote on Option+Shift+backquote. With Ctrl held the event names the
  // key and not what it types.
  if (!ev.ctrlKey && ev.key.length === 1 && ev.key > " " && ev.key <= "~") {
    return { kind: "ascii", char: ev.key };
  }
  return { kind: "meta" };
}

const ESC = "\u001b";

/** Option with one of these moves or deletes by word, in every setting. */
const WORD_KEYS = new Map([
  ["ArrowLeft", "b"],
  ["ArrowRight", "f"],
  ["Backspace", "\u007f"],
]);

/** The keys of a US keyboard that are no letters: place, key code, character, with Shift. */
const US_KEYS: ReadonlyArray<readonly [string, number, string, string]> = [
  ["Digit0", 48, "0", ")"],
  ["Digit1", 49, "1", "!"],
  ["Digit2", 50, "2", "@"],
  ["Digit3", 51, "3", "#"],
  ["Digit4", 52, "4", "$"],
  ["Digit5", 53, "5", "%"],
  ["Digit6", 54, "6", "^"],
  ["Digit7", 55, "7", "&"],
  ["Digit8", 56, "8", "*"],
  ["Digit9", 57, "9", "("],
  ["Semicolon", 186, ";", ":"],
  ["Equal", 187, "=", "+"],
  ["Comma", 188, ",", "<"],
  ["Minus", 189, "-", "_"],
  ["Period", 190, ".", ">"],
  ["Slash", 191, "/", "?"],
  ["Backquote", 192, "`", "~"],
  ["BracketLeft", 219, "[", "{"],
  ["Backslash", 220, "\\", "|"],
  ["BracketRight", 221, "]", "}"],
  ["Quote", 222, "'", '"'],
  ["Space", 32, " ", " "],
];

const letterKey = (upper: string): readonly [string, string] => [upper.toLowerCase(), upper];

/**
 * The key without Option, as a US keyboard has it, and the same with Shift.
 * The key code is the first to ask, because it follows the layout for letters:
 * B is B on a Dvorak keyboard too. An event that the app made up may have only
 * one of the two.
 */
function baseKey(code: string, keyCode: number): readonly [string, string] | undefined {
  if (keyCode >= 65 && keyCode <= 90) return letterKey(String.fromCharCode(keyCode));
  const byKeyCode = US_KEYS.find((key) => key[1] === keyCode);
  if (byKeyCode) return [byKeyCode[2], byKeyCode[3]];
  if (/^Key[A-Z]$/.test(code)) return letterKey(code.slice(3));
  const byPlace = US_KEYS.find((key) => key[0] === code);
  return byPlace && [byPlace[2], byPlace[3]];
}

/** What an Option chord comes to for a caller that writes the bytes itself. */
export type OptionKeyAction =
  /** These characters are typed; the key has been dealt with. */
  | { send: string }
  /** The key is left to macOS, and what it types is the input. */
  | { compose: true };

/**
 * The answer to an Option chord as characters to send. Null when this is no
 * Option chord, or one that has no meaning of its own (Option+F5): the caller
 * does with it what it does with such a key otherwise. Without a state, the
 * chord counts for the left key.
 *
 * For a Mac only. Elsewhere Alt+B arrives as the key "b", and the rule that
 * types a layout's ASCII characters would take every such chord for text.
 */
export function optionKeyAction(
  ev: OptionEvent & { keyCode: number; shiftKey: boolean },
  pref: OptionKeyPref,
  state: Readonly<OptionState> = { left: false, right: false },
): OptionKeyAction | null {
  const action = optionAction(ev, pref, state);
  if (action.kind === "none") return null;
  if (action.kind === "ascii") return { send: action.char };
  if (action.kind === "compose" && !ev.ctrlKey) return { compose: true };

  const word = WORD_KEYS.get(ev.key);
  if (word !== undefined) {
    const alone = !ev.ctrlKey && (!ev.shiftKey || ev.key === "Backspace");
    return alone ? { send: ESC + word } : null;
  }
  if (isNamedKey(ev.key)) return null;

  const base = baseKey(ev.code, ev.keyCode);
  if (!base) return null;
  if (!ev.ctrlKey) return { send: ESC + base[ev.shiftKey ? 1 : 0] };
  // Ctrl makes a control character of a letter and of Space, behind ESC too.
  const before = action.kind === "meta" ? ESC : "";
  if (base[0] === " ") return { send: `${before}\u0000` };
  if (/^[a-z]$/.test(base[0])) {
    return { send: before + String.fromCharCode(base[0].charCodeAt(0) - 96) };
  }
  return null;
}
