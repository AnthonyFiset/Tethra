// What a key does when it is pressed at the prompt.
//
// The prompt box has no line of its own: the shell has it. A key therefore does
// what it does in a terminal, and this module is the table of the bytes that
// takes. They are the bytes xterm.js sends for the same key, except for these:
//
// - Shift+Enter and Option+Enter put a line break into the line, quoted. What
//   the terminal sends for them does nothing in bash, and in vi mode it runs
//   the line. Control+Enter sends a line feed, which runs the line too.
// - Option with Left, Right or Delete, and Control with Left or Right, go by
//   words in the form that shells have bound from the start. That is Escape and
//   a letter, and those are two keys in a shell with the keys of vi: it gets a
//   form that our hooks have bound.
// - Function keys and modified arrows are sent only to a shell that knows them.
//   A line editor without a binding drops the part of the sequence it can read
//   and types the rest: Control+Up leaves ";5A" in the line.
// - Home and End, Command with Left or Right, and Command with Backspace or
//   Delete go to an end of the line or delete up to there. The box does that
//   itself, with keys that every shell has.
// - Shift with an arrow, Home or End selects text in the box.
// - Page Up and Page Down scroll the terminal, and Command with plus, minus or
//   zero changes the size of its text.
// - Command with Z is the shell's undo, and with Shift its redo, if it has one.
// - Command with R, on Windows and Linux Control with Shift and R, opens the
//   list of the commands that were run in this session.
// - Control with Tab, Escape, Page Up or Page Down is left to the app. On
//   Windows and Linux its own shortcuts are on Control too: with a digit, and
//   with Shift and a letter or Enter.
//
// Pure: the caller reads the state of the terminal, hands it in, and carries
// out the answer.

import { optionAction, type OptionKeyPref, type OptionState } from "../pure/optionKey";

/** The fields of a KeyboardEvent the table reads. */
export interface KeyEventLike {
  key: string;
  code: string;
  keyCode: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

export interface KeyContext {
  /** The app runs on a Mac: Command is the app's key, and Option composes characters. */
  mac: boolean;
  /** The shell asked for application cursor keys. */
  appCursor: boolean;
  /** The shell's line editor knows the function keys and the modified arrows. */
  modifiedKeys: boolean;
  /** It has the keys of vi: Escape is a key by itself, and what comes behind it is another. */
  viKeys: boolean;
  /** It can do again what was undone. */
  redoes: boolean;
  /** What the Option key is for. */
  optionKey: OptionKeyPref;
  /** Which Option keys are down. */
  option: OptionState;
}

export type KeyAction =
  /** Not the box's key. The text field, the app and the menu may have a use for it. */
  | { kind: "none" }
  /** The box's key, but nothing comes of it: what would is worse than nothing. */
  | { kind: "swallow" }
  /** Characters typed into the line. */
  | { kind: "text"; text: string }
  /** Any other key that goes to the shell. */
  | { kind: "send"; bytes: string }
  /**
   * The cursor goes to one end of the line, or the line is deleted up to there.
   * Shells have no key for that in every editing mode, so the box makes it out
   * of arrows and Backspace. `bytes` is the key to send where it cannot.
   */
  | { kind: "goTo"; end: "start" | "end"; bytes: string | null }
  | { kind: "deleteTo"; end: "start" | "end"; bytes: string | null }
  /** Enter: the shell takes the line. */
  | { kind: "submit"; bytes: "\r" | "\n" }
  | { kind: "scroll"; pages: 1 | -1 }
  | { kind: "zoom"; step: 1 | -1 | "reset" }
  /** The list of the commands that were run in this session opens, or closes. */
  | { kind: "history" };

const NONE: KeyAction = { kind: "none" };
const SWALLOW: KeyAction = { kind: "swallow" };
const send = (bytes: string): KeyAction => ({ kind: "send", bytes });
const text = (typed: string): KeyAction => ({ kind: "text", text: typed });
const submit = (bytes: "\r" | "\n"): KeyAction => ({ kind: "submit", bytes });

const ESC = "\x1b";
/**
 * Control+V takes the next byte as it is, so the line feed goes into the line
 * instead of ending it. zsh and bash both do this, in every editing mode.
 */
const LINE_BREAK = "\x16\n";

/** The keys that go by words. `erase` is Backspace, `delete` the other one. */
const WORDS = { left: `${ESC}b`, right: `${ESC}f`, erase: `${ESC}\x7f`, delete: `${ESC}d` };
/** The same where Escape is a key by itself. No terminal has the third: it is the hooks' and ours. */
const VI_WORDS: typeof WORDS = {
  left: `${ESC}[1;3D`,
  right: `${ESC}[1;3C`,
  erase: `${ESC}[7703~`,
  delete: `${ESC}[3;3~`,
};
const wordKeys = (ctx: KeyContext) => (ctx.viKeys ? VI_WORDS : WORDS);
const UNDO = "\x1f";
/** Not one that a terminal has either: a shell that can do it has no key for it. */
export const REDO = `${ESC}[7702~`;

const ARROWS: Readonly<Record<string, string>> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
};

