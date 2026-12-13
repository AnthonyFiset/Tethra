// terminal/input/keymap.ts: what each key pressed at the prompt sends or does.
// The events are written down the way WebKit reports them: an external
// keyboard's Insert is "Help", the numpad's Enter is "Enter", a key that waits
// for its letter is "Dead", and Control keeps the key's plain character.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clipboardKey,
  deletesSelection,
  resolveKey,
  type KeyAction,
  type KeyContext,
  type KeyEventLike,
} from "../keymap";

/** The key's name, its place on the keyboard and its key code, on a US layout. */
const KEYS: Record<string, [key: string, code: string, keyCode: number]> = {
  Enter: ["Enter", "Enter", 13],
  NumpadEnter: ["Enter", "NumpadEnter", 13],
  Tab: ["Tab", "Tab", 9],
  Escape: ["Escape", "Escape", 27],
  Backspace: ["Backspace", "Backspace", 8],
  Delete: ["Delete", "Delete", 46],
  Insert: ["Help", "Help", 45],
  PcInsert: ["Insert", "Insert", 45],
  Up: ["ArrowUp", "ArrowUp", 38],
  Down: ["ArrowDown", "ArrowDown", 40],
  Left: ["ArrowLeft", "ArrowLeft", 37],
  Right: ["ArrowRight", "ArrowRight", 39],
  Home: ["Home", "Home", 36],
  End: ["End", "End", 35],
  PageUp: ["PageUp", "PageUp", 33],
  PageDown: ["PageDown", "PageDown", 34],
  Space: [" ", "Space", 32],
  Shift: ["Shift", "ShiftLeft", 16],
  Control: ["Control", "ControlLeft", 17],
  Option: ["Alt", "AltLeft", 18],
  Command: ["Meta", "MetaLeft", 91],
  CapsLock: ["CapsLock", "CapsLock", 20],
  Clear: ["Clear", "NumLock", 12],
  "`": ["`", "Backquote", 192],
  "~": ["~", "Backquote", 192],
  "-": ["-", "Minus", 189],
  _: ["_", "Minus", 189],
  "=": ["=", "Equal", 187],
  "+": ["+", "Equal", 187],
  "[": ["[", "BracketLeft", 219],
  "{": ["{", "BracketLeft", 219],
  "]": ["]", "BracketRight", 221],
  "\\": ["\\", "Backslash", 220],
  "|": ["|", "Backslash", 220],
  ";": [";", "Semicolon", 186],
  "'": ["'", "Quote", 222],
  ",": [",", "Comma", 188],
  ".": [".", "Period", 190],
  "/": ["/", "Slash", 191],
  "?": ["?", "Slash", 191],
  "@": ["@", "Digit2", 50],
  "^": ["^", "Digit6", 54],
};
for (let n = 1; n <= 12; n++) KEYS[`F${n}`] = [`F${n}`, `F${n}`, 111 + n];
for (let n = 0; n <= 9; n++) KEYS[n] = [String(n), `Digit${n}`, 48 + n];
for (const letter of "abcdefghijklmnopqrstuvwxyz") {
  const upper = letter.toUpperCase();
  KEYS[letter] = [letter, `Key${upper}`, upper.charCodeAt(0)];
  KEYS[upper] = [upper, `Key${upper}`, upper.charCodeAt(0)];
}

/**
 * A chord such as "ctrl+shift+Left". `key` replaces the name the event
 * reports, for a layout or an Option layer that puts another character there.
 */
function press(chord: string, key?: string, keyCode?: number): KeyEventLike {
  const parts = /^((?:(?:shift|ctrl|opt|cmd)\+)*)(.+)$/s.exec(chord);
  assert.ok(parts, chord);
  const held = parts[1];
  const named = KEYS[parts[2]];
  assert.ok(named, `unknown key in "${chord}"`);
  return {
    key: key ?? named[0],
    code: named[1],
    keyCode: keyCode ?? named[2],
    shiftKey: held.includes("shift+"),
    ctrlKey: held.includes("ctrl+"),
    altKey: held.includes("opt+"),
    metaKey: held.includes("cmd+"),
    isComposing: false,
  };
}

