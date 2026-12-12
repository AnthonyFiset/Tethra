// Rules the block tracker keeps in every session, whatever its shell can
// prove: what is forgotten, what leaves no block, how many are remembered,
// and what a lost mark may not turn into (../blocks.ts).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  getBlockChromeSnapshot,
  lastBlockCommand,
  noteUserInput,
  readActiveShellInputLine,
  rerunBlock,
  sessionScreenApp,
  setBlockRerunHandler,
} from "../blocks";
import { markAgentLaunched } from "../registry";
import { replacedRows, seenBlocks, statusRails } from "./blockInspect";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedReplay } from "./blockReplay";

let sessions = 0;

/** A session with nothing in it yet; `key: null` is one that cannot prove its marks. */
async function open(t: TestContext, key: string | null): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(
    { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] },
    `tracker-${++sessions}`,
    { key },
  );
  t.after(() => replay.close());
  return replay;
}

const mark = (body: string, key: string | null): string =>
  `\x1b]133;${body}${key ? `;k=${key}` : ""}\x07`;

/** A prompt, as the hooks announce it: the keyed ones say which hook drew it
 * and mark its end after its text, the first ones mark both ends before it. */
const prompt = (key: string | null): string =>
  key
    ? mark("A;v=2;sh=zsh", key) + "$ " + mark("B", key)
    : mark("A", key) + mark("B", key) + "$ ";

/** The start of a command typed at the prompt. */
const started = (key: string | null, command: string): string =>
  `${command}\r\n` + mark(key ? `C;cmdline_url=${encodeURIComponent(command)}` : "C", key);

/** A whole command: typed, run, ended, and the prompt after it. */
const ran = (key: string | null, command: string, output: string, exit: number): string =>
  started(key, command) + output + mark(`D;${exit}`, key) + prompt(key);

/** `clear`: home, erase the screen, erase the scrollback. */
const CLEAR = "\x1b[H\x1b[2J\x1b[3J";

const commands = (sessionId: string) =>
  (getBlockChromeSnapshot(sessionId)?.blocks ?? []).filter((b) => b.entry === "command");

for (const [kind, key] of [
  ["that cannot prove its marks", null],
  ["with keyed marks", RECORDING_KEY],
] as const) {
  test(`erasing the scrollback forgets every finished block (session ${kind})`, async (t) => {
    const replay = await open(t, key);
    await replay.feed(prompt(key));
    await replay.feed(ran(key, "false", "", 1));
    await replay.feed(ran(key, "echo hi", "hi\r\n", 0));
    assert.deepEqual(seenBlocks(replay.sessionId).map((b) => b.exit), [1, 0]);
    assert.equal(statusRails(replay.sessionId).length, 2);

    await replay.feed(CLEAR);
    assert.deepEqual(seenBlocks(replay.sessionId), []);
    assert.deepEqual(statusRails(replay.sessionId), []);
    assert.equal(lastBlockCommand(replay.sessionId), undefined);

    // The shell is still at its prompt: the next command is a block again.
    await replay.feed(prompt(key));
    await replay.feed(ran(key, "true", "", 0));
    assert.deepEqual(seenBlocks(replay.sessionId).map((b) => b.exit), [0]);
  });

  test(`a command whose end was never reported is over, with a status nobody knows (session ${kind})`, async (t) => {
    const replay = await open(t, key);
    await replay.feed(prompt(key));
    // The end mark was lost: the next thing the shell says is a prompt.
    await replay.feed(started(key, "sleep 9") + prompt(key));
    // Here it is cut short by the start of another command, which ends as usual.
    await replay.feed(started(key, "true") + started(key, "false") + mark("D;1", key) + prompt(key));
    assert.deepEqual(
      commands(replay.sessionId).map((b) => [b.status, b.exitCode, b.running]),
      [
        ["unknown", null, false],
        ["unknown", null, false],
        ["failed", 1, false],
      ],
    );
  });
}

