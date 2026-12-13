// What a program may do with the user's clipboard through OSC 52. The
// sequences are written, as output, to a terminal made the way the app makes
// one (the real xterm.js, without a DOM); the tests watch the clipboard, the
// bytes written to the PTY and the notices.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { getPref, type Osc52Pref } from "../../lib/prefs";
import { noteVaultLocked } from "../../sessions/lockState";
import {
  bindSettingsOpener,
  installFeatures,
  type ClipboardAccess,
  type FeatureContext,
  type TermCorePref,
} from "../features";
import { createInputLane } from "../inputLane";
import { getNotices, setNoticesName, setNoticesShown } from "../notices";
import { applyPromptEvent } from "../promptState";
import { createTerminal, disposeTerminal } from "../registry";

const ESC = "\u001b";
const BEL = "\u0007";
const MIB = 1024 * 1024;
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const decoder = new TextDecoder();

/** The system clipboard, standing where the mock backend looks for it. */
const clipboard = { text: "", reads: 0, writes: [] as string[] };
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    readText: async (): Promise<string> => {
      clipboard.reads += 1;
      return clipboard.text;
    },
    writeText: async (text: string): Promise<void> => {
      clipboard.writes.push(text);
      clipboard.text = text;
    },
  },
});

let clock = 1_000_000;
let opened = 0;

interface Session {
  sessionId: string;
  terminal: Terminal;
  /** Everything written to the PTY. */
  sent: string[];
}

function mockClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: (clock += 100_000) });
  // While another timer waits, Node's clock never comes to one that was set
  // without a delay, and xterm parses its output in those.
  const mocked = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, delay = 0): unknown =>
    mocked(run, delay)) as typeof setTimeout;
}

function openSession(t: TestContext): Session {
  mockClock(t);
  clipboard.text = "what the user copied";
  clipboard.reads = 0;
  clipboard.writes = [];
  const sessionId = `osc52-${++opened}`;
  const sent: string[] = [];
  const { terminal } = createTerminal(sessionId, {
    onInput: (data) => sent.push(decoder.decode(data)),
    onResize: () => undefined,
  });
  t.after(() => disposeTerminal(sessionId));
  return { sessionId, terminal, sent };
}

/** Let promise callbacks that are already due run. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Hand output to the terminal, wait until xterm has parsed it and the clipboard has answered. */
async function output(t: TestContext, terminal: Terminal, data: string): Promise<void> {
  let parsed = false;
  terminal.write(data, () => (parsed = true));
  for (let i = 0; i < 500 && !parsed; i++) {
    t.mock.timers.tick(1);
    await settled();
  }
  assert.equal(parsed, true, "xterm parsed the output");
  await settled();
}

/** The notices on show, as [key, tone, text]. */
function shown(sessionId: string): Array<[string, string, string]> {
  return getNotices(sessionId).map((notice) => [notice.key, notice.tone, notice.text]);
}

test("a program that asks for the clipboard gets no answer, and the clipboard is not read", async (t) => {
  const { sessionId, terminal, sent } = openSession(t);
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  await output(t, terminal, `${ESC}]52;;?${ESC}\\`); // the form tmux sends
  await output(t, terminal, `${ESC}]52;p;?${BEL}`);
  await output(t, terminal, `${ESC}]52;ps;?${BEL}`);

  assert.deepEqual(sent, [], "not one byte goes to the PTY");
  assert.equal(clipboard.reads, 0);
  assert.deepEqual(shown(sessionId), [
    [
      "osc52-read-refused",
      "warning",
      "A program asked to read the clipboard. Tethra did not allow it.",
    ],
  ]);
});

test("what a program copies is placed on the clipboard, and the user is told", async (t) => {
  const { sessionId, terminal, sent } = openSession(t);
  await output(t, terminal, `${ESC}]52;c;${b64("héllo wörld")}${BEL}`);
  assert.deepEqual(clipboard.writes, ["héllo wörld"]);
  assert.deepEqual(shown(sessionId), [
    ["osc52-write", "success", "A program copied 11 characters to the clipboard"],
  ]);

  // tmux names no selection; that means the clipboard too.
  await output(t, terminal, `${ESC}]52;;${b64("x")}${ESC}\\`);
  assert.deepEqual(clipboard.writes, ["héllo wörld", "x"]);
  assert.deepEqual(shown(sessionId), [
    ["osc52-write", "success", "A program copied 1 character to the clipboard"],
  ]);
  assert.deepEqual(sent, []);
});