const MAC: KeyContext = {
  mac: true,
  appCursor: false,
  modifiedKeys: false,
  viKeys: false,
  redoes: false,
  optionKey: "meta",
  option: { left: true, right: false },
};
const APP_CURSOR: KeyContext = { ...MAC, appCursor: true };
/** A shell whose line editor knows the function keys and the modified arrows. */
const KNOWS_KEYS: KeyContext = { ...MAC, modifiedKeys: true };
/** One with the keys of vi, where Escape and a letter are two keys. */
const VI: KeyContext = { ...MAC, viKeys: true };
const PC: KeyContext = { ...MAC, mac: false, option: { left: false, right: false } };

const none: KeyAction = { kind: "none" };
const nothing: KeyAction = { kind: "swallow" };
const text = (typed: string): KeyAction => ({ kind: "text", text: typed });
const send = (bytes: string): KeyAction => ({ kind: "send", bytes });
const goTo = (end: "start" | "end", bytes: string | null): KeyAction => ({ kind: "goTo", end, bytes });
const deleteTo = (end: "start" | "end", bytes: string | null): KeyAction => ({ kind: "deleteTo", end, bytes });
const submit = (bytes: "\r" | "\n"): KeyAction => ({ kind: "submit", bytes });

type Row = [chord: string, expected: KeyAction, key?: string, keyCode?: number];

/** Every row by itself, so that one wrong key does not hide the others. */
function check(rows: Row[], ctx: KeyContext): void {
  const wrong = rows
    .map(([chord, expected, key, keyCode]) => ({
      chord,
      expected,
      got: resolveKey(press(chord, key, keyCode), ctx),
    }))
    .filter(({ expected, got }) => JSON.stringify(expected) !== JSON.stringify(got));
  assert.deepEqual(wrong, []);
}

test("a key without a modifier sends what a terminal sends", () => {
  check(
    [
      ["a", text("a")],
      ["Z", text("Z")],
      ["7", text("7")],
      ["/", text("/")],
      ["Space", text(" ")],
      ["e", text("é"), "é"],
      ["a", text("с"), "с", 67],
      ["a", text("😀"), "😀", 0],
      ["Enter", submit("\r")],
      ["NumpadEnter", submit("\r")],
      ["Tab", send("\t")],
      ["Escape", send("\x1b")],
      ["Backspace", send("\x7f")],
      ["Delete", send("\x1b[3~")],
      ["Up", send("\x1b[A")],
      ["Down", send("\x1b[B")],
      ["Right", send("\x1b[C")],
      ["Left", send("\x1b[D")],
      ["Home", goTo("start", "\x1b[H")],
      ["End", goTo("end", "\x1b[F")],
      ["F1", send("\x1bOP")],
      ["F2", send("\x1bOQ")],
      ["F3", send("\x1bOR")],
      ["F4", send("\x1bOS")],
    ],
    MAC,
  );
});

test("a shell that asks for application cursor keys gets them", () => {
  check(
    [
      ["Up", send("\x1bOA")],
      ["Down", send("\x1bOB")],
      ["Right", send("\x1bOC")],
      ["Left", send("\x1bOD")],
      ["Home", goTo("start", "\x1bOH")],
      ["End", goTo("end", "\x1bOF")],
      // The mode is about the plain keys. These do not change with it.
      ["opt+Left", send("\x1bb")],
      ["ctrl+Right", send("\x1bf")],
      ["Delete", send("\x1b[3~")],
      ["Tab", send("\t")],
    ],
    APP_CURSOR,
  );
  check([["ctrl+Left", send("\x1b[1;5D")]], { ...APP_CURSOR, modifiedKeys: true });
});

test("Page Up and Page Down scroll the terminal and send nothing", () => {
  for (const ctx of [MAC, APP_CURSOR, KNOWS_KEYS, PC]) {
    check(
      [
        ["PageUp", { kind: "scroll", pages: -1 }],
        ["PageDown", { kind: "scroll", pages: 1 }],
        ["shift+PageUp", { kind: "scroll", pages: -1 }],
        ["shift+PageDown", { kind: "scroll", pages: 1 }],
        ["ctrl+PageUp", none],
        ["ctrl+PageDown", none],
        ["opt+PageUp", none],
        ["cmd+PageDown", none],
      ],
      ctx,
    );
  }
});