test("the script that starts a project's agent leaves no block and hands the screen back when it ends", async (t) => {
  const replay = await open(t, null);
  const id = replay.sessionId;
  await replay.feed(prompt(null));
  // The app starts the agent by typing a script into this shell.
  markAgentLaunched(id);
  assert.equal(sessionScreenApp(id), true);
  // An earlier line of the script starts and ends like any command.
  await replay.feed(ran(null, "export PATH=/opt/bin:$PATH", "", 0));
  assert.equal(seenBlocks(id).length, 1);
  // The compound that wipes the screen and runs the agent until it exits.
  await replay.feed(started(null, "if cd proj; then clear; agent; fi") + CLEAR + "agent is working\r\n");
  // The wipe took the earlier line's block with it; the compound is running.
  assert.deepEqual(commands(id).map((b) => b.status), ["running"]);
  assert.equal(sessionScreenApp(id), true);

  await replay.feed(mark("D;0", null) + prompt(null));
  assert.deepEqual(seenBlocks(id), []);
  assert.deepEqual(statusRails(id), []);
  assert.equal(sessionScreenApp(id), false);

  // From here on the shell is the user's: a command is a block as usual.
  await replay.feed(ran(null, "ls", "a\r\n", 0));
  assert.deepEqual(seenBlocks(id).map((b) => [b.entry, b.exit]), [["command", 0]]);
});

test("the 80 newest commands and the 40 newest bare prompts are remembered, no more", async (t) => {
  const replay = await open(t, RECORDING_KEY);
  const id = replay.sessionId;
  await replay.feed(prompt(RECORDING_KEY));
  for (let i = 0; i < 85; i++) await replay.feed(ran(RECORDING_KEY, `echo ${i}`, `${i}\r\n`, 0));
  const kept = seenBlocks(id);
  assert.equal(kept.length, 80);
  assert.equal(kept[0].label, "echo 5");
  assert.equal(kept[79].label, "echo 84");

  // Enter on an empty prompt, 45 times.
  for (let i = 0; i < 45; i++) await replay.feed("\r\n" + prompt(RECORDING_KEY));
  const after = seenBlocks(id);
  assert.equal(after.filter((b) => b.entry === "promptOnly").length, 40);
  assert.equal(after.filter((b) => b.entry === "command").length, 80);
});

test("a prompt is as tall as the prompts before it; what the shell prints above it stays", async (t) => {
  const K = RECORDING_KEY;
  const drawn = (shell: string, lines: string): string =>
    mark(`A;v=2;sh=${shell}`, K) + lines + mark("B", K);
  const enter = "\r\n" + mark("C;cmdline_url=true", K) + mark("D;0", K);
  const live = (id: string) => replacedRows(id).at(-1);

  // zsh's hook runs last before a prompt, so its first prompt is whole.
  const zsh = await open(t, K);
  await zsh.feed(drawn("zsh", "~/proj\r\n$ "));
  assert.deepEqual(live(zsh.sessionId), ["live", 0, 1]);
  // Two lines from then on; a third one above them is not the prompt.
  await zsh.feed("true" + enter + drawn("zsh", "You have mail\r\n~/proj\r\n$ "));
  assert.deepEqual(live(zsh.sessionId), ["live", 3, 4]);

  // bash runs the user's own commands between its hook and the prompt: of
  // its first prompt only the last line is sure.
  const bash = await open(t, K);
  await bash.feed(drawn("bash", "~/proj\r\n$ "));
  assert.deepEqual(live(bash.sessionId), ["live", 1, 1]);
  await bash.feed("true" + enter + drawn("bash", "~/proj\r\n$ "));
  assert.deepEqual(live(bash.sessionId), ["live", 2, 3]);
  await bash.feed("true" + enter + drawn("bash", "[1]+  Done   sleep 1\r\n~/proj\r\n$ "));
  assert.deepEqual(live(bash.sessionId), ["live", 5, 6]);

  // Another shell's prompt, started at this one: what it is like is not known
  // from the prompts before it.
  const inner = await open(t, K);
  await inner.feed(drawn("zsh", "~/proj\r\n$ "));
  await inner.feed("bash\r\n" + mark("C;cmdline_url=bash", K));
  await inner.feed(drawn("bash", "direnv: loading\r\nbash$ "));
  assert.deepEqual(live(inner.sessionId), ["live", 3, 3]);

  // More rows than a prompt is believed to take: only its last line is sure.
  const tall = await open(t, K);
  await tall.feed(drawn("zsh", "x\r\n".repeat(9) + "$ "));
  assert.deepEqual(replacedRows(tall.sessionId), [["live", 9, 9]]);

  // Drawn again on a cleared screen, in one line this time: what scrolled out
  // above the screen is not a part of it.
  const cleared = await open(t, K);
  await cleared.feed(drawn("zsh", "~/proj\r\n$ ") + "true\r\n" + mark("C;cmdline_url=true", K));
  await cleared.feed("a line\r\n".repeat(40) + mark("D;0", K) + drawn("zsh", "~/proj\r\n$ "));
  const top = cleared.terminal.buffer.normal.baseY;
  assert.ok(top > 0);
  await cleared.feed("\x1b[H\x1b[2J$ " + mark("B", K));
  assert.deepEqual(live(cleared.sessionId), ["live", top, top]);

  // A prompt that stays taller (another theme) is whole after five of them.
  for (let i = 0; i < 4; i++) await bash.feed("true" + enter + drawn("bash", "\r\n~/proj\r\n$ "));
  assert.deepEqual(live(bash.sessionId), ["live", 17, 18]);
  await bash.feed("true" + enter + drawn("bash", "\r\n~/proj\r\n$ "));
  assert.deepEqual(live(bash.sessionId), ["live", 19, 21]);
});

