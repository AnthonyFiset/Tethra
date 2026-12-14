// The pure parts of the block model (../blockModel.ts), on rows a real shell
// drew: each grid is a recorded session played into a real terminal.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  blankFrom,
  blockTools,
  cachedGrid,
  copiedText,
  drawingAt,
  drawingsOf,
  endOfLines,
  exitTag,
  flowMatch,
  formatBlockTime,
  gridOf,
  headerMeta,
  headerPath,
  headerText,
  metaSize,
  joinOutput,
  labelOf,
  placeBanner,
  placeCommand,
  planChrome,
  printAfter,
  printOf,
  regionText,
  restOfRegion,
  rightPromptAt,
  rowAfterText,
  rowAtText,
  rowEnd,
  runningFor,
  screenInput,
  showsTheRest,
  statusText,
  toolsInHeader,
  toolsPlace,
  topOfLines,
  typedLine,
  untilNextSecond,
  verifyRegion,
  type BlockDrawing,
  type ChromeView,
  type GridReader,
  type RightPrompt,
} from "../blockModel";
import type { BlockChromeEntry, BlockChromeSnapshot } from "../blocks";
import { createTerminal, disposeTerminal } from "../registry";
import { SHELL_RECORDINGS } from "./blockRecordingsShell";
import { openMarkedReplay } from "./blockReplay";

let sessions = 0;

/** The screen at the end of a recording. */
async function gridAfter(t: TestContext, name: string): Promise<GridReader> {
  const replay = await openMarkedReplay(SHELL_RECORDINGS[name], `model-${++sessions}`);
  t.after(() => replay.close());
  await replay.play();
  return gridOf(replay.terminal);
}

const place = (
  grid: GridReader,
  input: {
    a: number; b?: [number, number]; c?: number; text?: string; aCol?: number;
    prompt?: string[]; right?: RightPrompt | null; cut?: boolean;
  },
) =>
  placeCommand(grid, {
    aRow: input.a,
    aCol: input.aCol ?? 0,
    b: input.b ? { row: input.b[0], col: input.b[1] } : null,
    cRow: input.c ?? null,
    lastRow: grid.rowCount - 1,
    prompt: input.prompt,
    right: input.right,
    text: input.text ?? null,
    cut: input.cut,
  });

test("the shell's text is found after the end of the prompt, over hard breaks, continuation prompts and a right prompt", async (t) => {
  const wrapped = await gridAfter(t, "z02_wrapped");
  const long = SHELL_RECORDINGS.z02_wrapped.steps[1][0];
  assert.equal(wrapped.isWrapped(1), false, "zle broke the line itself");
  assert.equal(flowMatch(wrapped, 0, 15, 1, long, null), 1);
  assert.deepEqual(place(wrapped, { a: 0, b: [0, 15], c: 2, text: long }), {
    label: long, source: "shell", end: 1, rule: "shell", disagrees: false,
  });

  const loop = await gridAfter(t, "z04_multiline");
  assert.equal(loop.rowText(1), "for> echo $i");
  assert.equal(place(loop, { a: 0, b: [0, 15], c: 3, text: "for i in 1 2 3; do\necho $i\ndone" }).end, 2);
  // bash reports the same loop on one line, joined with `; `.
  const bashLoop = await gridAfter(t, "b04_multiline");
  assert.equal(place(bashLoop, { a: 0, b: [0, 16], c: 3, text: "for i in 1 2 3; do echo $i; done" }).end, 2);

  const right = await gridAfter(t, "z12_rprompt");
  assert.ok(right.rowText(0).endsWith("[right]"));
  assert.deepEqual(place(right, { a: 0, b: [0, 15], c: 1, text: "echo rp" }), {
    label: "echo rp", source: "shell", end: 0, rule: "shell", disagrees: false,
  });
  // Another command is not found there.
  assert.equal(flowMatch(right, 0, 15, 0, "echo rpm", null), null);
});

test("bash reports lines joined by a backslash without it", async (t) => {
  const grid = await gridAfter(t, "b15_backslash");
  assert.equal(grid.rowText(0), "rig@box:~/proj$ echo run \\");
  assert.equal(place(grid, { a: 0, b: [0, 16], c: 3, text: "echo run   --name x   image" }).end, 2);
});

test("rows that show more than the prompt and the command are not replaced", () => {
  // A job in the background printed at the prompt, then `echo hi` was typed.
  const at = (rows: string[], over: Partial<Parameters<typeof place>[1]> = {}) =>
    place(gridOfRows([...rows, "hi"]), { a: 0, b: [0, 2], c: rows.length, prompt: ["$"], text: "echo hi", ...over }).end;
  assert.equal(at(["$ echo hi"]), 0);
  assert.equal(at(["$ copied one", "echo hi"]), null);
  // What it printed begins like the command, or ends like its beginning.
  assert.equal(at(["$ e", "echo hi"]), null);
  assert.equal(at(["$ copied one, echo hi"]), null);
  assert.equal(at(["$ echo hi there"]), null);
  // The prompt is not there any more: the command may follow a short one.
  assert.equal(at(["> echo hi"]), 0);
  const loop = ["> for i in 1; do", "> echo $i", "> done"];
  const shorter = { b: [0, 15] as [number, number], prompt: ["rig@rigproj%"], text: "for i in 1; do\necho $i\ndone" };
  assert.equal(at(loop, shorter), 2);
  assert.equal(at(["copied one", "echo hi"]), null);
  assert.equal(at(["a progress bar that takes the row 45% echo hi"]), null);
  // It was never known: whatever precedes the command is taken for it.
  assert.equal(at(["a prompt of some length, with words % echo hi"], { b: undefined, prompt: undefined }), 0);
  // Only a line recalled from the history is echoed on a row of its own.
  assert.equal(at(["$ !e", "echo hi"]), 1);
  assert.equal(at(["> !e", "echo hi"]), 1);
  assert.equal(at(["$ !e", "copied one", "echo hi"]), null);
  assert.equal(at(["$ !e", "echo hi", "copied one"]), null);
});

test("a right prompt is what stands apart from the prompt near the right margin", () => {
  const right = "main 12:01";
  const at = (text: string, end: number): string => text.padEnd(end - right.length) + right;
  const grid = gridOfRows([at("~ $ ", 39), at("~ $ ls", 39), at("~ $ ", 36), "~ $ copied one"]);
  const found = rightPromptAt(grid, 0, 4);
  assert.deepEqual(found, { text: right, fromRight: 11 });
  // Not near the margin, or right at the end of the prompt: something else.
  assert.equal(rightPromptAt(grid, 2, 4), null);
  assert.equal(rightPromptAt(grid, 3, 4), null);
  assert.equal(rightPromptAt(gridOfRows(["~ $ " + "x".repeat(35)]), 0, 4), null);
  // Typed ahead, with or without a space first: not a part of it.
  assert.equal(rightPromptAt(grid, 1, 4), null);
  assert.equal(rightPromptAt(gridOfRows([at("~ $  ls", 39)]), 0, 4), null);
  assert.equal(rightPromptAt(gridOfRows(["~ $  echo one two three four five six"]), 0, 4), null);
  // It is left out of what was typed while it stands there, and only then.
  assert.deepEqual(screenInput(grid, 1, 4, 1, found), { text: "ls", end: 1 });
  const typed = "x".repeat(28) + " " + right.slice(3);
  assert.deepEqual(screenInput(gridOfRows(["~ $ " + typed]), 0, 4, 0, found), { text: typed, end: 0 });
  // A correction: the row below asks, and the label has no right prompt.
  const asked = gridOfRows([at("~ $ gti", 39), "zsh: correct 'gti' to 'git' [nyae]? y", ""]);
  assert.equal(place(asked, { a: 0, b: [0, 4], c: 2, prompt: ["~$"], right: found, text: "git" }).label, "gti");
});

test("the typed line is read from the end of the prompt to its own end", () => {
  const long = "echo " + "x".repeat(30);
  const grid = gridOfRows([`$ ${long}abc`, "def  ", "README  src", "$ cd", "for> do"], []);
  const line = (from: [number, number], cursor: [number, number]) =>
    typedLine(grid, { row: from[0], col: from[1] }, { row: cursor[0], col: cursor[1] }, null);
  // The cursor at its end, after a typed space, and back on its first row.
  assert.equal(line([0, 2], [1, 3]), `${long}abcdef`);
  assert.equal(line([0, 2], [1, 4]), `${long}abcdef `);
  assert.equal(line([0, 2], [0, 5]), `${long}abcdef`);
  // Not on it: below the line, below a line that did not go on, above it.
  assert.equal(line([0, 2], [2, 0]), null);
  assert.equal(line([3, 2], [4, 7]), null);
  assert.equal(line([3, 2], [1, 0]), null);
  assert.equal(line([3, 2], [3, 5]), "cd ");
  // The right prompt is left out; where the cursor is behind it, and where one
  // blank is before it, the same words were typed.
  const right = { text: "main", fromRight: 5 };
  const beside = (text: string, cursor: number) =>
    typedLine(gridOfRows([`$ ${text}`]), { row: 0, col: 2 }, { row: 0, col: cursor }, right);
  assert.equal(beside("ls".padEnd(33) + "main", 4), "ls");
  assert.equal(beside("git  switch".padEnd(33) + "main", 39), "git  switch".padEnd(33) + "main");
  assert.equal(beside("x".repeat(32) + " main", 5), "x".repeat(32) + " main");
});

