// Replay under Node: what a real shell wrote goes through the mock backend's
// mark scanner into the real xterm.js and the real block model.
//
// Each scenario in apps/ui/tests/replay/scenarios is one test. It checks two
// things:
//
//   - marks: the mock backend turns the recorded bytes into the same events,
//     at the same places in the stream, as the scenario's "events" list. That
//     list is what the production parser gives (the gate's mark-parity step
//     runs the parser over the same bytes), so the mock and the app agree;
//   - blocks: one finished block per command whose rows are still in the
//     terminal, with its own text, exit status, directory and branch, in
//     buffer order.
//
// A scenario whose "expect.model" is "known-defect:<id>" must fail its block
// checks; when it passes, the test fails and says to flip it to "required".
//
// What this cannot show is anything drawn: the overlay, the input box and
// their timing are checked in real browser engines by `node scripts/replay.mjs run`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as ipc from "@ui/lib/ipc";
import { mockKeptRows } from "@ui/lib/ipc.mock";
import { disposeBlockTracker, getBlockChromeSnapshot, noteSubmittedCommand, type BlockChromeEntry } from "@ui/terminal/blocks";
import { deliverBlockEvent } from "@ui/terminal/blockEvents";
import { rowsSettled, setSessionMux } from "@ui/terminal/missingRows";
import { setSessionMultiplexed } from "@ui/terminal/paste";
import { createTerminal, deliverPlace, disposeTerminal, writeTerminal } from "@ui/terminal/registry";

const SCENARIO_DIR = path.join("apps", "ui", "tests", "replay", "scenarios");

interface Step {
  label: string;
  key: { key: string; shiftKey?: boolean } | null;
  out: string;
  box?: string | null;
  resize?: [number, number];
  /** The tab was opened again, at its tmux session. */
  reattach?: boolean;
  /** How often the output of a program was printed. */
  flood?: number;
  /** What tmux said of its rows after the step. */
  kept?: { cols: number; rows: number; history: number; text: string; fullScreen?: true };
}

interface PlacedEvent {
  at: number;
  event: Exclude<ipc.TerminalEvent, { kind: "data" | "closed" | "attention" }>;
}

interface Scenario {
  name: string;
  via?: string;
  cols: number;
  rows: number;
  steps: Step[];
  events: PlacedEvent[];
  expect: { status: string; model?: string; commands: string[]; blocks?: string[]; exits?: number[] };
}

function loadScenarios(): Scenario[] {
  return readdirSync(SCENARIO_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(SCENARIO_DIR, name), "utf8")) as Scenario);
}

function decodeBase64(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "base64"));
}

/** What the app does with one terminal event of a session. */
function deliver(sessionId: string, event: ipc.TerminalEvent): void {
  if (event.kind === "data") writeTerminal(sessionId, decodeBase64(event.data));
  else if (event.kind === "block") deliverBlockEvent(sessionId, event);
  else if (event.kind === "cwd" || event.kind === "branch") deliverPlace(sessionId, event);
}

/** Resolves when xterm has parsed everything written so far and the block
 * phases queued behind those writes have been applied. */
async function settled(terminal: { write(data: string, done: () => void): void }): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await new Promise<void>((resolve) => terminal.write("", resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

interface Replayed {
  marks: PlacedEvent[];
  /** Where in the stream the tab was opened again. */
  anew: number[];
  finished: BlockChromeEntry[];
}

/** Opens a session on the mock backend and plays the scenario into it. */
async function replay(t: TestContext, scenario: Scenario): Promise<Replayed> {
  (window as unknown as Record<string, unknown>).__tethraSkipFixture = true;
  const feed = (window as unknown as { __tethraFeedB64?: (b64: string) => boolean }).__tethraFeedB64;
  assert.ok(feed, "the mock backend offers its feed hook");

  const marks: PlacedEvent[] = [];
  const anew: number[] = [];
  let delivered = 0;
  let sessionId = "";
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id !== sessionId) return;
    if (event.kind === "data") delivered += decodeBase64(event.data).length;
    else if (event.kind !== "closed" && event.kind !== "attention") marks.push({ at: delivered, event });
    deliver(id, event);
  });
  t.after(unlisten);

  let [cols, rows] = [scenario.cols, scenario.rows];
  const close = (): void => {
    disposeBlockTracker(sessionId);
    disposeTerminal(sessionId);
  };
  const open = async () => {
    if (sessionId) close();
    ({ sessionId } = await ipc.openTerminal("host-mini", cols, rows));
    const { terminal } = createTerminal(sessionId, { onInput: () => {}, onResize: () => {} });
    terminal.resize(cols, rows);
    if (scenario.via === "tmux") {
      setSessionMultiplexed(sessionId, true);
      setSessionMux(sessionId, "rig");
    }
    return terminal;
  };
  let terminal = await open();
  t.after(close);

  let box: string | null = "";
  for (const step of scenario.steps) {
    // The input box reports a command to the block model when Enter is pressed.
    if (step.key?.key === "Enter" && !step.key.shiftKey && box) noteSubmittedCommand(sessionId, box);
    if ("box" in step) box = step.box ?? null;
    if (step.resize) {
      [cols, rows] = step.resize;
      terminal.resize(cols, rows);
    }
    if (step.reattach) {
      terminal = await open();
      anew.push(delivered);
    }
    // More lines than the terminal keeps. They hold no mark, so the places of
    // those that follow are counted without them.
    for (let turn = 0; step.flood && turn < 40; turn++) writeTerminal(sessionId, decodeBase64(step.out));
    if (step.out) {
      assert.equal(feed(step.out), true, "the feed hook has a session to write to");
      await settled(terminal);
    }
    if (step.kept) {
      const { text, history, fullScreen = false, ...size } = step.kept;
      const read = new TextDecoder().decode(decodeBase64(text));
      const asked = mockKeptRows(() => ({ ...size, above: history, history, whole: true, fullScreen, text: read }));
      await rowsSettled(sessionId);
      // The app asks a moment later whose screen it is, once.
      for (let waited = 0; fullScreen && asked.length === 0 && waited < 100; waited++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }
  await settled(terminal);

  const snapshot = getBlockChromeSnapshot(sessionId);
  const finished = (snapshot?.blocks ?? []).filter((block) => block.kind !== "active");
  return { marks, anew, finished };
}

/**
 * What is known of each expected block, out of a list with one item for each
 * command that ran. "expect.blocks" names the commands whose rows are still in
 * the terminal at the end, in order; they are matched to "expect.commands"
 * from the end, because what survives is the latest.
 */
function ofBlocks<T>(commands: string[], known: T[], blocks: string[]): T[] {
  const picked: T[] = [];
  let before = commands.length;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const at = before > 0 ? commands.lastIndexOf(blocks[index], before - 1) : -1;
    assert.ok(at >= 0, `"expect.blocks" names "${blocks[index]}", which "expect.commands" does not hold in that order`);
    picked.unshift(known[at]);
    before = at;
  }
  return picked;
}