test("a prompt does not start above the end of the command before it, wherever its mark came to stand", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  // The view was opened while a command ran. The mark of the next prompt
  // arrives with the cursor at the top of the screen; the prompt is drawn
  // where the output ended.
  await replay.feed("an older line\r\n" + started(K, "echo hi") + "hi\r\n" + mark("D;0", K));
  await replay.feed("\x1b[H" + mark("A;v=2;sh=zsh", K) + "\x1b[4;1H$ " + mark("B", K));
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 3, 3]]);
});

test("what the shell prints above a prompt is not under the next command's status (session that cannot prove its marks)", async (t) => {
  const replay = await open(t, null);
  const id = replay.sessionId;
  const ask = (above: string) => mark("A", null) + mark("B", null) + above + "~/proj\r\n$ ";
  await replay.feed(ask(""));
  await replay.feed(started(null, "sleep 1 &") + mark("D;0", null) + ask("[1]+  Done   sleep 1\r\n"));
  await replay.feed(started(null, "false") + mark("D;1", null) + ask(""));
  // Both lines of each prompt, and not the line above the second one.
  assert.deepEqual(statusRails(id), [["ok", 0, 1], ["failed", 3, 4]]);
});

/** `seq 1 40`: the rows that arrive before its end mark, and those behind. */
const burst = (late: number, inLine = 0): [string, string] => {
  const rows = Array.from({ length: 40 }, (_, i) => `row ${i + 1}\r\n`);
  const all = rows.join("");
  const at = rows.slice(0, 40 - late).join("").length + inLine;
  return [all.slice(0, at), all.slice(at)];
};
const ALL_ROWS = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`);

// Inside tmux a mark can arrive before the text that tmux read with it.
for (const [how, late, inLine, kept] of [
  ["more rows than a prompt takes", 24, 0, 40],
  ["the rest of a line and two rows", 3, 4, 40],
  ["whole rows, as few as a prompt takes", 3, 0, 37],
] as const) {
  test(`output that arrives behind its own end is never under the next command's status: ${how}`, async (t) => {
    const [before, behind] = burst(late, inLine);
    // In one piece, and cut within the second of the late rows.
    for (const cut of [0, behind.indexOf("\n") + 4]) {
      const replay = await open(t, null);
      const id = replay.sessionId;
      await replay.feed(prompt(null));
      await replay.feed(started(null, "seq 1 40") + before);
      await replay.feed(mark("D;0", null) + mark("A", null) + mark("B", null) + behind.slice(0, cut));
      await replay.feed(behind.slice(cut) + "$ ");
      await replay.feed(started(null, "false") + mark("D;1", null) + prompt(null));
      // It is the rest of the output where it cannot be anything else; a few
      // whole rows can be what the shell prints above a prompt.
      assert.deepEqual(commands(id).map((b) => b.outputText), [ALL_ROWS.slice(0, kept).join("\n"), ""]);
      assert.deepEqual(commands(id).map((b) => b.endLine), [kept, 41]);
      assert.deepEqual(statusRails(id), [["ok", 0, kept], ["failed", 41, 41]]);
    }
  });
}

