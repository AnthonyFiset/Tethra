// terminal/input/localCommands.ts: a slash at an empty prompt begins either
// one of the app's own commands or the path of a program.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { KeyAction } from "../keymap";
import { LOCAL_COMMANDS, localStep, matchLocal, type LocalCommand } from "../localCommands";

const CLEAR = LOCAL_COMMANDS[0];
const enter: KeyAction = { kind: "submit", bytes: "\r" };
const text = (typed: string): KeyAction => ({ kind: "text", text: typed });
const send = (bytes: string): KeyAction => ({ kind: "send", bytes });

/** What a key sends when no command is being typed here. */
function bytesOf(action: KeyAction): string {
  if (action.kind === "text") return action.text;
  return action.kind === "send" || action.kind === "submit" ? action.bytes : "";
}

/** Presses the keys one by one, beginning with the slash, the way the prompt box does. */
function press(keys: KeyAction[]): { sent: string; ran: LocalCommand[]; typed: string | null } {
  let typed: string | null = null;
  let empty = true;
  const sent: string[] = [];
  const ran: LocalCommand[] = [];
  for (const key of keys) {
    if (typed === null) {
      if (empty && key.kind === "text" && key.text === "/") {
        typed = "/";
        continue;
      }
      sent.push(bytesOf(key));
      empty = key.kind === "submit";
      continue;
    }
    const step = localStep(typed, key);
    if (step.kind === "keep") {
      typed = step.typed;
      continue;
    }
    typed = null;
    if (step.kind === "run") ran.push(step.command);
    if (step.kind === "shell") {
      sent.push(step.typed, step.key ? bytesOf(step.key) : "");
      empty = step.key?.kind === "submit";
    }
  }
  return { sent: sent.join(""), ran, typed };
}

const type = (line: string): KeyAction[] => Array.from(line, text);

test("a line that begins with a slash and is no command of the app reaches the shell as typed", () => {
  for (const line of [
    "/",
    "/ ",
    "/bin/echo hi",
    "/usr/bin/true",
    "/c",
    "/clea",
    "/clearx",
    "/clear x",
    "/clear/x",
    "/Clear",
    "/é/ü",
    "/opt/homebrew/bin/brew list | grep 'a b' && /bin/ls /",
  ]) {
    assert.deepEqual(press([...type(line), enter]), { sent: `${line}\r`, ran: [], typed: null }, line);
  }
});

test("a path is the shell's from the character that makes it one", () => {
  assert.deepEqual(localStep("/", text("u")), { kind: "shell", typed: "/u", key: null });
  assert.deepEqual(localStep("/cl", text("a")), { kind: "shell", typed: "/cla", key: null });
  assert.deepEqual(press(type("/usr")), { sent: "/usr", ran: [], typed: null });
});

test("a command of the app runs on Enter and the shell gets nothing of it", () => {
  for (const line of ["/clear", "/clear ", "/clear   "]) {
    assert.deepEqual(press([...type(line), enter]), { sent: "", ran: [CLEAR], typed: null }, line);
  }
  assert.deepEqual(localStep("/clear", { kind: "submit", bytes: "\n" }), { kind: "run", command: CLEAR });
});

test("Escape, and deleting what was typed, leave nothing behind", () => {
  assert.deepEqual(press([...type("/cle"), send("\x1b")]), { sent: "", ran: [], typed: null });
  assert.deepEqual(press([text("/"), send("\x7f")]), { sent: "", ran: [], typed: null });
  assert.deepEqual(press([...type("/cl"), send("\x7f")]), { sent: "", ran: [], typed: "/c" });
  // Command+Backspace and Control+U: the line is empty again.
  assert.deepEqual(press([...type("/cl"), send("\x15")]), { sent: "", ran: [], typed: null });
  // The next slash begins afresh.
  assert.deepEqual(press([text("/"), send("\x7f"), ...type("/clear"), enter]).ran, [CLEAR]);
});

test("Tab completes the name once a letter of it is there", () => {
  assert.deepEqual(localStep("/c", send("\t")), { kind: "keep", typed: "/clear" });
  assert.deepEqual(localStep("/clear", send("\t")), { kind: "keep", typed: "/clear" });
  assert.deepEqual(press([...type("/cl"), send("\t"), enter]).ran, [CLEAR]);
  // With only the slash typed it is as likely a path: the shell lists it.
  assert.deepEqual(localStep("/", send("\t")), { kind: "shell", typed: "/", key: send("\t") });
});

test("Tab completes nothing while two commands are possible", () => {
  const two: LocalCommand[] = [
    { name: "/clear", summary: "" },
    { name: "/close", summary: "" },
  ];
  assert.deepEqual(localStep("/cl", send("\t"), two), { kind: "shell", typed: "/cl", key: send("\t") });
  assert.deepEqual(localStep("/clo", send("\t"), two), { kind: "keep", typed: "/close" });
  // One that was typed in full is complete, whatever else begins like it.
  const nested: LocalCommand[] = [
    { name: "/clear", summary: "" },
    { name: "/clear-all", summary: "" },
  ];
  assert.deepEqual(localStep("/clear", send("\t"), nested), { kind: "keep", typed: "/clear" });
});

test("a key that only the shell has a use for takes the typed text along", () => {
  for (const bytes of ["\x1b[D", "\x1b[A", "\x1bOA", "\x1bb", "\x03", "\x01", "\x12", "\x16\n", "\x1b[3~"]) {
    assert.deepEqual(
      press([...type("/cl"), send(bytes)]),
      { sent: `/cl${bytes}`, ran: [], typed: null },
      JSON.stringify(bytes),
    );
  }
});

test("keys that are not for the line leave the typed text alone", () => {
  for (const key of [
    { kind: "none" },
    { kind: "swallow" },
    { kind: "scroll", pages: -1 },
    { kind: "zoom", step: 1 },
  ] as const) {
    assert.deepEqual(localStep("/cl", key), { kind: "keep", typed: "/cl" });
  }
});

test("matchLocal tells a command from the beginning of one and from anything else", () => {
  assert.deepEqual(matchLocal("/clear"), { whole: CLEAR, commands: [CLEAR] });
  assert.deepEqual(matchLocal("/clear "), { whole: CLEAR, commands: [CLEAR] });
  assert.deepEqual(matchLocal("/"), { whole: null, commands: [...LOCAL_COMMANDS] });
  assert.deepEqual(matchLocal("/cle"), { whole: null, commands: [CLEAR] });
  for (const other of ["", "clear", "/u", "/clears", "/clear now", " /clear", "/cle ", "//"]) {
    assert.deepEqual(matchLocal(other), { whole: null, commands: [] }, JSON.stringify(other));
  }
});