test("a copy from a tab that is not in front is told in the one that is", async (t) => {
  const behind = openSession(t);
  const front = { sessionId: `${behind.sessionId}-front` };
  createTerminal(front.sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(front.sessionId));
  setNoticesName(behind.sessionId, "web-1");
  setNoticesShown(front.sessionId, true);
  t.after(() => setNoticesShown(front.sessionId, false));
  await output(t, behind.terminal, `${ESC}]52;c;${b64("curl")}${BEL}`);
  assert.deepEqual(clipboard.writes.slice(-1), ["curl"]);
  assert.equal(shown(front.sessionId).at(-1)?.[2], "A program in web-1 copied 4 characters to the clipboard");
});

test("a copy is limited to 1 MiB: a larger one is refused and the user is told", async (t) => {
  const { sessionId, terminal } = openSession(t);
  await output(t, terminal, `${ESC}]52;c;${b64("x".repeat(MIB))}${BEL}`);
  assert.equal(clipboard.writes.length, 1, "exactly 1 MiB is still copied");

  await output(t, terminal, `${ESC}]52;c;${b64("y".repeat(2 * MIB))}${BEL}`);
  assert.equal(clipboard.writes.length, 1);
  assert.equal(clipboard.text.startsWith("x"), true);
  assert.deepEqual(shown(sessionId).at(-1), [
    "osc52-write-large",
    "warning",
    "A program tried to copy 2 MB to the clipboard. The limit is 1 MB.",
  ]);

  // Ten megabytes is more than xterm.js hands to any handler at all.
  await output(t, terminal, `${ESC}]52;c;${b64("z".repeat(10 * MIB))}${BEL}`);
  assert.equal(clipboard.writes.length, 1);
  assert.equal(clipboard.text.startsWith("x"), true);
});

test("a program cannot empty the clipboard", async (t) => {
  const { sessionId, terminal } = openSession(t);
  await output(t, terminal, `${ESC}]52;c;${BEL}`);
  await output(t, terminal, `${ESC}]52;c;!${BEL}`);
  await output(t, terminal, `${ESC}]52;c;not base64 at all${BEL}`);
  // A byte order mark is dropped when text is decoded, and here it is all there is.
  await output(t, terminal, `${ESC}]52;c;${b64("\ufeff")}${BEL}`);
  assert.deepEqual(clipboard.writes, []);
  assert.equal(clipboard.text, "what the user copied");
  assert.deepEqual(shown(sessionId), []);
});

test("a copy that names only another selection than the clipboard is ignored", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // primary, secondary, select and a cut buffer: this system has none of them
  for (const selection of ["p", "q", "s", "0", "ps7"]) {
    await output(t, terminal, `${ESC}]52;${selection};${b64("to " + selection)}${BEL}`);
  }
  assert.deepEqual(clipboard.writes, []);
  assert.deepEqual(shown(sessionId), []);

  await output(t, terminal, `${ESC}]52;pc;${b64("to both")}${BEL}`);
  assert.deepEqual(clipboard.writes, ["to both"]);
});

test("a refused read is announced once in ten seconds, however often it is asked", async (t) => {
  const { sessionId, terminal } = openSession(t);
  for (let i = 0; i < 5; i++) await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.equal(shown(sessionId).length, 1);
  const first = getNotices(sessionId)[0];

  t.mock.timers.tick(9_000);
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.equal(getNotices(sessionId)[0], first, "the row on show was not replaced");

  t.mock.timers.tick(1_500);
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.notEqual(getNotices(sessionId)[0], first);
  assert.equal(shown(sessionId).length, 1);
});

// ---------------------------------------------------------------------------
// The other settings, and a clipboard that is slow or fails. These terminals
// get their setting and their clipboard from the test.