test("a line typed ahead of the prompt does not bring the output before it under its status", async (t) => {
  const replay = await open(t, null);
  const [before, behind] = burst(24);
  await replay.feed(prompt(null) + started(null, "seq 1 40") + before);
  // The prompt and the line come in one piece: the prompt was never seen alone.
  await replay.feed(mark("D;0", null) + mark("A", null) + mark("B", null) + behind + "$ " + started(null, "false"));
  await replay.feed(mark("D;1", null) + prompt(null));
  assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, 40], ["failed", 41, 41]]);
});

// The lines of a paste are echoed right behind the prompt they waited for.
for (const [how, ps] of [["one line", "$ "], ["two lines", "~/proj\r\n$ "]] as const) {
  test(`a command of many lines that was typed ahead begins at its prompt of ${how}`, async (t) => {
    const replay = await open(t, null);
    const id = replay.sessionId;
    replay.terminal.resize(80, 50);
    const ask = mark("A", null) + mark("B", null) + ps;
    const end = mark("D;0", null) + ask;
    await replay.feed(ask);
    // Line by line.
    await replay.feed(started(null, "true") + end + "for i in 1 2; do\r\n> ");
    await replay.feed("echo $i\r\n> ");
    await replay.feed(started(null, "done") + "1\r\n2\r\n");
    // In one piece, and more lines than a prompt takes.
    const lines = "> line\r\n".repeat(12);
    await replay.feed(end + "cat <<E\r\n" + lines + started(null, "> E") + "line\r\n".repeat(12) + end);
    const h = ps.split("\n").length;
    assert.deepEqual(statusRails(id), [["ok", 0, h - 1], ["ok", h, 2 * h + 3], ["ok", 2 * h + 4, 3 * h + 28]]);
    assert.deepEqual(commands(id).map((b) => b.outputText), ["", "1\n2", "line\n".repeat(12).trimEnd()]);
  });
}

test("a command of many lines begins at its prompt whose sign is not a known one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const replay = await open(t, null);
  const id = replay.sessionId;
  replay.terminal.resize(80, 50);
  const ask = mark("A", null) + mark("B", null) + "λ ";
  const end = mark("D;0", null) + ask;
  await replay.feed(ask);
  // Typed ahead, no more lines than a prompt can take.
  const loop = "for i in 1 2; do\r\n> echo $i\r\n" + started(null, "> done") + "1\r\n2\r\n";
  await replay.feed(started(null, "true") + end + loop + end);
  // Pasted when the prompt has been there for a while.
  t.mock.timers.tick(1_000);
  await replay.feed("cat <<E\r\n" + "> line\r\n".repeat(12) + started(null, "> E") + "line\r\n".repeat(12) + end);
  assert.deepEqual(statusRails(id), [["ok", 0, 0], ["ok", 1, 5], ["ok", 6, 31]]);
});

