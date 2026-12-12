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
//     terminal, with its own text and exit status, in buffer order.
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
import {
  disposeBlockTracker,
  getBlockChromeSnapshot,
  noteSubmittedCommand,
  queueBlockPhase,
  type BlockChromeEntry,
} from "@ui/terminal/blocks";
import {
  createTerminal,
  disposeTerminal,
  recoverAtPromptBoundary,
  scheduleFlushBlockPhases,
  writeTerminal,
} from "@ui/terminal/registry";

const SCENARIO_DIR = path.join("apps", "ui", "tests", "replay", "scenarios");

interface Step {
  label: string;
  key: { key: string; shiftKey?: boolean } | null;
  out: string;
  box?: string | null;
}

interface PlacedEvent {
  at: number;
  event: { kind: string; phase?: string; exit_code?: number | null };
}

interface Scenario {
  name: string;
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

/**
 * What the app does with one terminal event of a session. The one place in
 * this file that repeats application code (the handler inside App.tsx, which
 * cannot be imported without a DOM): keep the two in step.
 */
function deliver(sessionId: string, event: ipc.TerminalEvent): void {
  if (event.kind === "data") {
    writeTerminal(sessionId, decodeBase64(event.data));
  } else if (event.kind === "block") {
    const exitCode = typeof event.exit_code === "number" ? event.exit_code : null;
    if (event.phase === "commandEnd" || event.phase === "promptStart") {
      recoverAtPromptBoundary(sessionId);
    }
    queueBlockPhase(sessionId, event.phase, exitCode);
    scheduleFlushBlockPhases(sessionId);
  }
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
  finished: BlockChromeEntry[];
}

/** Opens a session on the mock backend and plays the scenario into it. */
async function replay(t: TestContext, scenario: Scenario): Promise<Replayed> {
  (window as unknown as Record<string, unknown>).__tethraSkipFixture = true;
  const feed = (window as unknown as { __tethraFeedB64?: (b64: string) => boolean }).__tethraFeedB64;
  assert.ok(feed, "the mock backend offers its feed hook");

  const marks: PlacedEvent[] = [];
  let delivered = 0;
  let sessionId = "";
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id !== sessionId) return;
    if (event.kind === "data") delivered += decodeBase64(event.data).length;
    else if (event.kind === "block") {
      marks.push({
        at: delivered,
        event: { exit_code: event.exit_code, kind: event.kind, phase: event.phase },
      });
    }
    deliver(id, event);
  });
  t.after(unlisten);

  ({ sessionId } = await ipc.openTerminal("host-mini", scenario.cols, scenario.rows));
  const { terminal } = createTerminal(sessionId, { onInput: () => {}, onResize: () => {} });
  t.after(() => {
    disposeBlockTracker(sessionId);
    disposeTerminal(sessionId);
  });
  terminal.resize(scenario.cols, scenario.rows);

  let box: string | null = "";
  for (const step of scenario.steps) {
    // The input box reports a command to the block model when Enter is pressed.
    if (step.key?.key === "Enter" && !step.key.shiftKey && box) noteSubmittedCommand(sessionId, box);
    if ("box" in step) box = step.box ?? null;
    if (step.out) {
      assert.equal(feed(step.out), true, "the feed hook has a session to write to");
      await settled(terminal);
    }
  }
  await settled(terminal);

  const snapshot = getBlockChromeSnapshot(sessionId);
  const finished = (snapshot?.blocks ?? []).filter((block) => block.kind !== "active");
  return { marks, finished };
}

/**
 * The exit status of each expected block. "expect.blocks" names the commands
 * whose rows are still in the terminal at the end, in order; they are matched
 * to "expect.commands" from the end, because what survives is the latest.
 */
function exitsOfBlocks(commands: string[], exits: (number | null)[], blocks: string[]): (number | null)[] {
  const picked: (number | null)[] = [];
  let before = commands.length;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const at = before > 0 ? commands.lastIndexOf(blocks[index], before - 1) : -1;
    assert.ok(at >= 0, `"expect.blocks" names "${blocks[index]}", which "expect.commands" does not hold in that order`);
    picked.unshift(exits[at] ?? null);
    before = at;
  }
  return picked;
}

function checkBlocks(scenario: Scenario, finished: BlockChromeEntry[]): void {
  const ends = scenario.events.filter((placed) => placed.event.phase === "commandEnd");
  const ran = scenario.events.filter((placed) => placed.event.phase === "outputStart").length;
  assert.equal(scenario.expect.commands.length, ran, "the scenario lists one command per command that ran");
  // A block whose rows were erased (clear) keeps no line; it is not counted.
  const kept = finished.filter((block) => block.promptLine >= 0);
  const want = scenario.expect.blocks ?? scenario.expect.commands;
  assert.deepEqual(
    kept.map((block) => block.commandText),
    want,
    "each finished block that still has its rows carries its own command",
  );
  const exits = scenario.expect.exits ?? ends.map((placed) => placed.event.exit_code ?? null);
  assert.deepEqual(
    kept.map((block) => block.exitCode),
    exitsOfBlocks(scenario.expect.commands, exits, want),
    "each finished block carries its exit status",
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
    const { marks, finished } = await replay(t, scenario);

    assert.deepEqual(marks, scenario.events, "the mock backend reads the marks the production parser reads");

    const model = scenario.expect.model ?? "required";
    if (model === "required") {
      checkBlocks(scenario, finished);
      return;
    }
    let failure: unknown = null;
    try {
      checkBlocks(scenario, finished);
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