/** F1 to F4 end in a letter, the others are numbered, with gaps. */
const F1_TO_F4 = "PQRS";
const F5_TO_F12 = [15, 17, 18, 19, 20, 21, 23, 24];

/**
 * What Control makes of the keys that are no letters, by the character the
 * key types. The digits are the VT220's way to reach the same bytes.
 */
const CONTROL: ReadonlyMap<string, string> = new Map([
  [" ", "\0"],
  ["@", "\0"],
  ["[", "\x1b"],
  ["\\", "\x1c"],
  ["]", "\x1d"],
  ["^", "\x1e"],
  ["_", "\x1f"],
  ["/", "\x1f"],
]);
const CONTROL_DIGITS = ["\0", "\x1b", "\x1c", "\x1d", "\x1e", "\x1f", "\x7f"];

/** The characters of the keys beside the letters, plain and with Shift, by key code. */
const BESIDE_LETTERS: Readonly<Record<number, string>> = {
  32: "  ",
  48: "0)",
  49: "1!",
  50: "2@",
  51: "3#",
  52: "4$",
  53: "5%",
  54: "6^",
  55: "7&",
  56: "8*",
  57: "9(",
  186: ";:",
  187: "=+",
  188: ",<",
  189: "-_",
  190: ".>",
  191: "/?",
  192: "`~",
  219: "[{",
  220: "\\|",
  221: "]}",
  222: "'\"",
};

/** The same keys by their place on the keyboard, for an event whose key code names none. */
const KEY_CODES: ReadonlyMap<string, number> = new Map([
  ["Space", 32],
  ["Semicolon", 186],
  ["Equal", 187],
  ["Comma", 188],
  ["Minus", 189],
  ["Period", 190],
  ["Slash", 191],
  ["Backquote", 192],
  ["BracketLeft", 219],
  ["Backslash", 220],
  ["BracketRight", 221],
  ["Quote", 222],
]);

/**
 * The key code of a key that an input method has had. Such a key has done its
 * work: it chose or accepted what the input method had on offer, or dropped
 * it, or changed what is being composed. WebKit reports the end of a
 * composition first, so the event need not say that it is part of one. Text
 * that comes of the key reaches the text field by itself. Were the key sent as
 * well, the shell would get that text twice, run the line on an Enter that
 * accepted a candidate, and lose a character to a Backspace that was meant for
 * the composition.
 *
 * Control and Meta chords are the exception. They are no text, and some input
 * methods put this code on every key they were shown.
 */
const TAKEN = 229;

/** What `event` does at the prompt. */
export function resolveKey(event: KeyEventLike, ctx: KeyContext): KeyAction {
  // A key pressed during a composition belongs to it. One that waits for its
  // letter has only begun one by now: where Option is Meta, it is a chord like
  // any other.
  if (event.isComposing && event.key !== "Dead") return NONE;

  if (event.metaKey) return commandKey(event, ctx);
  const named = namedKey(event, ctx);
  if (named) return event.keyCode === TAKEN ? NONE : named;

  if (ctx.mac && event.altKey) {
    const option = optionAction(event, ctx.optionKey, ctx.option);
    if (option.kind === "ascii") return text(option.char);
    if (option.kind === "meta") return metaKey(event);
    return event.ctrlKey ? controlKey(event, ctx) : typedKey(event);
  }
  if (event.altKey) {
    // Windows and Linux. Control with Alt is AltGr, which types characters.
    if (event.ctrlKey) return typedKey(event);
    return isCharacter(event.key) ? send(ESC + event.key) : NONE;
  }
  return event.ctrlKey ? controlKey(event, ctx) : typedKey(event);
}

/**
 * Copy, cut, paste and select all, which are about the text in the box. On Windows
 * and Linux they take Shift as well: without it the keys are the shell's.
 */
export function clipboardKey(
  event: KeyEventLike,
  mac: boolean,
): "copy" | "cut" | "paste" | "selectAll" | null {
  const held = mac
    ? event.metaKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
  if (!held || event.altKey || event.isComposing) return null;
  switch (event.key.toLowerCase()) {
    case "c":
      return "copy";
    case "x":
      return "cut";
    case "v":
      return "paste";
    case "a":
      return "selectAll";
    default:
      return null;
  }
}