test("Shift", () => {
  check(
    [
      ["shift+A", text("A")],
      ["shift+?", text("?")],
      ["shift+Space", text(" ")],
      // A quoted line break: every line editor puts it into the line.
      ["shift+Enter", send("\x16\n")],
      ["shift+NumpadEnter", send("\x16\n")],
      ["shift+Tab", send("\x1b[Z")],
      ["shift+Backspace", send("\x7f")],
      ["shift+Delete", send("\x1b[3~")],
      ["shift+Escape", send("\x1b")],
      // These select text in the box.
      ["shift+Left", none],
      ["shift+Right", none],
      ["shift+Up", none],
      ["shift+Down", none],
      ["shift+Home", none],
      ["shift+End", none],
      ["shift+opt+Left", none],
      ["shift+opt+Right", none],
      ["shift+opt+Up", none],
      ["shift+opt+Down", none],
      ["shift+opt+Home", none],
      ["shift+opt+End", none],
      ["shift+cmd+Left", none],
      ["shift+cmd+Right", none],
    ],
    MAC,
  );
});

test("every Control letter is its control byte, with Shift or without", () => {
  for (const ctx of [MAC, APP_CURSOR, KNOWS_KEYS]) {
    for (let code = 1; code <= 26; code++) {
      const letter = String.fromCharCode(code + 96);
      const upper = letter.toUpperCase();
      const byte = String.fromCharCode(code);
      // Control+M and Control+J are Enter by another name.
      const expected = byte === "\r" || byte === "\n" ? submit(byte) : send(byte);
      check(
        [
          [`ctrl+${letter}`, expected],
          [`ctrl+shift+${upper}`, expected],
          // Caps Lock, also with an input method that hides the key code.
          [`ctrl+${letter}`, expected, upper],
          [`ctrl+${letter}`, expected, upper, 229],
          // A layout without Latin letters: the key code still names one.
          [`ctrl+${letter}`, expected, "с"],
        ],
        ctx,
      );
    }
  }
});

test("Control with the other keys", () => {
  check(
    [
      ["ctrl+Space", send("\0")],
      ["ctrl+shift+@", send("\0")],
      ["ctrl+[", send("\x1b")],
      ["ctrl+\\", send("\x1c")],
      ["ctrl+]", send("\x1d")],
      ["ctrl+shift+^", send("\x1e")],
      ["ctrl+/", send("\x1f")],
      ["ctrl+shift+_", send("\x1f")],
      ["ctrl+2", send("\0")],
      ["ctrl+3", send("\x1b")],
      ["ctrl+4", send("\x1c")],
      ["ctrl+5", send("\x1d")],
      ["ctrl+6", send("\x1e")],
      ["ctrl+7", send("\x1f")],
      ["ctrl+8", send("\x7f")],
      // The same places on a French keyboard, where the digits need Shift.
      ["ctrl+2", send("\0"), "é"],
      ["ctrl+5", send("\x1d"), "("],
      ["ctrl+Enter", submit("\n")],
      ["ctrl+shift+Enter", submit("\n")],
      ["ctrl+Backspace", send("\b")],
      // Without the shell's word for it, the word motions it has by default.
      ["ctrl+Left", send("\x1bb")],
      ["ctrl+Right", send("\x1bf")],
      // Nothing is bound to these, and the app has its own use for some.
      ["ctrl+1", none],
      ["ctrl+shift+3", none, "#"],
      ["ctrl+9", none],
      ["ctrl+0", none],
      ["ctrl+-", none],
      ["ctrl+=", none],
      ["ctrl+`", none],
      ["ctrl+,", none],
      ["ctrl+Tab", none],
      ["ctrl+shift+Tab", none],
      ["ctrl+Escape", none],
      ["ctrl+Control", none],
    ],
    MAC,
  );
});