interface Installed extends Session {
  /** What is on the clipboard, and every call made to it. */
  held: { text: string; reads: number; writes: string[] };
  dispose(): void;
}

function install(
  t: TestContext,
  osc52: Osc52Pref,
  over: Partial<ClipboardAccess> = {},
): Installed {
  mockClock(t);
  const sessionId = `osc52-${++opened}`;
  const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  const sent: string[] = [];
  const lane = createInputLane(sessionId, {
    user: (bytes) => {
      sent.push(decoder.decode(bytes));
    },
    send: () => Promise.resolve(),
  });
  const disposables: Array<{ dispose(): void }> = [lane];
  const held = { text: "what the user copied", reads: 0, writes: [] as string[] };
  const pref = ((name: TermCorePref) =>
    name === "osc52" ? osc52 : getPref(name)) as FeatureContext["pref"];
  installFeatures({
    sessionId,
    terminal,
    lane,
    onDispose: (d) => disposables.push(d),
    pref,
    clipboard: {
      readText: async () => {
        held.reads += 1;
        return held.text;
      },
      writeText: async (text) => {
        held.writes.push(text);
        held.text = text;
        return true;
      },
      ...over,
    },
  });
  const dispose = (): void => {
    for (const d of disposables.splice(0)) d.dispose();
  };
  t.after(() => {
    dispose();
    terminal.dispose();
  });
  return { sessionId, terminal, sent, held, dispose };
}

/** A promise the test settles by hand. */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("with reading allowed, a program is sent the clipboard and the user is told", async (t) => {
  const { sessionId, terminal, sent, held } = install(t, "readWrite");
  const answer = (selection: string): string => `${ESC}]52;${selection};${b64(held.text)}${ESC}\\`;

  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.deepEqual(sent, [answer("c")]);
  assert.deepEqual(shown(sessionId), [["osc52-read", "info", "A program read the clipboard"]]);

  await output(t, terminal, `${ESC}]52;;?${ESC}\\`); // tmux names no selection
  await output(t, terminal, `${ESC}]52;s;?${BEL}`);
  // Several letters are never repeated back: "ps" would be a command at a prompt.
  await output(t, terminal, `${ESC}]52;ps;?${BEL}`);
  assert.deepEqual(sent.slice(1), [answer("c"), answer("s"), answer("c")]);
  assert.equal(held.reads, 4);

  // Copying still works under this setting.
  await output(t, terminal, `${ESC}]52;c;${b64("new")}${BEL}`);
  assert.deepEqual(held.writes, ["new"]);
});

test("while the vault is locked no program reads the clipboard or changes it", async (t) => {
  const { sessionId, terminal, sent, held } = install(t, "readWrite");
  t.after(() => noteVaultLocked(false));
  noteVaultLocked(true);
  await output(t, terminal, `${ESC}]52;c;?${BEL}${ESC}]52;c;${b64("new")}${BEL}`);
  assert.deepEqual([sent, held.writes, held.reads, shown(sessionId)], [[], [], 0, []]);
  noteVaultLocked(false);
  await output(t, terminal, `${ESC}]52;c;${b64("new")}${BEL}`);
  assert.deepEqual(held.writes, ["new"]);
});

test("an answer is not sent once the command that asked has ended", async (t) => {
  const slow = deferred<string>();
  const { sessionId, terminal, sent } = install(t, "readWrite", { readText: () => slow.promise });
  applyPromptEvent(sessionId, { phase: "outputStart" });
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.deepEqual(sent, [], "the clipboard has not answered yet");

  // The program exits and the shell is back at its prompt before it does.
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  slow.resolve("a secret");
  await settled();
  assert.deepEqual(sent, [], "the answer would have been typed into the shell");
  assert.deepEqual(shown(sessionId), []);
});

test("an answer is sent while the command that asked is still running", async (t) => {
  const slow = deferred<string>();
  const { sessionId, terminal, sent } = install(t, "readWrite", { readText: () => slow.promise });
  applyPromptEvent(sessionId, { phase: "commandEnd" });
  applyPromptEvent(sessionId, { phase: "outputStart" });
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  slow.resolve("text");
  await settled();
  assert.deepEqual(sent, [`${ESC}]52;c;${b64("text")}${ESC}\\`]);
});