test("a prompt that fills its row has the command on the next one", () => {
  const prompt = "a prompt that is exactly 40 cells wide $ ";
  assert.equal(prompt.length, 41);
  const grid = gridOfRows([prompt.slice(0, 40), "echo hi", "hi"]);
  assert.deepEqual(
    place(grid, { a: 0, b: [0, 40], c: 2, prompt: ["apromptthatisexactly40cellswide$"], text: "echo hi" }),
    { label: "echo hi", source: "shell", end: 1, rule: "shell", disagrees: false },
  );
});

test("without a usable end of prompt the text is still found on the prompt's rows", async (t) => {
  const grid = await gridAfter(t, "z01_tabdir");
  assert.deepEqual(place(grid, { a: 1, c: 2, text: "echo there" }), {
    label: "echo there", source: "shell", end: 1, rule: "prefix", disagrees: false,
  });
  // An end of prompt left over on the row the command started on (a prompt
  // redrawn in fewer rows) is not used.
  const transient = await gridAfter(t, "z19_transient");
  assert.equal(transient.rowText(0), "❯ echo transient");
  assert.deepEqual(place(transient, { a: 0, b: [1, 2], c: 1, text: "echo transient" }), {
    label: "echo transient", source: "shell", end: 0, rule: "prefix", disagrees: false,
  });
});

test("a history expansion echoed below the prompt takes every row up to the command's start", async (t) => {
  for (const [name, col] of [["z07_bangbang", 15], ["b08_bangbang", 16]] as const) {
    const grid = await gridAfter(t, name);
    assert.equal(grid.rowText(2).endsWith("!!"), true);
    assert.equal(grid.rowText(3), "echo hi");
    assert.deepEqual(place(grid, { a: 2, b: [2, col], c: 4, text: "echo hi" }), {
      label: "echo hi", source: "shellRelocated", end: 3, rule: "relocated", disagrees: false,
    });
  }
});

test("a corrected line is labelled with what was typed; other text on the rows never becomes a label", async (t) => {
  const grid = await gridAfter(t, "z20_correct");
  assert.deepEqual(place(grid, { a: 0, b: [0, 15], c: 2, text: "git status -sb" }), {
    label: "gti status -sb", source: "screen", end: 0, rule: "screen", disagrees: true,
  });
  // With no text from the shell the rows are all there is.
  assert.deepEqual(place(grid, { a: 0, b: [0, 15], c: 2 }), {
    label: "gti status -sb", source: "screen", end: 0, rule: "screen", disagrees: false,
  });
  assert.deepEqual(screenInput(grid, 5, 15, 5), { text: "echo done", end: 5 });
  // The same rows without zsh's question below them.
  const rows = gridOfRows(["$ gti status", "git status", ""]);
  assert.deepEqual(place(rows, { a: 0, b: [0, 2], c: 2, text: "git status" }), {
    label: "git status", source: "shell", end: null, rule: "none", disagrees: true,
  });
});

test("nothing is placed where the prompt starts in the middle of a row, or where no position is known", async (t) => {
  const grid = await gridAfter(t, "b05_partial");
  assert.equal(grid.rowText(1), "foorig@box:~/proj$ echo next");
  assert.deepEqual(place(grid, { a: 1, aCol: 3, b: [1, 19], c: 2, text: "echo next" }), {
    label: "echo next", source: "shell", end: null, rule: "none", disagrees: false,
  });
  assert.equal(place(grid, { a: 3, text: "nothing like it" }).end, null);
  assert.deepEqual(place(grid, { a: 3 }), {
    label: "", source: "none", end: null, rule: "none", disagrees: false,
  });
});

test("a report of part of the line takes only rows it explains; one cut at its limit takes the whole line", async (t) => {
  const heredoc = await gridAfter(t, "b12_heredoc");
  // The two rows below were typed too, and the report does not have them.
  assert.equal(place(heredoc, { a: 0, b: [0, 16], c: 3, text: "cat <<EOF" }).end, 0);
  const space = await gridAfter(t, "b16_space");
  assert.equal(space.rowText(0), "rig@box:~/proj$  echo a; echo b");
  assert.equal(place(space, { a: 0, b: [0, 16], c: 1, text: "echo a" }).end, null);
  const wrapped = await gridAfter(t, "z02_wrapped");
  const long = SHELL_RECORDINGS.z02_wrapped.steps[1][0];
  assert.equal(place(wrapped, { a: 0, b: [0, 15], c: 2, text: long.slice(0, 40) }).end, null);
  assert.equal(place(wrapped, { a: 0, b: [0, 15], c: 2, text: long.slice(0, 40), cut: true }).end, 1);
  // Reported after it ran: row 1 is its output.
  const late = await gridAfter(t, "b02_subshell");
  assert.equal(late.rowText(1), "sub");
  assert.equal(place(late, { a: 0, b: [0, 16], c: 2, text: "( cd /tmp; echo sub )" }).end, 0);
});

test("a region is recognised by its text, across a reflow, and not once it reads differently", async (t) => {
  const replay = await openMarkedReplay(SHELL_RECORDINGS.z13_twoline, `model-${++sessions}`);
  t.after(() => replay.close());
  await replay.play();
  const grid = gridOf(replay.terminal);
  const region = regionText(grid, 0, 1);
  assert.deepEqual(region, ["~/projmain", "❯echotwo-line"]);
  assert.equal(verifyRegion(grid, 0, region), 1);
  assert.equal(verifyRegion(grid, 3, region), null);
  // The prompt alone, with whatever is typed after it.
  assert.equal(verifyRegion(grid, 3, ["~/projmain", "❯"], true), 4);
  assert.equal(verifyRegion(grid, 3, ["~/projmain", "❯"]), null);

  // Narrow the terminal: the rows wrap, the text is the same.
  replay.terminal.resize(8, 30);
  await replay.feed("");
  const narrow = gridOf(replay.terminal);
  const start = [...Array(narrow.rowCount).keys()].find((row) => narrow.rowText(row) === "~/proj m");
  assert.ok(start !== undefined);
  assert.equal(narrow.isWrapped(start + 1), true);
  assert.equal(verifyRegion(narrow, start, region), start + 3);
});

test("a prompt drawn again has as many lines as it had, none above what was there before it", () => {
  const rows = ["out", "~/proj main", "❯ ls", "a  b", "~/proj main", "❯ "];
  const grid = gridOfRows(rows);
  assert.equal(topOfLines(grid, 5, 2, 0), 4);
  assert.equal(topOfLines(grid, 2, 2, 0), 1);
  // It has one line now, on the row the old one started on: the row above is
  // output.
  assert.equal(topOfLines(grid, 4, 2, 4), 4);
  // Rows the terminal wrapped are one line of it.
  const wrapped = gridOfRows(["out", "a rather long dire", "ctory", "❯ "], [2]);
  assert.equal(topOfLines(wrapped, 3, 2, 0), 1);
});

test("output is read as lines of text", async (t) => {
  const wrapped = await gridAfter(t, "z02_wrapped");
  assert.equal(wrapped.isWrapped(3), true);
  assert.equal(joinOutput(wrapped, { from: 2, endRow: 4, endCol: 0 }).split("\n").length, 1);
  const partial = await gridAfter(t, "z10_partial");
  assert.ok(partial.rowText(1).startsWith("foo%"));
  assert.equal(joinOutput(partial, { from: 1, endRow: 2, endCol: 0 }), "foo");
  // Such a sign is zsh's only where the command has ended.
  assert.equal(joinOutput(partial, { from: 1, endRow: 2, endCol: 0 }, false), "foo%");
  const bash = await gridAfter(t, "b05_partial");
  assert.equal(joinOutput(bash, { from: 1, endRow: 1, endCol: 3 }), "foo");
  assert.equal(joinOutput(bash, { from: 1, endRow: 1, endCol: 0 }), "");
});