test("Option as Meta sends Escape and the key's own character", () => {
  check(
    [
      ["opt+b", send("\x1bb"), "∫"],
      ["opt+f", send("\x1bf"), "ƒ"],
      ["opt+d", send("\x1bd"), "∂"],
      ["opt+l", send("\x1bl"), "¬"],
      ["opt+.", send("\x1b."), "≥"],
      ["opt+,", send("\x1b,"), "≤"],
      ["opt+/", send("\x1b/"), "÷"],
      ["opt+-", send("\x1b-"), "–"],
      ["opt+=", send("\x1b="), "≠"],
      ["opt+;", send("\x1b;"), "…"],
      ["opt+'", send("\x1b'"), "æ"],
      ["opt+\\", send("\x1b\\"), "«"],
      ["opt+[", send("\x1b["), "“"],
      ["opt+]", send("\x1b]"), "‘"],
      ["opt+1", send("\x1b1"), "¡"],
      ["opt+0", send("\x1b0"), "º"],
      ["opt+Space", send("\x1b "), "\u00a0"],
      ["shift+opt+F", send("\x1bF"), "Ï"],
      ["shift+opt+.", send("\x1b>"), "˘"],
      ["shift+opt+,", send("\x1b<"), "¯"],
      ["shift+opt+-", send("\x1b_"), "—"],
      ["shift+opt+1", send("\x1b!"), "⁄"],
      // Keys that wait for a letter. The input method has had the key first
      // and the key code no longer names it.
      ["opt+e", send("\x1be"), "Dead"],
      ["opt+e", send("\x1be"), "Dead", 229],
      ["opt+n", send("\x1bn"), "Dead", 229],
      ["shift+opt+E", send("\x1bE"), "Dead", 229],
      ["opt+`", send("\x1b`"), "Dead", 229],
      ["opt+1", send("\x1b1"), "¡", 229],
      // A layout without Latin letters.
      ["opt+c", send("\x1bc"), "≠"],
      // With Control: Escape, then the control byte.
      ["ctrl+opt+l", send("\x1b\x0c")],
      ["ctrl+opt+h", send("\x1b\b")],
      ["ctrl+opt+Space", send("\x1b\0")],
      ["ctrl+opt+[", send("\x1b[")],
      // Modifiers by themselves.
      ["opt+Option", none],
      ["shift+opt+Shift", none],
      ["ctrl+opt+Control", none],
    ],
    MAC,
  );
});

test("Option types the ASCII characters a layout has only there", () => {
  for (const optionKey of ["meta", "compose", "leftMeta", "rightMeta"] as const) {
    check(
      [
        // German
        ["opt+l", text("@"), "@"],
        ["opt+5", text("["), "[", 219],
        ["opt+6", text("]"), "]", 221],
        ["opt+7", text("|"), "|", 220],
        ["shift+opt+7", text("\\"), "\\", 220],
        ["opt+8", text("{"), "{", 219],
        ["opt+9", text("}"), "}", 221],
        ["opt+n", text("~"), "~", 192],
        // UK
        ["opt+3", text("#"), "#", 51],
      ],
      { ...MAC, optionKey },
    );
  }
});

test("Option as the compose key types what the layout composes", () => {
  const compose: KeyContext = { ...MAC, optionKey: "compose" };
  check(
    [
      ["opt+b", text("∫"), "∫"],
      ["opt+l", text("¬"), "¬"],
      ["shift+opt+L", text("Ò"), "Ò"],
      ["opt+Space", text("\u00a0"), "\u00a0"],
      // The letter it waits for makes the character.
      ["opt+e", none, "Dead"],
      ["opt+e", none, "Dead", 229],
      // Control makes a control byte, with Option or without.
      ["ctrl+opt+l", send("\x0c")],
      ["opt+Option", none],
    ],
    compose,
  );
});

test("each Option key can have its own job", () => {
  const left = { left: true, right: false };
  const right = { left: false, right: true };
  const b = press("opt+b", "∫");
  const meta = send("\x1bb");
  const composed = text("∫");
  assert.deepEqual(resolveKey(b, { ...MAC, optionKey: "leftMeta", option: left }), meta);
  assert.deepEqual(resolveKey(b, { ...MAC, optionKey: "leftMeta", option: right }), composed);
  assert.deepEqual(resolveKey(b, { ...MAC, optionKey: "rightMeta", option: left }), composed);
  assert.deepEqual(resolveKey(b, { ...MAC, optionKey: "rightMeta", option: right }), meta);
});