test("an end of prompt that arrives at the start of a row is looked at again", async (t) => {
  const K = RECORDING_KEY;
  const ask = mark("A;v=2;sh=zsh", K);
  const type = (replay: MarkedReplay, text: string): Promise<void> => {
    noteUserInput(replay.sessionId);
    return replay.feed(text);
  };
  const live = (id: string) => replacedRows(id).filter(([what]) => what === "live");

  // It came behind the last rows of a burst and ahead of the prompt.
  for (const [late, inLine, kept] of [[24, 0, 40], [3, 4, 40], [3, 0, 37]]) {
    const [before, behind] = burst(late, inLine);
    const replay = await open(t, K);
    await replay.feed(ask + "$ " + mark("B", K));
    await type(replay, started(K, "seq 1 40") + before);
    await replay.feed(mark("D;0", K) + ask + behind);
    await replay.feed(mark("B", K) + "$ ");
    assert.deepEqual(live(replay.sessionId), [["live", 41, 41]]);
    await type(replay, "false");
    assert.equal(readActiveShellInputLine(replay.sessionId), "false");
    await type(replay, "\r\n" + mark("C;cmdline_url=false", K) + mark("D;1", K) + ask + "$ " + mark("B", K));
    assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 41, 41], ["live", 42, 42]]);
    assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, kept], ["failed", 41, 41]]);
    assert.deepEqual(commands(replay.sessionId).map((b) => b.outputText), [ALL_ROWS.slice(0, kept).join("\n"), ""]);
  }

  // A prompt that ends with a line break: the mark stands where it belongs.
  const below = await open(t, K);
  await below.feed(ask + "~/proj\r\n" + mark("B", K));
  await type(below, "ls");
  assert.deepEqual(live(below.sessionId), [["live", 0, 1]]);
  assert.equal(readActiveShellInputLine(below.sessionId), "ls");
  await below.feed("\x1b[H\x1b[2J~/proj\r\n" + mark("B", K) + "ls");
  assert.deepEqual(live(below.sessionId), [["live", 0, 1]]);
  assert.equal(readActiveShellInputLine(below.sessionId), "ls");

  // Typed ahead: nothing tells where the prompt ends and the line starts.
  const ahead = await open(t, K);
  await ahead.feed(ask + "$ " + mark("B", K));
  await type(ahead, started(K, "sleep 1"));
  await type(ahead, "");
  await ahead.feed(mark("D;0", K) + ask + "a notice\r\n");
  await ahead.feed(mark("B", K) + "$ ls");
  assert.deepEqual(live(ahead.sessionId), []);
});

test("where the end of a prompt is announced ahead of it, what is printed at the prompt later is not a part of it", async (t) => {
  const K = RECORDING_KEY;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const replay = await open(t, K);
  const id = replay.sessionId;
  const ask = mark("A;v=2;sh=zsh", K) + mark("B", K) + "$ ";
  await replay.feed(ask);
  noteUserInput(id);
  await replay.feed(started(K, "( sleep 1; printf 'loading ' ) &") + mark("D;0", K) + ask);
  t.mock.timers.tick(1_000);
  await replay.feed("loading ");
  // The row is replaced by the box, so the box has to show it.
  assert.deepEqual(replacedRows(id).at(-1), ["live", 1, 1]);
  assert.equal(readActiveShellInputLine(id), "loading ");
});

test("where the end of a prompt is announced ahead of it, a prompt drawn again hides nothing of what is typed", async (t) => {
  const K = RECORDING_KEY;
  const end = mark("B", K);
  const ask = mark("A;v=2;sh=zsh", K) + end + "$ ";
  const replay = await open(t, K);
  const id = replay.sessionId;
  const type = (text: string): Promise<void> => {
    noteUserInput(id);
    return replay.feed(text);
  };
  await replay.feed(ask);
  await type(started(K, "true") + mark("D;0", K) + ask);
  await type("echo hi");
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 1, 1]]);

  // In its place: the mark stands behind the line typed so far.
  await replay.feed(end + "\r\x1b[K$ echo hi");
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 1, 1]]);
  assert.equal(readActiveShellInputLine(id), "echo hi");
  await type(" you");
  assert.equal(readActiveShellInputLine(id), "echo hi you");

  // On a cleared screen: the mark stands where the prompt was.
  await replay.feed(end + "\x1b[H\x1b[2J$ echo hi you");
  assert.deepEqual(replacedRows(id), [["live", 0, 0]]);
  assert.equal(readActiveShellInputLine(id), "echo hi you");

  // With another text: the row is not the prompt that is known, so it stays.
  await replay.feed(end + "\r\x1b[K[N] $ echo hi you");
  assert.deepEqual(replacedRows(id), []);
  await type("\r\n" + mark("C;cmdline_url=echo%20hi%20you", K) + "hi you\r\n" + mark("D;0", K) + ask);
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 2, 2]]);
});

