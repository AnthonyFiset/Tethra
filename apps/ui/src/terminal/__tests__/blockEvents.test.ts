// blockEvents.ts: a block event reaches the block model and the prompt state
// of its session, at the point of the output where the shell's mark stood.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { deliverBlockEvent, type BlockEvent } from "../blockEvents";
import { debugBlockState, setBlockRerunHandler, setBlockSessionContext } from "../blocks";
import { registerNativeMetalSession } from "../nativeMetal";
import { getPromptState } from "../promptState";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";

const ESC = "\u001b";
const BEL = "\u0007";
const encoder = new TextEncoder();

let created = 0;

function openSession(t: TestContext): { sessionId: string; terminal: Terminal } {
  const sessionId = `block-events-${++created}`;
  const { terminal } = createTerminal(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  t.after(() => disposeTerminal(sessionId));
  return { sessionId, terminal };
}

function output(sessionId: string, text: string): void {
  writeTerminal(sessionId, encoder.encode(text));
}

function mark(
  sessionId: string,
  phase: BlockEvent["phase"],
  more: Partial<BlockEvent> = {},
): void {
  deliverBlockEvent(sessionId, {
    kind: "block",
    phase,
    exit_code: null,
    command: null,
    integration: null,
    ...more,
  });
}

/** Resolves once xterm has parsed everything written to it so far. */
function parsed(terminal: Terminal): Promise<void> {
  return new Promise((resolve) => terminal.write("", resolve));
}

interface FinishedBlock {
  exit: number | null;
}

function finished(sessionId: string): FinishedBlock[] {
  return (debugBlockState(sessionId).finishedDetail ?? []) as FinishedBlock[];
}

test("the blocks and the prompt state both follow a command, each at the mark's place in the output", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // A private OSC number that nothing else uses: when xterm parses it, the
  // handler records both states as they are at that point of the output.
  const seen: Array<[where: string, phase: string, commandsEnded: number, blocks: number]> = [];
  const probe = terminal.parser.registerOscHandler(5001, (where) => {
    const { phase, commandEpoch } = getPromptState(sessionId);
    seen.push([where, phase, commandEpoch, finished(sessionId).length]);
    return true;
  });
  t.after(() => probe.dispose());
  const here = (where: string): string => `${ESC}]5001;${where}${BEL}`;

  output(sessionId, here("before the first mark"));
  mark(sessionId, "promptStart", {
    integration: { version: 2, shell: "zsh", bracketed_paste: true },
  });
  output(sessionId, "$ ");
  mark(sessionId, "commandStart");
  output(sessionId, `make${here("at the prompt")}\r\n`);
  mark(sessionId, "outputStart");
  output(sessionId, `no rule to make target${here("while it runs")}\r\n`);
  mark(sessionId, "commandEnd", { exit_code: 2 });
  output(sessionId, here("after it ended"));

  assert.equal(getPromptState(sessionId).phase, "unknown", "applied before xterm has parsed the output");
  await parsed(terminal);

  assert.deepEqual(seen, [
    ["before the first mark", "unknown", 0, 0],
    ["at the prompt", "prompt", 0, 0],
    ["while it runs", "running", 0, 0],
    ["after it ended", "prompt", 1, 1],
  ]);
  assert.deepEqual(finished(sessionId).map((block) => block.exit), [2]);
  assert.equal(getPromptState(sessionId).shellBracketedPaste, true);
});

test("a command that died in the alternate screen ends on the normal one", async (t) => {
  const { sessionId, terminal } = openSession(t);
  mark(sessionId, "promptStart");
  output(sessionId, "$ ");
  mark(sessionId, "commandStart");
  output(sessionId, "top\r\n");
  mark(sessionId, "outputStart");
  await parsed(terminal);
  output(sessionId, `${ESC}[?1049hload average`);
  await parsed(terminal);
  assert.equal(terminal.buffer.active.type, "alternate");

  mark(sessionId, "commandEnd", { exit_code: 137 });
  await parsed(terminal);
  assert.equal(terminal.buffer.active.type, "normal");
  assert.deepEqual(finished(sessionId).map((block) => block.exit), [137]);
});

test("so does one that started in the same burst of output as the prompt before it", async (t) => {
  const { sessionId, terminal } = openSession(t);
  // The marks take effect when xterm has parsed what came before them. By
  // then the output after them has been handed over as well.
  mark(sessionId, "promptStart");
  output(sessionId, "$ ");
  mark(sessionId, "commandStart");
  output(sessionId, "top\r\n");
  mark(sessionId, "outputStart");
  output(sessionId, `${ESC}[?1049hload average`);
  await parsed(terminal);
  assert.equal(terminal.buffer.active.type, "alternate");

  mark(sessionId, "commandEnd", { exit_code: 137 });
  mark(sessionId, "promptStart");
  output(sessionId, "$ ");
  await parsed(terminal);
  assert.equal(terminal.buffer.active.type, "normal");
});

test("a session that has no terminal here keeps no block state", () => {
  // The native engine draws its sessions itself, and their events reach the
  // app all the same. Nothing would ever apply a phase queued for one.
  const sessionId = "block-events-native";
  for (const phase of ["promptStart", "commandStart", "outputStart", "commandEnd"] as const) {
    mark(sessionId, phase);
  }
  assert.equal(debugBlockState(sessionId).hasTracker, false);
});

test("a closed session gives its block state back, whichever engine drew it", () => {
  for (const engine of ["xterm", "native-metal"]) {
    const sessionId = `block-events-closed-${engine}`;
    const callbacks = { onInput: () => undefined, onResize: () => undefined };
    if (engine === "xterm") createTerminal(sessionId, callbacks);
    else registerNativeMetalSession(sessionId, callbacks);
    // The app gives both of these to every session it opens.
    setBlockRerunHandler(sessionId, () => undefined);
    setBlockSessionContext(sessionId, { isAgentSession: false });
    assert.equal(debugBlockState(sessionId).hasTracker, true, engine);
    disposeTerminal(sessionId);
    assert.equal(debugBlockState(sessionId).hasTracker, false, engine);
  }
});