test("Option with an editing key is the same in every Option setting", () => {
  for (const optionKey of ["meta", "compose", "leftMeta", "rightMeta"] as const) {
    check(
      [
        ["opt+Left", send("\x1bb")],
        ["opt+Right", send("\x1bf")],
        ["opt+Backspace", send("\x1b\x7f")],
        ["opt+Delete", send("\x1bd")],
        ["opt+Enter", send("\x16\n")],
        ["shift+opt+Enter", send("\x16\n")],
        ["opt+Escape", send("\x1b\x1b")],
        ["opt+Tab", send("\t")],
        ["shift+opt+Tab", send("\x1b[Z")],
        ["opt+Up", nothing],
        ["opt+Down", nothing],
        ["ctrl+opt+Backspace", send("\x1b\b")],
        ["ctrl+opt+Enter", submit("\n")],
      ],
      { ...MAC, optionKey },
    );
  }
});

test("with the keys of vi the word keys have no Escape that the shell would take by itself", () => {
  for (const optionKey of ["meta", "compose", "leftMeta", "rightMeta"] as const) {
    check(
      [
        ["opt+Left", send("\x1b[1;3D")],
        ["opt+Right", send("\x1b[1;3C")],
        ["ctrl+Left", send("\x1b[1;3D")],
        ["ctrl+Right", send("\x1b[1;3C")],
        ["opt+Backspace", send("\x1b[7703~")],
        ["shift+opt+Backspace", send("\x1b[7703~")],
        ["ctrl+opt+Backspace", send("\x1b[7703~")],
        ["opt+Delete", send("\x1b[3;3~")],
        // Without a binding they are an Escape, and a command that opens a line.
        ["F1", nothing],
        ["F4", nothing],
        ["opt+F3", nothing],
        // The others are what they are everywhere.
        ["Left", send("\x1b[D")],
        ["Backspace", send("\x7f")],
        ["Delete", send("\x1b[3~")],
        ["opt+Enter", send("\x16\n")],
        ["cmd+z", send("\x1f")],
        // Escape itself is for the mode, twice as well.
        ["Escape", send("\x1b")],
        ["opt+Escape", send("\x1b\x1b")],
      ],
      { ...VI, optionKey },
    );
  }
  // Who presses Meta and a letter there means Escape and that letter.
  check([["opt+b", send("\x1bb"), "∫"]], VI);
  check([["F1", send("\x1bOP")]], { ...VI, modifiedKeys: true });
  for (const key of ["opt+Backspace", "opt+Delete"]) {
    assert.equal(deletesSelection(resolveKey(press(key), VI)), true, key);
  }
  assert.equal(deletesSelection(resolveKey(press("opt+Left"), VI)), false);
});

test("what was undone is done again where the shell can do that", () => {
  const redo = send("\x1b[7702~");
  const zsh = { ...MAC, redoes: true };
  check([["shift+cmd+z", redo], ["shift+cmd+Z", redo], ["cmd+z", send("\x1f")]], zsh);
  check([["shift+opt+cmd+Z", none], ["ctrl+shift+cmd+Z", none], ["shift+cmd+y", none]], zsh);
  check([["shift+cmd+z", none], ["shift+cmd+Z", none]], MAC);
});

test("Command", () => {
  for (const ctx of [MAC, APP_CURSOR, KNOWS_KEYS]) {
    check(
      [
        ["cmd+Backspace", deleteTo("start", "\x15")],
        ["cmd+z", send("\x1f")],
        // Caps Lock.
        ["cmd+z", send("\x1f"), "Z"],
        ["cmd+=", { kind: "zoom", step: 1 }],
        ["shift+cmd++", { kind: "zoom", step: 1 }],
        ["cmd++", { kind: "zoom", step: 1 }],
        ["cmd+-", { kind: "zoom", step: -1 }],
        ["cmd+0", { kind: "zoom", step: "reset" }],
        // Without the box there is no key for these that every shell has.
        ["cmd+Left", goTo("start", null)],
        ["cmd+Right", goTo("end", null)],
        ["cmd+Delete", deleteTo("end", null)],
      ],
      ctx,
    );
  }
});

test("the list of commands opens by itself, and the shell keeps its own search", () => {
  const opens: KeyAction = { kind: "history" };
  check([["cmd+r", opens], ["cmd+R", opens], ["ctrl+r", send("\x12")], ["shift+cmd+R", none]], MAC);
  check([["ctrl+shift+R", opens], ["ctrl+r", send("\x12")]], PC);
});