// The drawing plan, on a made-up grid: three blocks and a live prompt.
function gridOfRows(rows: string[], wrapped: number[] = []): GridReader {
  return {
    cols: 40,
    rowCount: rows.length,
    rowText: (row, fromCol = 0, trimRight = true, endCol) => {
      const text = (rows[row] ?? "").padEnd(40).slice(fromCol, endCol);
      return trimRight ? text.trimEnd() : text;
    },
    isWrapped: (row) => wrapped.includes(row),
    isEmpty: (row) => row < rows.length && rows[row].trim() === "",
    cell: (row, col) => ({ chars: rows[row]?.[col] ?? "", inverse: false, bold: false }),
  };
}

function entry(over: Partial<BlockChromeEntry>): BlockChromeEntry {
  return {
    id: "block-1", kind: "ok", entry: "command", status: "ok", running: false, verified: true,
    promptLine: 0, commandLine: 0, endLine: 0, commandText: "ls", source: "shell", incomplete: false,
    coverable: true, regionLogical: null, headLines: 0, startGone: false, rerunBlocked: null, output: "none", exitCode: 0,
    meta: { startedAt: 0 }, lineCount: 1, ...over,
  };
}

const ROWS = ["$ ls", "a b", "$ false", "$ vim x", "~", "$ "];
const BLOCKS: BlockChromeEntry[] = [
  entry({ id: "block-1", promptLine: 0, commandLine: 0, endLine: 1, regionLogical: ["$ls"] }),
  entry({ id: "block-2", promptLine: 2, commandLine: 2, endLine: 2, regionLogical: ["$false"], kind: "failed", status: "failed", exitCode: 1, commandText: "false" }),
  entry({ id: "block-3", promptLine: 3, commandLine: 3, endLine: 4, regionLogical: ["$vimx"], commandText: "vim x" }),
  entry({ id: "active", kind: "active", entry: "live", status: "none", composing: true, promptLine: 5, commandLine: 5, endLine: 5, regionLogical: ["$"], commandText: "" }),
];

function view(rows: string[], cursorRow: number, screenApp = false, wrapped: number[] = []): ChromeView {
  return { viewportStart: 0, viewportEnd: rows.length - 1, screenStart: 0, cursorRow, grid: gridOfRows(rows, wrapped), screenApp };
}

function snapshot(blocks: BlockChromeEntry[], over: Partial<BlockChromeSnapshot> = {}): BlockChromeSnapshot {
  return { sessionId: "plan", blocks, context: {}, uncoverLivePrompt: false, running: false, painted: false, ...over };
}

test("the plan: one element per verified prompt region, a rail per command", () => {
  assert.deepEqual(planChrome(view(ROWS, 5), snapshot(BLOCKS)), [
    { blockId: "block-1", firstRow: 0, start: 0, cover: { kind: "header", firstRow: 0, lastRow: 0 }, rail: { firstRow: 0, lastRow: 1 } },
    { blockId: "block-2", firstRow: 2, start: 2, cover: { kind: "header", firstRow: 2, lastRow: 2 }, rail: { firstRow: 2, lastRow: 2 } },
    { blockId: "block-3", firstRow: 3, start: 3, cover: { kind: "header", firstRow: 3, lastRow: 3 }, rail: { firstRow: 3, lastRow: 4 } },
    { blockId: "active", firstRow: 5, start: 5, cover: { kind: "live", firstRow: 5, lastRow: 5 }, rail: null },
  ]);
});

test("the plan: nothing once a full-screen program owns the session", () => {
  assert.deepEqual(planChrome(view(ROWS, 5, true), snapshot(BLOCKS)), []);
});

test("the plan: an unverified block is never replaced, a verified one only while its rows read as they did", () => {
  for (const coverable of [false, true]) {
    const unverified = BLOCKS.map((b) => ({ ...b, verified: false, coverable }));
    assert.deepEqual(
      planChrome(view(ROWS, 5), snapshot(unverified)).map((p) => p.cover),
      [null, null, null],
    );
  }
  // Row 2 was drawn over.
  const changed = [...ROWS];
  changed[2] = "$ true";
  assert.deepEqual(
    planChrome(view(changed, 5), snapshot(BLOCKS)).map((p) => p.blockId),
    ["block-1", "block-3", "active"],
  );
  // The live prompt is not covered when the box cannot mirror it.
  assert.deepEqual(
    planChrome(view(ROWS, 5), snapshot(BLOCKS, { uncoverLivePrompt: true })).map((p) => p.blockId),
    ["block-1", "block-2", "block-3"],
  );
});

test("the plan: the cursor row is the live prompt's; an older block on rows a newer one took gets nothing", () => {
  // The cursor sits on a finished block's row (a program moved it there).
  const onBlock = planChrome(view(ROWS, 2), snapshot(BLOCKS.slice(0, 3)));
  assert.deepEqual(onBlock.map((p) => [p.blockId, p.cover?.firstRow ?? null]), [
    ["block-1", 0],
    ["block-3", 3],
  ]);
  // After a clear the newest block starts on the first row again: the older
  // ones still point at rows below it.
  const stale = [
    entry({ id: "old-1", promptLine: 0, commandLine: 0, endLine: 1, regionLogical: ["$ls"] }),
    entry({ id: "old-2", promptLine: 2, commandLine: 2, endLine: 2, regionLogical: ["$false"] }),
    entry({ id: "new", promptLine: 0, commandLine: 0, endLine: 1, regionLogical: ["$ls"] }),
  ];
  assert.deepEqual(
    planChrome(view(ROWS, 5), snapshot(stale)).map((p) => p.blockId),
    ["new"],
  );
});

test("the plan: while a command runs its rail stays beside its own prompt rows", () => {
  const running = [
    BLOCKS[0],
    entry({ id: "block-2", kind: "active", status: "running", running: true, promptLine: 2, commandLine: 2, endLine: 5, regionLogical: ["$false"], exitCode: null }),
  ];
  assert.deepEqual(planChrome(view(ROWS, 5), snapshot(running, { running: true })), [
    { blockId: "block-1", firstRow: 0, start: 0, cover: { kind: "header", firstRow: 0, lastRow: 0 }, rail: { firstRow: 0, lastRow: 1 } },
    { blockId: "block-2", firstRow: 2, start: 2, cover: { kind: "header", firstRow: 2, lastRow: 2 }, rail: { firstRow: 2, lastRow: 2 } },
  ]);
});

test("where a typed line of several lines ends", () => {
  const ends = (rows: string[], text: string, right: RightPrompt | null = null, wrapped: number[] = []) =>
    endOfLines(gridOfRows(rows, wrapped), { row: 0, col: 2 }, text, right);
  const loop = ["$ for a in 1 2; do", "    echo $a", "done", "", ""];
  assert.equal(ends(loop, "for a in 1 2; do\n\techo $a\ndone"), 2);
  // Lines with nothing on them yet, behind it, before it and alone.
  assert.equal(ends(loop, "for a in 1 2; do\n\techo $a\ndone\n  \n"), 4);
  assert.equal(ends(["$ ", "", "ls -l", ""], "\n\nls -l\n"), 3);
  assert.equal(ends(["$ ", ""], "\n"), 1);
  // A line that goes on over two rows, and what the shell suggests behind it.
  const long = "x".repeat(50);
  assert.equal(ends([`$ ${long.slice(38)}`, "ls"], `${long}\nls`), null);
  assert.equal(ends([`$ ${long.slice(0, 38)}`, long.slice(38), "ls -l"], `${long}\nls`, null, [1]), 2);
  // Another line than the one on the screen, and one that is drawn in part.
  assert.equal(ends(loop, "for a in 1 2; do\n\techo $b\ndone"), null);
  assert.equal(ends(["$ ls", "ls -l"], "\nls -l"), null);
  assert.equal(ends(["$ for a in 1 2; do", "    echo $a", ""], "for a in 1 2; do\n\techo $a\ndone"), null);
});

test("the plan: nothing is drawn on the cursor's row while a command runs", () => {
  const running = [
    BLOCKS[0],
    entry({ id: "block-2", kind: "active", status: "running", running: true, promptLine: 2, commandLine: 2, endLine: 5, regionLogical: ["$false"], exitCode: null }),
  ];
  // The program moved the cursor back up onto the row its command was typed on.
  assert.deepEqual(
    planChrome(view(ROWS, 2), snapshot(running, { running: true })).map((p) => p.blockId),
    ["block-1"],
  );
});