/** Backspace and Delete, by themselves and with the keys that make a word of it. */
const DELETES: ReadonlySet<string> = new Set([
  "\x7f",
  "\b",
  `${ESC}[3~`,
  WORDS.erase,
  WORDS.delete,
  VI_WORDS.erase,
  VI_WORDS.delete,
]);

/**
 * Whether the key deletes the text selected in the box, when there is some,
 * and nothing else. The word at the shell's cursor, or everything up to an end
 * of the line, is not what the user sees marked then.
 */
export function deletesSelection(action: KeyAction): boolean {
  return action.kind === "deleteTo" || (action.kind === "send" && DELETES.has(action.bytes));
}

/**
 * The few Command chords that edit the line, change the text's size, as in the
 * terminal, or open the list of commands.
 */
function commandKey(event: KeyEventLike, ctx: KeyContext): KeyAction {
  if (!ctx.mac || event.ctrlKey || event.altKey) return NONE;
  switch (event.key) {
    case "=":
    case "+":
      return { kind: "zoom", step: 1 };
    case "-":
      return { kind: "zoom", step: -1 };
    case "0":
      return { kind: "zoom", step: "reset" };
  }
  if (event.shiftKey) return ctx.redoes && /^z$/i.test(event.key) ? send(REDO) : NONE;
  switch (event.key) {
    case "Backspace":
      return { kind: "deleteTo", end: "start", bytes: "\x15" };
    case "Delete":
      return { kind: "deleteTo", end: "end", bytes: null };
    case "ArrowLeft":
      return { kind: "goTo", end: "start", bytes: null };
    case "ArrowRight":
      return { kind: "goTo", end: "end", bytes: null };
    case "r":
    case "R":
      return { kind: "history" };
    case "z":
    case "Z":
      return send(UNDO);
    default:
      return NONE;
  }
}

/** Keys that have a name instead of a character. Null for the others. */
function namedKey(event: KeyEventLike, ctx: KeyContext): KeyAction | null {
  const { shiftKey: shift, ctrlKey: ctrl, altKey: alt } = event;
  switch (event.key) {
    case "Enter":
      if (ctrl) return shift && !ctx.mac ? NONE : submit("\n");
      return shift || alt ? send(LINE_BREAK) : submit("\r");
    case "Tab":
      // With Control it changes the app's tabs. On Windows and Linux, with
      // Alt, it changes windows.
      if (ctrl || (alt && !ctx.mac)) return NONE;
      return send(shift ? `${ESC}[Z` : "\t");
    case "Escape":
      if (ctrl || (alt && !ctx.mac)) return NONE;
      return send(alt ? ESC + ESC : ESC);
    case "Backspace":
      if (alt && ctx.viKeys) return send(VI_WORDS.erase);
      return send((alt ? ESC : "") + (ctrl ? "\b" : "\x7f"));
    case "Delete":
      if (alt && !ctrl) return send(wordKeys(ctx).delete);
      if (!ctrl) return send(`${ESC}[3~`);
      return modified(event, ctx, (held) => `${ESC}[3;${held}~`);
    case "ArrowUp":
    case "ArrowDown":
    case "ArrowLeft":
    case "ArrowRight":
      return arrowKey(event, ctx);
    case "Home":
    case "End": {
      const final = event.key === "Home" ? "H" : "F";
      if (!ctrl && !alt) {
        if (shift) return NONE;
        const bytes = cursorKey(final, ctx);
        return { kind: "goTo", end: event.key === "Home" ? "start" : "end", bytes };
      }
      return shift && !ctrl ? NONE : modified(event, ctx, (held) => `${ESC}[1;${held}${final}`);
    }
    case "PageUp":
    case "PageDown":
      if (ctrl || alt) return NONE;
      return { kind: "scroll", pages: event.key === "PageUp" ? -1 : 1 };
    case "Insert":
    case "Help":
      // A Mac reports an external keyboard's Insert key as Help. With Shift or
      // Control it is the old way to paste and copy.
      if (shift || ctrl) return NONE;
      return ctx.modifiedKeys ? send(`${ESC}[2~`) : SWALLOW;
  }
  const fn = /^F([1-9]|1[0-2])$/.exec(event.key);
  return fn ? functionKey(Number(fn[1]), event, ctx) : null;
}