test("no other Command chord is taken from the app", () => {
  const taken = new Set(["Backspace", "Left", "Right", "Delete", "z", "Z", "=", "+", "-", "0", "r", "R"]);
  for (const name of Object.keys(KEYS)) {
    for (const held of ["cmd+", "shift+cmd+", "ctrl+cmd+", "opt+cmd+", "ctrl+opt+cmd+", "ctrl+shift+cmd+"]) {
      if (held === "cmd+" && taken.has(name)) continue;
      if (held === "shift+cmd+" && ["=", "+", "-", "0"].includes(name)) continue;
      for (const ctx of [MAC, APP_CURSOR, KNOWS_KEYS]) {
        assert.deepEqual(resolveKey(press(held + name), ctx), none, held + name);
      }
    }
    // The Windows key and Super are never the box's.
    assert.deepEqual(resolveKey(press(`cmd+${name}`), PC), none, name);
  }
});

test("a shell that does not know a key gets nothing instead of junk in the line", () => {
  check(
    [
      ["F5", nothing],
      ["F6", nothing],
      ["F7", nothing],
      ["F8", nothing],
      ["F9", nothing],
      ["F10", nothing],
      ["F11", nothing],
      ["F12", nothing],
      ["shift+F1", nothing],
      ["ctrl+F5", nothing],
      ["opt+F3", nothing],
      ["Insert", nothing],
      ["ctrl+Delete", nothing],
      ["ctrl+opt+Delete", nothing],
      ["ctrl+Up", nothing],
      ["ctrl+Down", nothing],
      ["ctrl+Home", nothing],
      ["ctrl+End", nothing],
      ["opt+Home", nothing],
      ["ctrl+shift+Left", nothing],
      ["ctrl+opt+Right", nothing],
      ["ctrl+shift+opt+Up", nothing],
    ],
    MAC,
  );
});

test("a shell that knows the keys gets what a terminal sends for them", () => {
  check(
    [
      ["F1", send("\x1bOP")],
      ["F5", send("\x1b[15~")],
      ["F6", send("\x1b[17~")],
      ["F7", send("\x1b[18~")],
      ["F8", send("\x1b[19~")],
      ["F9", send("\x1b[20~")],
      ["F10", send("\x1b[21~")],
      ["F11", send("\x1b[23~")],
      ["F12", send("\x1b[24~")],
      ["shift+F1", send("\x1b[1;2P")],
      ["opt+F2", send("\x1b[1;3Q")],
      ["ctrl+F3", send("\x1b[1;5R")],
      ["ctrl+shift+F4", send("\x1b[1;6S")],
      ["shift+F5", send("\x1b[15;2~")],
      ["ctrl+F5", send("\x1b[15;5~")],
      ["ctrl+shift+opt+F12", send("\x1b[24;8~")],
      ["Insert", send("\x1b[2~")],
      ["ctrl+Delete", send("\x1b[3;5~")],
      ["ctrl+opt+Delete", send("\x1b[3;7~")],
      ["ctrl+Left", send("\x1b[1;5D")],
      ["ctrl+Right", send("\x1b[1;5C")],
      ["ctrl+Up", send("\x1b[1;5A")],
      ["ctrl+Down", send("\x1b[1;5B")],
      ["ctrl+shift+Left", send("\x1b[1;6D")],
      ["ctrl+opt+Right", send("\x1b[1;7C")],
      ["ctrl+shift+opt+Up", send("\x1b[1;8A")],
      ["opt+Up", send("\x1b[1;3A")],
      ["opt+Down", send("\x1b[1;3B")],
      ["ctrl+Home", send("\x1b[1;5H")],
      ["ctrl+End", send("\x1b[1;5F")],
      ["opt+Home", send("\x1b[1;3H")],
      // The word motions stay what they are.
      ["opt+Left", send("\x1bb")],
      ["opt+Right", send("\x1bf")],
      ["opt+Delete", send("\x1bd")],
    ],
    KNOWS_KEYS,
  );
});