test("the plan: the live prompt is replaced only while its rows read as the shell drew them", () => {
  // A program left running in the background wrote over the prompt's row.
  const changed = [...ROWS];
  changed[5] = "Password: ";
  assert.deepEqual(
    planChrome(view(changed, 5), snapshot(BLOCKS)).map((p) => p.blockId),
    ["block-1", "block-2", "block-3"],
  );
  // The same on the first row of all.
  const only = entry({ ...BLOCKS[3], promptLine: 0, commandLine: 0, endLine: 0 });
  assert.deepEqual(planChrome(view(["Password: "], 0), snapshot([only])), []);
  assert.equal(planChrome(view(["$ "], 0), snapshot([only])).length, 1);
  // Typed text after the prompt is still the prompt's row.
  const typed = [...ROWS];
  typed[5] = "$ git st";
  assert.deepEqual(planChrome(view(typed, 5), snapshot(BLOCKS)).at(-1), {
    blockId: "active", firstRow: 5, start: 5,
    cover: { kind: "live", firstRow: 5, lastRow: 5 },
    rail: null,
  });
});

test("the plan: below its own rows the live prompt takes only rows the typed line goes on over", () => {
  const typed = [...ROWS.slice(0, 5), "$ a line wider than the term", "inal"];
  assert.deepEqual(planChrome(view(typed, 6, false, [6]), snapshot(BLOCKS)).at(-1), {
    blockId: "active", firstRow: 5, start: 5,
    cover: { kind: "live", firstRow: 5, lastRow: 6 },
    rail: null,
  });
  // A job in the background printed there, and the cursor moved down.
  const printed = [...ROWS.slice(0, 5), "$ ", "copied one", ""];
  for (const cursorRow of [6, 7]) {
    assert.deepEqual(
      planChrome(view(printed, cursorRow), snapshot(BLOCKS)).map((p) => p.blockId),
      ["block-1", "block-2", "block-3"],
    );
  }
});

test("the drawing: what the plan has in view, cut to the screen and counted from its top", () => {
  const brief = (over: Partial<ChromeView>, blocks = BLOCKS) =>
    drawingsOf({ ...view(ROWS, 5), ...over }, snapshot(blocks), 10).map((d) => [
      d.block.id, d.firstRow, d.lastRow, d.cover && [d.cover.kind, d.cover.lastRow], d.rail && d.rail.lastRow, d.room,
    ]);
  assert.deepEqual(brief({}), [
    ["block-1", 0, 1, ["header", 0], 1, 0],
    ["block-2", 2, 2, ["header", 2], 2, 0],
    ["block-3", 3, 4, ["header", 3], 4, 0],
    ["active", 5, 5, ["live", 5], null, 0],
  ]);
  // The first command's own row is above the screen, its output is not; the
  // prompt is below it.
  assert.deepEqual(brief({ viewportStart: 1, viewportEnd: 4 }), [
    ["block-1", 0, 0, null, 0, 0],
    ["block-2", 1, 1, ["header", 1], 1, 0],
    ["block-3", 2, 3, ["header", 2], 3, 0],
  ]);
  // A running command whose rows went by has nothing in view.
  const running = entry({ id: "r", kind: "active", status: "running", running: true, promptLine: 0, commandLine: 0, endLine: 5, regionLogical: ["$ls"] });
  assert.deepEqual(brief({ viewportStart: 2 }, [running]), []);
  assert.deepEqual(brief({}, [running]), [["r", 0, 5, ["header", 0], 0, 0]]);

  // Every row belongs to one block: output to the command above it, and the
  // row on which a prompt follows unfinished output to that prompt.
  for (const endLine of [1, 2]) {
    const drawings = drawingsOf(view(ROWS, 5), snapshot([{ ...BLOCKS[0], endLine }, ...BLOCKS.slice(1)]), 10);
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((row) => drawingAt(drawings, row)?.block.id ?? null), [
      "block-1", "block-1", "block-2", "block-3", "block-3", "active", null,
    ]);
  }
});

test("space between two blocks belongs to each of them by half, and the line stands in the middle of it", () => {
  const command = entry({ id: "block-1", promptLine: 0, commandLine: 0, endLine: 1, regionLogical: ["$ls"] });
  /** The second prompt starts on row `first` with `head` lines of its own, and
   * the live one below its command takes the same. */
  const places = (rows: string[], first: number, head: string[], over: Partial<ChromeView> = {}) => {
    const typed = first + head.length;
    const region = head.map((line) => line.replace(/ /g, ""));
    const next = entry({ id: "block-2", promptLine: first, commandLine: typed, endLine: typed, regionLogical: [...region, "$false"], headLines: head.length });
    return drawingsOf({ ...view(rows, rows.length - 1), ...over }, snapshot([command, next]), 10).map((d) => [
      d.block.id, d.top, d.bottom, d.divided, [d.firstRow, d.row, d.lastRow], d.rail && [d.rail.firstRow, d.rail.lastRow],
    ]);
  };
  const one = ["block-1", 0, 2, false, [0, 0, 1], [0, 1]];
  // No empty row: the line is the edge of the prompt's first row.
  assert.deepEqual(places(["$ ls", "a b", "$ false", ""], 2, []), [one, ["block-2", 2, 3, true, [2, 2, 2], [2, 2]]]);
  assert.deepEqual(places(["$ ls", "a b", "~/p", "$ false", ""], 2, ["~/p"]), [
    one, ["block-2", 2, 4, true, [2, 3, 3], [2, 3]],
  ]);
  // One that the shell left above its prompt.
  const half = ["block-1", 0, 2.5, false, [0, 0, 1], [0, 1]];
  assert.deepEqual(places(["$ ls", "a b", "", "$ false", ""], 3, []), [half, ["block-2", 2.5, 4, true, [3, 3, 3], [3, 3]]]);
  assert.deepEqual(places(["$ ls", "a b", "", "~/p", "$ false", ""], 3, ["~/p"]), [
    half, ["block-2", 2.5, 5, true, [3, 4, 4], [3, 4]],
  ]);
  // One that the prompt starts with looks the same, the rail too.
  assert.deepEqual(places(["$ ls", "a b", "", "~/p", "$ false", ""], 2, ["", "~/p"]), [
    half, ["block-2", 2.5, 5, true, [2, 4, 4], [3, 4]],
  ]);
  // Both: one above the line and one below it.
  assert.deepEqual(places(["$ ls", "a b", "", "", "$ false", ""], 3, [""]), [
    ["block-1", 0, 3, false, [0, 0, 1], [0, 1]], ["block-2", 3, 5, true, [3, 4, 4], [4, 4]],
  ]);
  // Text between the two is neither's.
  assert.deepEqual(places(["$ ls", "a b", "a notice", "$ false", ""], 3, []), [
    ["block-1", 0, 2, false, [0, 0, 1], [0, 1]], ["block-2", 3, 4, true, [3, 3, 3], [3, 3]],
  ]);
  // The space at the top of the screen has nothing above it.
  assert.deepEqual(places(["$ ls", "a b", "", "$ false", ""], 3, [], { viewportStart: 2 }), [
    ["block-2", 0.5, 2, false, [1, 1, 1], [1, 1]],
  ]);
  // A prompt's own rows can be above the screen and its command on it.
  assert.deepEqual(places(["$ ls", "a b", "", "~/p", "$ false", ""], 3, ["~/p"], { viewportStart: 4 }), [
    ["block-2", 0, 1, false, [0, 0, 0], [0, 0]],
  ]);

  // The pointer: the upper half of the empty row is the block above.
  const rows = ["$ ls", "a b", "", "$ false", ""];
  const next = entry({ id: "block-2", promptLine: 3, commandLine: 3, endLine: 3, regionLogical: ["$false"] });
  const drawings = drawingsOf(view(rows, 4), snapshot([command, next]), 10);
  assert.deepEqual([1.9, 2.4, 2.5, 3.9, 4].map((at) => drawingAt(drawings, at)?.block.id ?? null), [
    "block-1", "block-1", "block-2", "block-2", null,
  ]);
});