function arrowKey(event: KeyEventLike, ctx: KeyContext): KeyAction {
  const { shiftKey: shift, ctrlKey: ctrl, altKey: alt } = event;
  const final = ARROWS[event.key];
  const { left, right } = wordKeys(ctx);
  const word = event.key === "ArrowLeft" ? left : event.key === "ArrowRight" ? right : null;
  if (!ctrl && !alt && !shift) return send(cursorKey(final, ctx));
  // Shift selects text in the box.
  if (shift && !ctrl) return NONE;
  if (alt && !ctrl && word) return send(word);
  if (ctrl && !alt && !shift && word && !ctx.modifiedKeys) return send(word);
  return modified(event, ctx, (held) => `${ESC}[1;${held}${final}`);
}

/** An unmodified arrow, Home or End, in the form the shell asked for. */
function cursorKey(final: string, ctx: KeyContext): string {
  return `${ESC}${ctx.appCursor ? "O" : "["}${final}`;
}

function functionKey(n: number, event: KeyEventLike, ctx: KeyContext): KeyAction {
  // Alt+F4 closes the window on Windows and Linux.
  if (event.altKey && !ctx.mac) return NONE;
  const held = event.shiftKey || event.ctrlKey || event.altKey;
  if (n <= 4) {
    const final = F1_TO_F4[n - 1];
    if (held) return modified(event, ctx, (m) => `${ESC}[1;${m}${final}`);
    // One that is not bound does nothing, but for the Escape in front of it.
    return ctx.viKeys && !ctx.modifiedKeys ? SWALLOW : send(`${ESC}O${final}`);
  }
  const number = F5_TO_F12[n - 5];
  return modified(event, ctx, (m) => `${ESC}[${number}${held ? `;${m}` : ""}~`);
}

/** A sequence for a shell that knows it. `held` is xterm's number for the modifiers. */
function modified(
  event: KeyEventLike,
  ctx: KeyContext,
  sequence: (held: number) => string,
): KeyAction {
  if (!ctx.modifiedKeys) return SWALLOW;
  return send(
    sequence(1 + (event.shiftKey ? 1 : 0) + (event.altKey ? 2 : 0) + (event.ctrlKey ? 4 : 0)),
  );
}

/** One character, as opposed to the name of a key. */
function isCharacter(key: string): boolean {
  return key.length === 1 || (key.length === 2 && (key.codePointAt(0) ?? 0) > 0xffff);
}

function typedKey(event: KeyEventLike): KeyAction {
  return isCharacter(event.key) && event.keyCode !== TAKEN ? text(event.key) : NONE;
}

function controlKey(event: KeyEventLike, ctx: KeyContext): KeyAction {
  if (!ctx.mac && event.shiftKey && event.key.toLowerCase() === "r") return { kind: "history" };
  if (!ctx.mac && (event.shiftKey ? /^[a-z]$/i : /^[0-9]$/).test(event.key)) return NONE;
  const byte = controlByte(event);
  if (byte === undefined) return NONE;
  return byte === "\r" || byte === "\n" ? submit(byte) : send(byte);
}

function controlByte(event: KeyEventLike): string | undefined {
  const key = event.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return String.fromCharCode(key.charCodeAt(0) - 96);
  const other = CONTROL.get(event.key);
  if (other !== undefined) return other;
  // A layout with other letters, or with the digits on Shift: the key code
  // still says which key it is.
  const { keyCode } = event;
  if (keyCode >= 65 && keyCode <= 90) return String.fromCharCode(keyCode - 64);
  if (keyCode >= 50 && keyCode <= 56 && !event.shiftKey) return CONTROL_DIGITS[keyCode - 50];
  return undefined;
}

/**
 * Escape and the character the key has without Option. The event names the
 * composed character, so the plain one comes from the key code.
 */
function metaKey(event: KeyEventLike): KeyAction {
  const keyCode = plainKeyCode(event);
  if (keyCode >= 65 && keyCode <= 90) {
    if (event.ctrlKey) return send(ESC + String.fromCharCode(keyCode - 64));
    return send(ESC + String.fromCharCode(event.shiftKey ? keyCode : keyCode + 32));
  }
  if (keyCode === 32 && event.ctrlKey) return send(`${ESC}\0`);
  const pair = BESIDE_LETTERS[keyCode];
  return pair ? send(ESC + pair[event.shiftKey ? 1 : 0]) : NONE;
}

/**
 * The event's key code, or the one that belongs to its place on the keyboard:
 * once an input method has had a key, the code only says so.
 */
function plainKeyCode(event: KeyEventLike): number {
  const { keyCode, code } = event;
  if ((keyCode >= 65 && keyCode <= 90) || keyCode in BESIDE_LETTERS) return keyCode;
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  return KEY_CODES.get(code) ?? 0;
}