test("Windows and Linux: Alt is Meta, and Control with Alt types characters", () => {
  check(
    [
      ["opt+b", send("\x1bb")],
      ["opt+.", send("\x1b.")],
      ["shift+opt+F", send("\x1bF")],
      ["ctrl+opt+2", text("@"), "@"],
      ["ctrl+opt+e", text("€"), "€"],
      ["opt+Left", send("\x1bb")],
      ["opt+Right", send("\x1bf")],
      ["opt+Backspace", send("\x1b\x7f")],
      ["opt+Enter", send("\x16\n")],
      ["shift+Enter", send("\x16\n")],
      ["F5", nothing],
      // The window's own: close, switch, copy and paste.
      ["opt+F4", none],
      ["opt+Tab", none],
      ["opt+Escape", none],
      ["ctrl+PcInsert", none],
      ["shift+PcInsert", none],
      ["PcInsert", nothing],
    ],
    PC,
  );
});

test("Windows and Linux: the app's own shortcuts are on Control and stay there", () => {
  for (const letter of "abcdefghijklmnopqrstuvwxyz") {
    const byte = String.fromCharCode(letter.charCodeAt(0) - 96);
    const expected = byte === "\r" || byte === "\n" ? submit(byte) : send(byte);
    // Find, copy, paste and clear. One of them is the box's own.
    const shifted: KeyAction = letter === "r" ? { kind: "history" } : none;
    check([[`ctrl+${letter}`, expected], [`ctrl+shift+${letter.toUpperCase()}`, shifted]], PC);
  }
  // The first to the ninth tab.
  for (let digit = 0; digit <= 9; digit++) check([[`ctrl+${digit}`, none]], PC);
  check(
    [
      // A pane on its own.
      ["ctrl+shift+Enter", none],
      ["ctrl+Enter", submit("\n")],
      // These have no other way to the shell.
      ["ctrl+shift+@", send("\0")],
      ["ctrl+shift+^", send("\x1e")],
      ["ctrl+shift+_", send("\x1f")],
      ["ctrl+[", send("\x1b")],
    ],
    PC,
  );
});

test("a composition keeps its keys", () => {
  for (const chord of ["a", "Enter", "Backspace", "Left", "Escape", "ctrl+c", "Space", "opt+b"]) {
    assert.deepEqual(resolveKey({ ...press(chord), isComposing: true }, MAC), none, chord);
  }
  // An Option key that is Meta starts none, whatever the input method made of it.
  assert.deepEqual(
    resolveKey({ ...press("opt+e", "Dead", 229), isComposing: true }, MAC),
    send("\x1be"),
  );
  assert.deepEqual(
    resolveKey({ ...press("opt+e", "Dead", 229), isComposing: true }, { ...MAC, optionKey: "compose" }),
    none,
  );
});

test("the key that ends a composition does nothing to the shell's line", () => {
  // WebKit does not call it part of one. Only the key code says that the input
  // method had it.
  for (const chord of ["Enter", "Escape", "Tab", "Up", "Down", "Left", "Right", "Home", "End", "PageUp", "PageDown", "shift+Enter"]) {
    for (const ctx of [MAC, APP_CURSOR, PC]) {
      assert.deepEqual(resolveKey(press(chord, undefined, 229), ctx), none, chord);
      assert.notDeepEqual(resolveKey(press(chord), ctx), none, `${chord} by itself`);
    }
  }
});

test("a key that an input method had types nothing by itself", () => {
  // Its text reaches the text field, or there is none: sent from the key as
  // well, it would be in the line twice.
  for (const key of ["a", "ê", " ", "/", "日", "Process"]) {
    for (const ctx of [MAC, PC]) {
      assert.deepEqual(resolveKey(press("a", key, 229), ctx), none, key);
    }
  }
  for (const chord of ["Backspace", "Delete", "opt+Enter", "ctrl+Enter", "opt+Backspace"]) {
    assert.deepEqual(resolveKey(press(chord, undefined, 229), MAC), none, chord);
  }
  // Where Option composes characters, what it composed is text like any other.
  assert.deepEqual(resolveKey(press("opt+b", "∫", 229), { ...MAC, optionKey: "compose" }), none);
});