test("at the foot of the screen nothing stands over a prompt's own rows while its command is below", () => {
  const rows = ["$ ls", "a b", "", "~/p", "$ false", "", "~/p", "$ "];
  const left = { commandLine: 4, endLine: 4, regionLogical: ["", "~/p", "$false"], headLines: 2 };
  const waits = { entry: "live", status: "none", commandText: "", commandLine: 7, endLine: 7 } as const;
  const blocks = [
    entry({ id: "block-1", promptLine: 0, endLine: 1, regionLogical: ["$ls"] }),
    entry({ id: "block-2", promptLine: 2, ...left }),
    entry({ id: "live", promptLine: 5, ...waits, regionLogical: ["", "~/p", "$"], headLines: 2 }),
  ];
  const at = (first: number, last: number, all = blocks) =>
    drawingsOf({ ...view(rows, 7), viewportStart: first, viewportEnd: last }, snapshot(all), 10)
      .filter((d) => d.block.id !== "block-1")
      .map((d) => [d.block.id, d.top, d.divided, d.cover && { kind: d.cover.kind, lastRow: d.cover.lastRow }, d.rail, d.room]);
  // The empty row alone, then the prompt's first text, then the command.
  assert.deepEqual(at(0, 2), [["block-2", 2.5, true, null, null, 0]]);
  assert.deepEqual(at(0, 3), [["block-2", 2.5, true, null, { firstRow: 3, lastRow: 3 }, 0]]);
  assert.deepEqual(at(0, 4), [["block-2", 2.5, true, { kind: "header", lastRow: 4 }, { firstRow: 3, lastRow: 4 }, 0]]);
  // Where the rows stay nothing is written at the end of the empty one either.
  const stays = [entry({ id: "block-2", promptLine: 2, ...left, coverable: false })];
  assert.deepEqual(at(0, 2, stays), [["block-2", 2.5, true, null, null, 0]]);
  // Of the prompt that waits nothing is seen, so no line stands above it.
  assert.deepEqual(at(3, 7).at(-1), ["live", 2.5, false, { kind: "live", lastRow: 4 }, null, 0]);
  for (const last of [5, 6]) {
    assert.deepEqual(at(3, last).at(-1), ["live", 2.5, false, { kind: "live", lastRow: last - 3 }, null, 0]);
  }
});

test("a prompt that was left has a line above it only where a row of it can be read", () => {
  const rows = ["$ ls", "a b", "", "~/p", "$", "", "$", ""];
  const left = (at: number, head: string[]) =>
    entry({ id: `left-${at}`, entry: "promptOnly", status: "none", commandText: "", promptLine: at, commandLine: at + head.length, endLine: at + head.length, regionLogical: [...head, "$"], headLines: head.length });
  const drawings = drawingsOf(view(rows, 7), snapshot([BLOCKS[0], left(3, ["~/p"]), left(6, [])]), 10);
  assert.deepEqual(drawings.map((d) => [d.block.id, d.divided, d.row, d.cover?.kind]), [
    ["block-1", false, 0, "header"], ["left-3", true, 4, "blank"], ["left-6", false, 6, "blank"],
  ]);
  // An empty row that the prompt starts with is nothing to be read either.
  const spaced = ["$ ls", "a b", "", "", "$", ""];
  const one = drawingsOf(view(spaced, 5), snapshot([BLOCKS[0], left(3, [""])]), 10);
  assert.deepEqual(one.map((d) => [d.block.id, d.divided]), [["block-1", false], ["left-3", false]]);
});

test("a row with a bar of colour on it is not empty", async (t) => {
  const { terminal } = createTerminal("model-empty", { onInput: () => {}, onResize: () => {} });
  t.after(() => disposeTerminal("model-empty"));
  const rows = ["text", "\x1b[44m    \x1b[m", "\x1b[7m \x1b[m", "   ", "", "\x1b[4m  \x1b[m", "\x1b[31m \x1b[m"];
  await new Promise<void>((done) => terminal.write(rows.join("\r\n"), done));
  const grid = gridOf(terminal);
  assert.deepEqual(rows.map((_, row) => grid.isEmpty(row)), [false, false, false, true, true, false, true]);
  assert.equal(grid.isEmpty(-1), false);
  assert.equal(grid.isEmpty(terminal.buffer.normal.length), false);
});

/** The blocks of a session whose shell proves nothing: every row stays. */
const RAW = BLOCKS.slice(0, 3).map((b) => ({
  ...b, verified: false, coverable: false, regionLogical: null, commandText: "", source: "none" as const,
}));

test("where the rows stay, the blank end of a command's first row can be written on, once it has ended", async (t) => {
  // Rows of 40 cells, 10 pixels each, one of them left free after the text.
  const rooms = (over: Partial<ChromeView>, blocks = RAW) =>
    drawingsOf({ ...view(ROWS, 5), ...over }, snapshot(blocks), 10).map((d) => [d.block.id, d.firstRow, d.room]);
  assert.deepEqual(rooms({}), [["block-1", 0, 350], ["block-2", 2, 320], ["block-3", 3, 320]]);
  for (const [text, room] of [
    ["$ false # a comment that ends near it", 20],
    ["$ false # a comment that ends at the en", 0],
    ["$ false # a comment that fills the row..", 0],
    // A prompt that begins with an empty line.
    ["", 390],
  ] as const) {
    const rows = [...ROWS];
    rows[2] = text;
    assert.deepEqual(rooms({ grid: gridOfRows(rows) })[1], ["block-2", 2, room], text);
  }
  // Not while it runs, and not on an output row once its own has scrolled away.
  assert.deepEqual(rooms({}, [{ ...RAW[0], running: true, status: "running" }]), [["block-1", 0, 0]]);
  assert.deepEqual(rooms({ viewportStart: 4 }), [["block-3", 0, 0]]);

  const right = await gridAfter(t, "z12_rprompt");
  // Row 0 ends in the right prompt, row 1 is the command's output.
  assert.ok(right.rowText(0).endsWith("[right]"));
  assert.ok(right.cols - blankFrom(right, 0) <= 1);
  assert.equal(right.rowText(1), "rp");
  assert.equal(blankFrom(right, 1), 2);
  // A wide character takes two cells; the second one reads as nothing.
  const wide = await openMarkedReplay(SHELL_RECORDINGS.z24_failed_then_ok, `model-${++sessions}`);
  t.after(() => wide.close());
  await wide.feed("\x1b[2J\x1b[Hab\u{6f22}\r\n");
  assert.equal(blankFrom(gridOf(wide.terminal), 0), 4);
  assert.equal(blankFrom(gridOf(wide.terminal), 1), 0);
});

test("the end of a row says what there is room for: how the command ended, then how long it took, then when", () => {
  const meta = { startedAt: 60_000, endedAt: 65_000 };
  const at = formatBlockTime(65_000);
  const says = (room: number, over: Partial<BlockChromeEntry> = {}, tools = 0, cols = 80, size = 11) => {
    const block = entry({ ...RAW[1], exitCode: 127, meta, ...over });
    const end = rowEnd({ block, top: 0, bottom: 1, divided: false, row: 0, firstRow: 0, lastRow: 0, cut: { above: false, below: false }, cover: null, ownPlace: false, sticky: false, rail: { firstRow: 0, lastRow: 0 }, room }, tools, cols, size);
    return end && [end.status, end.took, end.at].filter((text) => text !== "");
  };
  // From plenty of room to none: the last one goes first, and whole, also
  // where it is shorter than the one before it.
  for (const [over, took] of [
    [{}, "5s"],
    [{ meta: { startedAt: 65_000 - 10_000 * 3_600_000, endedAt: 65_000 } }, "10000h"],
    [{ meta: { startedAt: 65_000 - 10_000 * 3_600_000 - 59 * 60_000, endedAt: 65_000 } }, "10000h 59m"],
  ] as const) {
    const seen: string[] = [];
    for (let room = 400; room >= 0; room--) {
      const now = JSON.stringify(says(room, over));
      if (seen.at(-1) !== now) seen.push(now);
    }
    assert.deepEqual(seen, [
      JSON.stringify(["exit 127", took, at]),
      JSON.stringify(["exit 127", took]),
      JSON.stringify(["exit 127"]),
      "null",
    ]);
  }
  // Buttons take their part of the room.
  assert.deepEqual(says(200), ["exit 127", "5s", at]);
  assert.deepEqual(says(200, {}, 2), ["exit 127", "5s"]);
  // So does larger text.
  assert.deepEqual(says(200, {}, 0, 80, 16), ["exit 127", "5s"]);

  assert.deepEqual(says(400, {}, 0, 39), ["exit 127"], "a narrow terminal");
  assert.equal(says(400, { status: "ok", exitCode: 0 }, 0, 39), null);
  assert.deepEqual(says(400, { status: "ok", exitCode: 0 }), ["5s", at]);
  assert.deepEqual(says(400, { status: "ok", meta: { startedAt: 64_500, endedAt: 65_000 } }), [at]);
  assert.deepEqual(says(400, { status: "unknown", exitCode: null, meta: { startedAt: null, endedAt: 65_000 } }), [at]);
  assert.equal(says(400, { status: "ok", meta: { startedAt: null } }), null);
});