test("a clipboard over 1 MiB is answered empty, and the user is told why", async (t) => {
  const { sessionId, terminal, sent, held } = install(t, "readWrite");
  held.text = "x".repeat(MIB + 1);
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.deepEqual(sent, [`${ESC}]52;c;${ESC}\\`]);
  assert.deepEqual(shown(sessionId), [
    [
      "osc52-read-large",
      "warning",
      "The clipboard is larger than 1 MB, so the program got an empty answer.",
    ],
  ]);
});

test("a clipboard that cannot be read is answered empty", async (t) => {
  const { terminal, sent } = install(t, "readWrite", {
    readText: () => Promise.reject(new Error("the clipboard is locked")),
  });
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.deepEqual(sent, [`${ESC}]52;c;${ESC}\\`]);
});

test("with clipboard access off, a copy is refused and a read is not answered", async (t) => {
  const { sessionId, terminal, sent, held } = install(t, "off");
  await output(t, terminal, `${ESC}]52;c;${b64("text")}${BEL}`);
  await output(t, terminal, `${ESC}]52;;${b64("text")}${BEL}`);
  assert.deepEqual(held.writes, []);
  assert.deepEqual(shown(sessionId), [
    [
      "osc52-write-off",
      "warning",
      "A program tried to copy to the clipboard. Clipboard access for programs is off.",
    ],
  ]);

  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.equal(held.reads, 0);
  assert.deepEqual(sent, []);
  assert.deepEqual(
    shown(sessionId).map(([key]) => key),
    ["osc52-write-off", "osc52-read-refused"],
  );
});

test("a refusal the user can change leads to Settings, once the app can open Settings there", async (t) => {
  const { sessionId, terminal } = install(t, "off");
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  assert.equal(getNotices(sessionId)[0].action, undefined, "no button that would do nothing");

  const openedAt: string[] = [];
  bindSettingsOpener((row) => openedAt.push(row));
  t.after(() => bindSettingsOpener(undefined));
  await output(t, terminal, `${ESC}]52;c;${b64("text")}${BEL}`);
  const refusedCopy = getNotices(sessionId).find((notice) => notice.key === "osc52-write-off");
  assert.equal(refusedCopy?.action?.label, "Settings");
  refusedCopy?.action?.run();
  assert.deepEqual(openedAt, ["terminal.clipboard"]);

  t.mock.timers.tick(10_000);
  await output(t, terminal, `${ESC}]52;c;?${BEL}`);
  const refusedRead = getNotices(sessionId).find((notice) => notice.key === "osc52-read-refused");
  assert.equal(refusedRead?.action?.label, "Settings");
});

test("a copy that is too large has no setting to change, so it offers none", async (t) => {
  const { sessionId, terminal } = install(t, "write");
  bindSettingsOpener(() => undefined);
  t.after(() => bindSettingsOpener(undefined));
  await output(t, terminal, `${ESC}]52;c;${b64("y".repeat(MIB + 1))}${BEL}`);
  const [notice] = getNotices(sessionId);
  assert.equal(notice.key, "osc52-write-large");
  assert.equal(notice.action, undefined);
});

test("two copies in a row leave the second one on the clipboard", async (t) => {
  const first = deferred<boolean>();
  const landed: string[] = [];
  const { terminal } = install(t, "write", {
    writeText: async (text) => {
      // The system is slow with the first copy only.
      if (text === "first") await first.promise;
      landed.push(text);
      return true;
    },
  });
  await output(t, terminal, `${ESC}]52;c;${b64("first")}${BEL}${ESC}]52;c;${b64("second")}${BEL}`);
  assert.deepEqual(landed, [], "the second copy waits for the first");
  first.resolve(true);
  await settled();
  assert.deepEqual(landed, ["first", "second"]);
});