test("copy, cut, paste and select all are about the text in the box", () => {
  const command = (chord: string, mac: boolean) => clipboardKey(press(chord), mac);
  assert.equal(command("cmd+c", true), "copy");
  assert.equal(command("cmd+x", true), "cut");
  assert.equal(command("cmd+v", true), "paste");
  assert.equal(command("cmd+a", true), "selectAll");
  assert.equal(command("ctrl+shift+C", false), "copy");
  assert.equal(command("ctrl+shift+X", false), "cut");
  assert.equal(command("ctrl+shift+V", false), "paste");
  assert.equal(command("ctrl+shift+A", false), "selectAll");
  // These are the shell's, or the app's.
  for (const chord of ["ctrl+c", "ctrl+x", "ctrl+a", "cmd+shift+C", "cmd+opt+c", "ctrl+v", "c"]) {
    assert.equal(command(chord, true), null, chord);
  }
  for (const chord of ["ctrl+c", "ctrl+x", "ctrl+a", "ctrl+v", "c"]) {
    assert.equal(command(chord, false), null, chord);
  }
});

test("keys that are not for typing are left alone", () => {
  for (const ctx of [MAC, PC, KNOWS_KEYS]) {
    for (const name of ["Shift", "Control", "Option", "Command", "CapsLock", "Clear"]) {
      assert.deepEqual(resolveKey(press(name), ctx), none, name);
    }
    for (const key of ["Unidentified", "Dead", "ContextMenu", "AudioVolumeUp", "F13", "Fn", ""]) {
      assert.deepEqual(resolveKey(press("a", key, 0), ctx), none, key);
    }
  }
});

test("events made by a script resolve by their key", () => {
  // `code` is made up and the key code is the character's own.
  const made = (key: string, over: Partial<KeyEventLike> = {}): KeyEventLike => ({
    key,
    code: `Key${key.toUpperCase()}`,
    keyCode: key.toUpperCase().charCodeAt(0),
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...over,
  });
  assert.deepEqual(resolveKey(made("/"), MAC), text("/"));
  assert.deepEqual(resolveKey(made("."), MAC), text("."));
  assert.deepEqual(resolveKey(made("c", { ctrlKey: true }), MAC), send("\x03"));
  assert.deepEqual(resolveKey(made("=", { metaKey: true }), MAC), { kind: "zoom", step: 1 });
  assert.deepEqual(resolveKey(made("Enter", { code: "" }), MAC), submit("\r"));
  assert.deepEqual(resolveKey(made("ArrowUp", { code: "", keyCode: 0 }), MAC), send("\x1b[A"));
});

test("no key sends a sequence that a stock shell types into the line", () => {
  // What zsh and bash leave alone or have a use for without being told: single
  // bytes, Escape with one more character, and these.
  const known = new Set(["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[H", "\x1b[F", "\x1b[Z", "\x1b[3~", "\x16\n"]);
  const harmless = (bytes: string): boolean =>
    bytes.length === 1 || known.has(bytes) || /^\x1b.$/s.test(bytes) || /^\x1bO[A-DHFP-S]$/.test(bytes);
  const modifiers = ["shift+", "ctrl+", "opt+", "cmd+"];
  let keys = 0;
  for (const name of Object.keys(KEYS)) {
    for (let mask = 0; mask < 16; mask++) {
      const held = modifiers.filter((_, bit) => mask & (1 << bit)).join("");
      for (const ctx of [MAC, APP_CURSOR, PC]) {
        const action = resolveKey(press(held + name), ctx);
        if (action.kind === "send") assert.ok(harmless(action.bytes), `${held}${name}: ${JSON.stringify(action.bytes)}`);
        keys += 1;
      }
    }
  }
  assert.ok(keys > 4000);
});

test("every key that deletes takes the selected text, and no other does", () => {
  for (const held of ["", "opt+", "ctrl+", "cmd+"]) {
    assert.equal(deletesSelection(resolveKey(press(`${held}Backspace`), MAC)), true, held);
  }
  for (const key of ["Delete", "opt+Delete", "cmd+Delete"]) {
    assert.equal(deletesSelection(resolveKey(press(key), MAC)), true, key);
  }
  // The shell's own keys stay about its cursor.
  for (const key of ["x", "Enter", "Tab", "Left", "cmd+Left", "opt+Left", "ctrl+w", "ctrl+k", "ctrl+u"]) {
    assert.equal(deletesSelection(resolveKey(press(key), MAC)), false, key);
  }
});