test("a command start that arrives on the typed row, or before the line is there, leaves that row to the prompt", async (t) => {
  const K = RECORDING_KEY;
  const ask = mark("A;v=2;sh=zsh", K) + "~/proj\r\n$ " + mark("B", K);
  const start = mark("C;cmdline_url=echo%20hi", K);
  const rest = "hi\r\n" + mark("D;0", K) + ask;
  for (const [how, line] of [
    ["where the shell sends it", "echo hi\r\n" + start + rest],
    ["behind the line", "echo hi" + start + "\r\n" + rest],
    ["in the middle of the line", "ech" + start + "o hi\r\n" + rest],
    ["ahead of the line", start + "echo hi\r\n" + rest],
  ]) {
    const replay = await open(t, K);
    await replay.feed(ask + line);
    const block = commands(replay.sessionId)[0];
    assert.deepEqual([block.commandText, block.outputText], ["echo hi", "hi"], how);
    assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 1], ["live", 3, 4]], how);
    assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, 2]], how);
  }
});

test("a command that starts with no prompt before it is believed only with the shell's report", async (t) => {
  // The view was opened while the shell was at its prompt already.
  const legacy = await open(t, null);
  await legacy.feed(started(null, "vim x"));
  assert.deepEqual(commands(legacy.sessionId).map((b) => [b.verified, b.commandText, b.status]), [[false, "", "running"]]);
  const keyed = await open(t, RECORDING_KEY);
  await keyed.feed(started(RECORDING_KEY, "vim x"));
  assert.deepEqual(commands(keyed.sessionId).map((b) => [b.verified, b.commandText, b.status]), [[true, "vim x", "running"]]);
  // Its prompt was not seen: no row is replaced.
  for (const { sessionId } of [legacy, keyed]) assert.deepEqual(replacedRows(sessionId), []);
});

test("a command is inserted only at a prompt the shell opened as version 2 or later", async (t) => {
  const key = RECORDING_KEY;
  const replay = await open(t, key);
  const id = replay.sessionId;
  const inserted: string[] = [];
  setBlockRerunHandler(id, (command) => inserted.push(command));
  await replay.feed(prompt(key));
  await replay.feed(ran(key, "echo hi", "hi\r\n", 0));
  const first = commands(id)[0];
  assert.equal(first.commandText, "echo hi");
  assert.equal(first.rerunBlocked, null);
  assert.equal(lastBlockCommand(id), "echo hi");

  // The next prompt carries the key but an older version: what is run at it
  // is not labelled or replaced, and nothing is inserted while it is open.
  const olderPrompt = mark("A;v=1;sh=zsh", key) + "$ " + mark("B", key);
  await replay.feed(started(key, "echo there") + "there\r\n" + mark("D;0", key) + olderPrompt);
  await replay.feed(started(key, "echo more") + "more\r\n" + mark("D;0", key) + olderPrompt);
  const [one, two, three] = commands(id);
  assert.deepEqual(
    [one, two, three].map((b) => [b.verified, b.commandText]),
    [
      [true, "echo hi"],
      [true, "echo there"],
      [false, ""],
    ],
  );
  assert.deepEqual(replacedRows(id).map(([what]) => what), ["header", "header"]);
  assert.equal(one.rerunBlocked, "The shell is not at a prompt.");
  assert.equal(rerunBlock(id, one.id), false);
  assert.equal(lastBlockCommand(id), undefined);
  assert.deepEqual(inserted, []);
});