test("the toolbar stands where the pointer or the keyboard is, and stays where it is held", () => {
  const drawings = drawingsOf(view(ROWS, 5), snapshot(BLOCKS), 10);
  const on = (held: string | null, asking: (string | null)[], context: BlockChromeSnapshot["context"] = {}) => {
    const place = toolsPlace(drawings, context, held, asking);
    return place && `${place.drawing.block.id}${place.resting ? " resting" : ""}: ${place.tools.map((tool) => tool.id).join(" ")}`;
  };
  const all = "copyCommand copyOutput rerun more";
  assert.equal(on(null, [null, null]), null);
  assert.equal(on(null, ["block-1", "block-2"]), `block-1: ${all}`);
  assert.equal(on(null, [null, "block-2"]), `block-2: ${all}`);
  assert.equal(on("block-3", ["block-1", "block-2"]), `block-3: ${all}`);
  // It is not given away when its block scrolls out of view.
  assert.equal(on("gone", ["block-1"]), null);
  // The live prompt has nothing to offer. The way to the agent of the session
  // is on the newest command.
  assert.equal(on(null, ["active"]), null);
  const agent = { isAgentSession: true, onJumpToAgent: () => undefined };
  assert.equal(on(null, [null], agent), `block-3 resting: ${all}`);
  assert.equal(on(null, ["active"], agent), `block-3 resting: ${all}`);
  assert.equal(on(null, ["block-1"], agent), `block-1: ${all}`);

  // Where the rows stay it needs a blank end of the first one, and leaves the
  // exit status its place.
  const room = (text: string) => {
    const rows = [...ROWS];
    rows[2] = text;
    const raw = drawingsOf({ ...view(rows, 5) }, snapshot(RAW), 10);
    return toolsPlace(raw, {}, null, ["block-2"])?.tools.map((tool) => tool.id).join(" ") ?? null;
  };
  assert.equal(room("$ false"), "copyOutput more");
  assert.equal(room("$ false # a long comment"), "copyOutput more");
  // Room for the buttons or for the exit status, not for both.
  assert.equal(room("$ false # a much longer comme"), null);
  assert.equal(room("$ false # a comment that fills the row.."), null);

  // What cannot be used says why. A prompt that was left empty has no buttons.
  const running = entry({ running: true, status: "running", rerunBlocked: "Not now." });
  assert.deepEqual(blockTools(running, {}).map((tool) => tool.blocked), [null, "This command has printed nothing yet.", "Not now.", null]);
  assert.deepEqual(blockTools(entry({ entry: "promptOnly", status: "none", commandText: "" }), {}), []);
});

test("the buttons never stand over how a command ended, at any width and size of text", () => {
  const context = {};
  const lefts = new Set<number>();
  for (const [cell, character] of [[7.5, 6.6], [4.8, 4.8]]) {
    for (let cols = 14; cols <= 120; cols++) {
      for (const [commandText, rows] of [["ls", 1], ["ls", 2], ["sleep 1; cargo test --workspace", 2]] as const) {
        const block = entry({
          commandText, status: "failed", kind: "failed", exitCode: 101, output: "some",
          meta: { startedAt: 0, endedAt: 95_000, cwd: "/home/rig/proj" },
        });
        const drawing: BlockDrawing = {
          block, top: 0, bottom: rows, divided: false, firstRow: 0, row: 0, lastRow: rows - 1,
          cut: { above: false, below: false }, cover: { kind: "header", lastRow: rows - 1, rows, above: 0 }, ownPlace: false, sticky: false, rail: null, room: 0,
        };
        const place = toolsPlace([drawing], context, block.id, []);
        assert.equal(place?.tools.length, 4);
        const tools = toolsInHeader(place!, cols, cell, character, 0);
        assert.equal(tools.at(-1)?.id, "more");
        lefts.add(tools.length);
        if (cols >= 40 && cell > 7) assert.equal(tools.length, 4, `${cols} columns`);
        // From the right: the times, where it ran, the exit status.
        const { meta, ownRow, afterTools } = headerText(block, rows, cols, 0);
        const width = cols * cell;
        const toolsFrom = width - afterTools * character - tools.length * 24;
        const status = meta.status === "" ? 0 : 12 * character;
        const inPlace = Math.max(18, meta.cwd.length + 2);
        const beside = (meta.at === "" ? 0 : 19) + (meta.cwd === "" ? 0 : inPlace);
        const statusFrom = ownRow ? 0 : width - beside * character - status;
        const apart = toolsFrom >= statusFrom + status || toolsFrom + tools.length * 24 <= statusFrom + 0.01;
        assert.ok(apart || tools.length === 1, `${cols} columns, ${rows} rows, ${commandText}`);
      }
    }
  }
  assert.ok(lefts.size > 1);
});

test("the banner stands under the text, moves up over blank rows only, and else reaches below the terminal", () => {
  // Rows of 20 px from the top; the screen is 400 px high.
  const at = (first: number, last: number, blankFrom: number, height = 400) =>
    placeBanner(first, last, (row) => (row + 1) * 20, (row) => row >= blankFrom, height);
  assert.deepEqual(at(0, 4, 5), { top: 104, compact: false });
  // Little room: it is drawn small.
  assert.deepEqual(at(0, 17, 18), { top: 364, compact: true });
  assert.deepEqual(at(0, 18, 18), { top: 370, compact: true });
  // No room under the last row, which is blank, as are the ones above it.
  assert.deepEqual(at(0, 19, 15), { top: 370, compact: true });
  // Text on the last row: it is not covered.
  assert.deepEqual(at(0, 19, 20), { top: 404, compact: true });
  assert.deepEqual(at(0, 19, 18), { top: 370, compact: true });
  assert.deepEqual(at(0, 19, 19), { top: 404, compact: true });
});

test("rows are read from the terminal once, until they may have changed", async (t) => {
  const grid = await gridAfter(t, "z02_wrapped");
  let reads = 0;
  const counting: GridReader = {
    cols: grid.cols,
    rowCount: grid.rowCount,
    rowText: (...asked) => (reads++, grid.rowText(...asked)),
    isWrapped: (row) => (reads++, grid.isWrapped(row)),
    isEmpty: (row) => (reads++, grid.isEmpty(row)),
    cell: (row, col) => (reads++, grid.cell(row, col)),
  };
  const cached = cachedGrid(counting);
  const read = () => [
    cached.rowText(0), cached.rowText(0, 5), cached.rowText(0, 5, false), cached.rowText(0, 5, true, 9),
    cached.isWrapped(1), cached.cell(0, 3), cached.cell(0, 4), cached.cell(500, 0),
    cached.isEmpty(0),
  ];
  const first = read();
  assert.deepEqual(first, [
    grid.rowText(0), grid.rowText(0, 5), grid.rowText(0, 5, false), grid.rowText(0, 5, true, 9),
    grid.isWrapped(1), grid.cell(0, 3), grid.cell(0, 4), null, false,
  ]);
  assert.equal(reads, 9);
  assert.deepEqual(read(), first);
  assert.equal(reads, 9);
  cached.forget();
  read();
  assert.equal(reads, 18);
});

test("the clocks of a running command show the same second, and change together", () => {
  const started = 10_250;
  const shows = (ms: number): string => runningFor(started, started + ms);
  const minute = 60_000;
  assert.deepEqual(
    [-5_000, 0, 999, 1_000, 59_999, minute, minute + 4_999, 62 * minute].map(shows),
    ["0s", "0s", "0s", "1s", "59s", "1m", "1m 4s", "1h 2m"],
  );
  // Whenever a clock was drawn, it is drawn again as the next second begins.
  for (const ms of [0, 1, 500, 999, 1_000, 1_004, 59_990, -3_000]) {
    const next = ms + untilNextSecond(started, started + ms);
    if (ms >= 0) assert.notEqual(shows(next), shows(ms), `drawn after ${ms} ms`);
    assert.ok(next - ms > 0 && next - ms <= 1_005);
    assert.ok(Math.max(0, next) % 1_000 <= 5, `and not late: ${next}`);
  }
});

test("a command's status in words, for its rail", () => {
  const at = (status: BlockChromeEntry["status"], over: Partial<BlockChromeEntry> = {}) =>
    statusText(entry({ status, ...over }), 70_000);
  assert.equal(at("running", { running: true, meta: { startedAt: 10_000 } }), "Running for 1m");
  // Reported after it ran: when it started is not known.
  assert.equal(at("running", { running: true, meta: { startedAt: null } }), "Running");
  assert.equal(at("running", { running: true, meta: { startedAt: 69_500 } }), "Running");
  assert.equal(at("ok", { meta: { startedAt: 1_000, endedAt: 3_000 } }), "Succeeded in 2s");
  assert.equal(at("ok", { meta: { startedAt: null, endedAt: 3_000 } }), "Succeeded");
  assert.equal(at("ok", { meta: { startedAt: 1_000, endedAt: 1_400 } }), "Succeeded");
  assert.equal(
    at("failed", { exitCode: 130, meta: { startedAt: 1_000, endedAt: 6_000 } }),
    "Failed with exit status 130 after 5s",
  );
  assert.equal(at("unknown", { exitCode: null }), "Ended. The shell did not report an exit status.");
  assert.equal(at("none", { entry: "promptOnly" }), "Not run");
  assert.equal(at("none", { entry: "live" }), "");

  assert.equal(exitTag(entry({ status: "failed", exitCode: 3 })), "exit 3");
  assert.equal(exitTag(entry({ status: "ok", exitCode: 0 })), "");
  assert.equal(exitTag(entry({ status: "unknown", exitCode: null })), "");
});