test("of copies that wait their turn, only the newest is carried out", async (t) => {
  const first = deferred<boolean>();
  const landed: string[] = [];
  const { sessionId, terminal } = install(t, "write", {
    writeText: async (text) => {
      if (text === "first") await first.promise;
      landed.push(text);
      return true;
    },
  });
  // A program can print copies faster than the system takes them. The ones
  // in between could never stay on the clipboard, and are not kept waiting.
  const copies = ["first", "second", "third", "newest"].map((text) => `${ESC}]52;c;${b64(text)}${BEL}`);
  await output(t, terminal, copies.join(""));
  first.resolve(true);
  await settled();
  assert.deepEqual(landed, ["first", "newest"]);
  assert.deepEqual(shown(sessionId), [
    ["osc52-write", "success", "A program copied 6 characters to the clipboard"],
  ]);
});

test("a copy made after a read is not lost, and the read sees the copy before it", async (t) => {
  const { terminal, sent, held } = install(t, "readWrite");
  await output(
    t,
    terminal,
    `${ESC}]52;c;${b64("one")}${BEL}${ESC}]52;c;?${BEL}${ESC}]52;c;${b64("two")}${BEL}`,
  );
  assert.deepEqual(sent, [`${ESC}]52;c;${b64("one")}${ESC}\\`]);
  assert.deepEqual(held.writes, ["one", "two"]);
});

test("a program that asks faster than the clipboard answers is not answered without limit", async (t) => {
  const slow = deferred<string>();
  let reads = 0;
  const { terminal, sent } = install(t, "readWrite", {
    readText: () => {
      reads += 1;
      return reads === 1 ? slow.promise : Promise.resolve("text");
    },
  });
  await output(t, terminal, `${ESC}]52;c;?${BEL}`.repeat(200));
  assert.equal(reads, 1);
  slow.resolve("text");
  await settled();
  assert.equal(sent.length, 9, "the one in hand and the eight that waited");
});

for (const [how, writeText] of [
  ["says it did not take the text", () => Promise.resolve(false)],
  ["fails", () => Promise.reject(new Error("the clipboard is locked"))],
] as const) {
  test(`a copy is not announced as copied when the clipboard ${how}`, async (t) => {
    const { sessionId, terminal } = install(t, "write", { writeText });
    await output(t, terminal, `${ESC}]52;c;${b64("text")}${BEL}`);
    assert.deepEqual(shown(sessionId), [
      [
        "osc52-write-failed",
        "warning",
        "A program tried to copy to the clipboard, but the clipboard could not be changed.",
      ],
    ]);
  });
}

test("once a terminal is disposed nothing is answered, and requests still waiting are dropped", async (t) => {
  const slow = deferred<string>();
  let reads = 0;
  const { terminal, sent, dispose } = install(t, "readWrite", {
    readText: () => {
      reads += 1;
      return slow.promise;
    },
  });
  await output(t, terminal, `${ESC}]52;c;?${BEL}${ESC}]52;c;?${BEL}`);
  assert.equal(reads, 1, "the second request waits for the first");
  dispose();
  slow.resolve("a secret");
  await settled();
  assert.deepEqual(sent, []);
  assert.equal(reads, 1, "the clipboard is not read for a terminal that has gone");
});

test("a clipboard request stops here: no other handler of the terminal sees it", async (t) => {
  // xterm.js calls the handlers of a sequence newest first, until one says it
  // dealt with it. An older one must never be reached: it could answer.
  const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
  let reached = 0;
  terminal.parser.registerOscHandler(52, () => {
    reached += 1;
    return false;
  });
  const lane = createInputLane("osc52-older-handler", {
    user: () => undefined,
    send: () => Promise.resolve(),
  });
  const disposables: Array<{ dispose(): void }> = [lane];
  installFeatures({
    sessionId: "osc52-older-handler",
    terminal,
    lane,
    onDispose: (d) => disposables.push(d),
    clipboard: { readText: async () => "", writeText: async () => true },
  });
  mockClock(t);
  t.after(() => {
    for (const d of disposables) d.dispose();
    terminal.dispose();
  });

  for (const request of ["c;?", `c;${b64("text")}`, "c;", "p;" + b64("text"), "c;!", "junk"]) {
    await output(t, terminal, `${ESC}]52;${request}${BEL}`);
  }
  assert.equal(reached, 0);
});