interface Ran {
  /** The text the shell reported, when it proved who it is. */
  text: string | null;
  exit: number | null;
  cwd: string | null;
  branch: string | null;
}

/** What the recorded events say of each command that ran, in order. A tab that
 * was opened again knows no directory before the shell reports the next one. */
function commandsOf(events: PlacedEvent[], anew: number[]): Ran[] {
  const ran: Ran[] = [];
  let cwd: string | null = null;
  let branch: string | null = null;
  let before = 0;
  for (const { at, event } of events) {
    if (anew.some((place) => before <= place && place < at)) cwd = branch = null;
    before = at;
    if (event.kind === "cwd") cwd = event.path;
    else if (event.kind === "branch") branch = event.name;
    else if (event.kind !== "block") continue;
    else if (event.phase === "outputStart") ran.push({ text: event.command?.text ?? null, exit: null, cwd, branch });
    else if (event.phase === "commandEnd" && ran.length > 0) ran[ran.length - 1].exit = event.exit_code;
  }
  return ran;
}

function checkBlocks(scenario: Scenario, { finished, anew }: Replayed): void {
  const ran = commandsOf(scenario.events, anew);
  assert.equal(scenario.expect.commands.length, ran.length, "the scenario lists one command per command that ran");
  // A block whose rows were erased (clear) keeps no line, and one whose prompt
  // has left the scrollback has no place to compare; neither is counted.
  const kept = finished.filter((block) => block.promptLine >= 0 && !block.startGone);
  const want = scenario.expect.blocks ?? scenario.expect.commands;
  // A shell whose marks carry no key cannot prove what ran: its blocks say
  // how a command ended, never which one it was. A shell that has the key has
  // told the text of every command.
  const proven = scenario.events.some(({ event }) => event.kind === "branch" && event.verified);
  assert.deepEqual(
    kept.map((block) => block.verified),
    kept.map(() => proven),
    "a block is verified when the shell's marks carry the key, and only then",
  );
  if (proven) assert.deepEqual(ran.map((command) => command.text), scenario.expect.commands, "the shell reported the text of every command");
  else assert.ok(kept.every((block) => block.rerunBlocked !== null), "what nothing proves is not offered to run again");
  assert.deepEqual(
    kept.map((block) => block.commandText),
    proven ? want : want.map(() => ""),
    "each finished block that still has its rows carries its own command, or none where nothing proves it",
  );
  const exits = scenario.expect.exits ?? ran.map((command) => command.exit);
  assert.deepEqual(
    kept.map((block) => block.exitCode),
    ofBlocks(scenario.expect.commands, exits, want),
    "each finished block carries its exit status",
  );
  assert.deepEqual(
    kept.map((block) => ({ cwd: block.meta.cwd ?? null, branch: block.meta.gitBranch ?? null })),
    ofBlocks(scenario.expect.commands, ran, want).map(({ cwd, branch }) => ({ cwd, branch })),
    "each finished block carries the directory and the branch the shell had reported",
  );
  let previous = -1;
  for (const block of kept) {
    assert.ok(block.promptLine > previous, `block "${block.commandText}" starts below the block before it`);
    assert.ok(block.endLine >= block.promptLine, `block "${block.commandText}" ends at or below its start`);
    previous = block.promptLine;
  }
}

const scenarios = loadScenarios();

test("there are scenarios to replay", () => {
  assert.ok(scenarios.length > 0, `no scenario files in ${SCENARIO_DIR}`);
});

for (const scenario of scenarios) {
  test(`replay ${scenario.name}`, async (t) => {
    assert.ok(scenario.steps?.length, `nothing is recorded yet; run: node scripts/replay.mjs capture ${scenario.name}`);
    const replayed = await replay(t, scenario);

    assert.deepEqual(replayed.marks, scenario.events, "the mock backend reads the marks the production parser reads");

    const model = scenario.expect.model ?? "required";
    if (model === "required") {
      checkBlocks(scenario, replayed);
      return;
    }
    let failure: unknown = null;
    try {
      checkBlocks(scenario, replayed);
    } catch (error) {
      failure = error;
    }
    assert.ok(
      failure,
      `fixed: the block model passes ${scenario.name}; flip its "expect.model" from "${model}" to "required"`,
    );
    t.diagnostic(`${model} still shows: ${(failure as Error).message.split("\n")[0]}`);
  });
}