test("what is said of a copy: what it holds, and what it leaves out", () => {
  const output = (lines: number, over = {}) => ({
    text: "", command: null, output: { lines, soFar: false, startGone: false, endGone: false, gaps: false, ...over },
  });
  const says = (copied: Parameters<typeof copiedText>[0]) => Object.values(copiedText(copied));
  const thousands = (9612).toLocaleString();
  assert.deepEqual(says({ text: "ls", command: "whole", output: null }), ["Copied the command", true]);
  assert.deepEqual(says(output(1)), ["Copied 1 line", true]);
  assert.deepEqual(says(output(9612)), [`Copied ${thousands} lines`, true]);
  assert.deepEqual(says({ ...output(1), command: "whole" }), ["Copied the command and 1 line of output", true]);
  // It printed nothing, or has not yet: there is nothing more to its block.
  assert.deepEqual(says({ ...output(0), command: "whole" }), ["Copied the command", true]);
  assert.deepEqual(says({ ...output(0, { soFar: true }), command: "whole" }), ["Copied the command", true]);

  assert.deepEqual(says(output(9612, { startGone: true })), [`Copied ${thousands} lines; older lines have left scrollback`, false]);
  assert.deepEqual(says(output(7, { endGone: true })), ["Copied 7 lines; the lines after them were cleared", false]);
  assert.deepEqual(says(output(7, { gaps: true })), ["Copied 7 lines; some lines between them did not arrive here", false]);
  assert.deepEqual(says(output(1, { soFar: true })), ["Copied 1 line of output so far", false]);
  assert.deepEqual(
    says({ ...output(2, { soFar: true, startGone: true }), command: "part" }),
    ["Copied the part of the command that the shell reported and 2 lines of output so far; older lines have left scrollback", false],
  );
});

const WHERE = { cwd: "/home/rig/proj", shownCwd: "~/proj", gitBranch: "main" };
const AT = formatBlockTime(65_000);

test("a header says how a command ended, where it ran, how long it took and when", () => {
  const says = (over: Partial<BlockChromeEntry>, now = 70_000) => {
    const { status, cwd, branch, took, at } = headerMeta(entry(over), now);
    return [status, cwd, branch, took, at];
  };
  const meta = { ...WHERE, startedAt: 60_000, endedAt: 65_000 };
  assert.deepEqual(says({ status: "failed", exitCode: 2, meta }), ["exit 2", "~/proj", "main", "5s", AT]);
  assert.deepEqual(says({ meta }), ["", "~/proj", "main", "5s", AT], "what went well says no more of it");
  // What took no time to speak of is not timed.
  assert.deepEqual(says({ meta: { ...meta, startedAt: 64_500 } }), ["", "~/proj", "main", "", AT]);
  // A clock shows the seconds that are over, and none before the first.
  const running = { status: "running", running: true, meta: { ...WHERE, startedAt: 60_000 } } as const;
  assert.deepEqual(says(running), ["", "~/proj", "main", "10s", "running"]);
  assert.deepEqual(says(running, 60_999).slice(3), ["", "running"]);
  assert.deepEqual(says(running, 61_999).slice(3), ["1s", "running"]);
  // A prompt has no duration, and the prompt box says where it is.
  for (const kind of ["promptOnly", "live"] as const) {
    assert.deepEqual(says({ entry: kind, status: "none", meta }), ["", "", "", "", ""]);
  }
  // Both names come from the session's programs.
  const odd = { cwd: "/srv/a\u202eb", gitBranch: "x\u200by", startedAt: null };
  assert.deepEqual(says({ meta: odd }), ["", "/srv/a\ufffdb", "x\ufffdy", "", ""]);
});

test("the command has a header's room first, and nothing beside it is ever cut", () => {
  const block = entry({
    status: "failed",
    exitCode: 101,
    commandText: "cargo test -p core --locked",
    meta: { ...WHERE, startedAt: 60_000, endedAt: 65_000 },
  });
  const shown = (cols: number, rows = 1) => {
    const { meta, title } = headerText(block, rows, cols, 70_000);
    return [Object.values(meta).filter((item) => item !== "").join(" "), title.split("\n").at(-1)];
  };
  // The directory goes first, then the branch, the time and the duration. What
  // is left out is in the tooltip.
  const command = block.commandText;
  assert.deepEqual(shown(120), [`exit 101 ~/proj main 5s ${AT}`, ""]);
  assert.deepEqual(shown(80), [`exit 101 ~/proj main 5s ${AT}`, ""]);
  assert.deepEqual(shown(79), [`exit 101 5s ${AT}`, "~/proj  main"], "two short names take the room of the buttons");
  assert.deepEqual(shown(66), [`exit 101 5s ${AT}`, "~/proj  main"]);
  assert.deepEqual(shown(60), ["exit 101", `~/proj  main  5s  ${AT}`]);
  assert.deepEqual(shown(30), ["exit 101", `~/proj  main  5s  ${AT}`], "how it ended always stays");

  // Over two rows the command leaves the first one free.
  assert.deepEqual(shown(61, 2), [`exit 101 ~/proj main 5s ${AT}`, command]);
  assert.deepEqual(shown(60, 2), [`exit 101 main 5s ${AT}`, "~/proj"]);
  assert.equal(headerText(block, 2, 60, 70_000).ownRow, true);
  assert.equal(headerText(block, 2, 20, 70_000).ownRow, false, "it takes both of them here");
  assert.equal(headerText(entry({ entry: "live", status: "none" }), 2, 60, 0).ownRow, true);

  // The columns the stylesheet gives each of them, at every width.
  for (let cols = 1; cols < 140; cols++) {
    const { meta, afterTools } = headerText(block, 1, cols, 70_000);
    const place = meta.cwd || meta.branch ? Math.max(18, [meta.cwd, meta.branch].filter(Boolean).join("--").length + 2) : 0;
    const times = meta.at ? 19 : 0;
    // Where hardly the command has room the glyph alone says that it failed.
    const status = meta.status === "" ? 0 : meta.status.length + 4;
    if (meta.at || meta.cwd || meta.branch) {
      assert.ok(2 + command.length + 2 + status + place + times <= cols, `${cols}: ${JSON.stringify(meta)}`);
    }
    // The buttons stand over the directory, or else over the times, and never
    // over how the command ended.
    assert.equal(afterTools, place ? 19 : times ? 0 : status, String(cols));
  }
  // On a row of its own it stands at the start, and the buttons at the end.
  const narrow = headerText({ ...block, commandText: "make" }, 2, 24, 70_000);
  assert.deepEqual([narrow.ownRow, narrow.meta.at, narrow.meta.status], [true, "", "exit 101"]);
  assert.equal(narrow.afterTools, 0);
});

test("a header's text: how the command ended, the command and what is left out of it", () => {
  const where = { cwd: "/home/rig/proj", startedAt: 60_000, endedAt: 65_000 };
  const text = headerText(entry({ meta: where, commandText: "cat <<E\none\nE" }), 1, 100, 70_000);
  assert.equal(text.tone, "ok");
  assert.deepEqual([text.label?.text, text.label?.title, text.more], ["cat <<E", "cat <<E\none\nE", "+2 lines"]);
  // Lines that have a row of their own are there to read: only the others count.
  const more = (commandText: string, rows: number) => headerText(entry({ commandText }), rows, 100, 0).more;
  assert.deepEqual([1, 2, 3, 4, 9].map((rows) => more("a\nb\nc\nd", rows)), ["+3 lines", "+2 lines", "+1 line", "", ""]);
  assert.equal(more("ls", 1), "");
  assert.equal(more("\n\nls", 3), "+2 lines", "blank lines ahead of the command are lines of it");
  // A line that wraps in the header takes the row of another: all count.
  for (const wraps of ["x".repeat(120), "\u6c49".repeat(60)]) {
    assert.deepEqual([more(`${wraps}\nb\nc`, 3), more(`a\n${wraps}\nc`, 3)], ["+2 lines", "+2 lines"]);
    assert.equal(more(`a\n${wraps}\nc`, 4), "", "with a row for what wraps all of it is there");
  }

  // A tooltip has the whole command where the header, or the buttons over the
  // end of it, may not show it.
  const title = (commandText: string, cols: number, over: Partial<BlockChromeEntry> = {}) =>
    headerText(entry({ commandText, meta: where, ...over }), 3, cols, 70_000).title;
  assert.equal(title("ls", 80), "");
  assert.equal(title("cat <<E\none\nE", 80), "cat <<E\none\nE", "even if its rows hold all lines");
  const long = "git log --oneline --decorate --graph --all";
  assert.equal(title(long, 81), "");
  assert.equal(title(long, 80), long);
  assert.equal(title("make", 80, { incomplete: true }), "make\n(the shell reported only part of this command)");

  const tone = (over: Partial<BlockChromeEntry>) => headerText(entry(over), 1, 100, 70_000).tone;
  assert.equal(tone({ status: "failed", exitCode: 1 }), "failed");
  assert.equal(tone({ status: "unknown", exitCode: null }), "none");
  assert.equal(tone({ status: "running", running: true }), "active");
  // A prompt that was left without running anything.
  assert.equal(tone({ entry: "promptOnly", status: "none" }), "none");
});

test("what is said beside a command is smaller than the terminal's text, and can be read", () => {
  assert.deepEqual([10, 12.5, 18, 24].map(metaSize), [10, 11, 16, 21]);
});

test("a header shows as much of a command as the rows it replaces hold", () => {
  const line = `echo ${Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ")}`;
  // Where a label has no rows of its own it is short.
  assert.equal(Array.from(labelOf(line).text).length, 160);
  // Over the rows the line was typed on it is the line, to its end.
  assert.equal(labelOf(line, false, { rows: 7, cols: 100 }).text, line);
  const partly = labelOf(line, false, { rows: 2, cols: 100 }).text;
  assert.equal(Array.from(partly).length, 200);
  assert.ok(partly.endsWith("…"));
  // One row of a narrow terminal is no reason to show less than anywhere else.
  assert.equal(Array.from(labelOf(line, false, { rows: 1, cols: 40 }).text).length, 160);

  // A command of many lines: one line per row, down to the last of them.
  const doc = ["cat <<E", ...Array.from({ length: 30 }, (_, i) => `line ${i + 1}`), line, "E"];
  const label = labelOf(doc.join("\n"), false, { rows: 40, cols: 100 });
  assert.equal(label.text, "cat <<E");
  assert.equal(label.moreLines, 32);
  assert.deepEqual(label.rest, doc.slice(1));
  assert.deepEqual(labelOf(doc.join("\n"), false, { rows: 3, cols: 100 }).rest, doc.slice(1, 3));
  assert.deepEqual(labelOf(doc.join("\n"), false, { rows: 1, cols: 100 }).rest, []);
  // The tooltip stays a tooltip, and each line in the header is filtered.
  assert.ok(label.title.endsWith("line 23\n… and 9 more lines"));
  assert.deepEqual(labelOf("a\nb\u202ec", false, { rows: 2, cols: 10 }).rest, ["b\uFFFDc"]);
});

test("a long path keeps its end, where the directory the shell is in is named", () => {
  // Whose home it is, the session knows: nothing is guessed from the path.
  assert.equal(headerPath("/home/rig/proj"), "/home/rig/proj");
  assert.equal(headerPath(undefined), "");
  const deep = "/srv/www/releases/2026-12-10T15-27-04Z/app/services/billing/src";
  // Cut at a separator, so no directory name is shown in part.
  assert.equal(headerPath(deep), "…/app/services/billing/src");
  assert.ok(Array.from(headerPath(deep)).length <= 32);
  // One name longer than the room there is: its end is kept.
  assert.equal(headerPath(`/${"x".repeat(60)}`), `…${"x".repeat(31)}`);
});

/** Rows of text; those in `wrapped` go on with the row above them. */
const rowsOf = (rows: string[], wrapped: number[] = [], cols = 20): GridReader => ({
  cols,
  rowCount: rows.length,
  rowText: (row) => rows[row] ?? "",
  isWrapped: (row) => wrapped.includes(row),
} as GridReader);

test("a region is told by its text, wherever its lines are broken now", () => {
  const region = ["$ecabcdef", "ghij"].map((line) => line.replace(" ", ""));
  // The same two lines, on one row, and on three.
  assert.equal(verifyRegion(rowsOf(["$ ec abcdefghij"]), 0, region), 0);
  assert.equal(verifyRegion(rowsOf(["$ ec ab", "cdefg", "hij"]), 0, region), 2);
  // Something else on the last row, a row in between, or text that goes on.
  assert.equal(verifyRegion(rowsOf(["$ ec ab", "cdefg", "hiX"]), 0, region), null);
  assert.equal(verifyRegion(rowsOf(["$ ec ab", "", "cdefghij"]), 0, region), null);
  assert.equal(verifyRegion(rowsOf(["$ ec abcdefghij and more"]), 0, region), null);
});

test("a row is found by the text between it and another one", () => {
  const text = printOf("$ two\nrun 2\n");
  assert.equal(rowAtText(rowsOf(["$ one", "run 1", "$ two", "run 2", "$"]), 4, text, 0), 2);
  assert.equal(rowAtText(rowsOf(["$ one", "run 1", "$ t", "wo", "run 2", "$"]), 5, text, 0), 2);
  // As many characters, and another text.
  assert.equal(rowAtText(rowsOf(["$ one", "run 1", "$ twe", "run 2", "$"]), 4, text, 0), null);
  assert.equal(rowAtText(rowsOf(["$ one", "run 1", "$ two", "run 2", "$"]), 4, text, 3), null);
  assert.equal(rowAfterText(rowsOf(["$ two", "run 2", "$"]), 0, text, 3), 2);
  assert.deepEqual(printAfter(printOf("one two"), printOf("one")), printOf("two"));
  assert.equal(printAfter(printOf("one"), printOf("one two")), null);
});

test("the end of a region is told from other text at the top of the screen", () => {
  const region = ["$echoabcdef"];
  const after = printOf("run 1");
  assert.deepEqual(restOfRegion(rowsOf(["cdef", "run 1", "$"]), 0, 2, after, region, 0), {
    end: 0, lines: ["cdef"], headLines: 0,
  });
  assert.equal(restOfRegion(rowsOf(["cdeX", "run 1", "$"]), 0, 2, after, region, 0), null);
  assert.equal(restOfRegion(rowsOf(["cdef", "run 2", "$"]), 0, 2, after, region, 0), null);
  assert.equal(restOfRegion(rowsOf(["run 1", "$"]), 0, 1, after, region, 0), null);
});

test("the line is found where zsh spells a character out that it cannot draw", () => {
  const family = "echo \u{1f468}\u200d\u{1f469}\u200d\u{1f467} ok";
  const row = "$ echo \u{1f468}<200d>\u{1f469}<200d>\u{1f467} ok";
  const found = (rows: string[], text: string, wrapped: number[] = []): number | null =>
    flowMatch(gridOfRows(rows, wrapped), 0, 2, rows.length - 1, text, null);
  assert.equal(found([row], family), 0);
  // Above ffff it has eight digits. A row can end in the middle of one.
  assert.equal(found(["$ echo <0001fac8>"], "echo \u{1fac8}"), 0);
  assert.equal(found(["$ echo \u{1f468}<20", "0d>\u{1f469}<200d>\u{1f467} ok"], family, [1]), 1);
  // Another character than the one that was reported, or one left out.
  assert.equal(found([row.replace("200d", "200c")], family), null);
  assert.equal(found(["$ echo \u{1f468}\u{1f469}\u{1f467} ok"], family), null);
  assert.equal(found(["$ echo <1fac8>"], "echo \u{1fac8}"), null);
  // Who typed the spelling has typed it, and nothing in ASCII is spelled so.
  assert.equal(found(["$ echo <200d>"], "echo <200d>"), 0);
  assert.equal(found(["$ echo \u200d"], "echo <200d>"), null);
  assert.equal(found(["$ echo <0061>"], "echo a"), null);
});

test("a screen that was drawn again shows the rows it had, further up by what was printed since", () => {
  const before = ["a", "", "b", "c", "d"];
  assert.ok(showsTheRest(before, ["a", "", "b", "c", "d", ""]));
  assert.ok(showsTheRest(before, ["b", "c", "d", "e", "f", ""]), "two rows went up");
  assert.ok(!showsTheRest(before, ["c", "d", "e", "f", "g", "h"]), "two rows read the same by chance");
  assert.ok(!showsTheRest(before, ["a", "", "b", "c", "x", ""]), "a row has changed");
  assert.ok(!showsTheRest(before, ["", "", "", "", "", ""]));
  // The line that was typed, and nothing printed yet.
  assert.ok(showsTheRest(["$ make"], ["$ make", "", ""]));
  assert.ok(!showsTheRest(["$ make"], ["commit 1", "", ""]));
  assert.ok(!showsTheRest([], ["", ""]), "nothing was there to tell by");
  assert.ok(!showsTheRest(["", ""], ["", ""]));
});
