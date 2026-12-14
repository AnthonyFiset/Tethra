// A command whose end tmux threw away: it ends where the host says that the
// pane waits at its prompt, and only there.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import type { PaneStateDto } from "../../lib/generated/PaneStateDto";
import { mockSetPaneState, muxPaneState } from "../../lib/ipc.mock";
import { setTerminalBlocksUi } from "../../lib/prefs";
import { deliverBlockEvent, type BlockEvent } from "../blockEvents";
import { paneBusy } from "../blocks";
import { endLostCommand } from "../lostMarks";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";

let opened = 0;
const mark = (phase: BlockEvent["phase"], command: BlockEvent["command"] = null): BlockEvent => ({
  kind: "block",
  phase,
  exit_code: null,
  command,
  integration: null,
});

/** A terminal whose command still runs for the app, with the prompt after it. */
async function open(t: TestContext): Promise<{ id: string; terminal: Terminal; answer: Partial<PaneStateDto> }> {
  setTerminalBlocksUi(true);
  const id = `lost-${++opened}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(id));
  terminal.resize(40, 12);
  const write = (text: string): void => writeTerminal(id, new TextEncoder().encode(text));
  deliverBlockEvent(id, mark("promptStart"));
  write("$ ");
  deliverBlockEvent(id, mark("commandStart"));
  write("seq 2\r\n");
  deliverBlockEvent(id, mark("outputStart"));
  write("1\r\n2\r\n$ ");
  await settled(terminal);
  assert.equal(paneBusy(id).state, "running");
  return { id, terminal, answer: { state: "prompt", shellMarks: true, cursor: [2, 3], size: [40, 12] } };
}
const settled = (terminal: Terminal): Promise<void> => new Promise((resolve) => terminal.write("", resolve));

test("a command ends when the pane waits at its prompt", async (t) => {
  const { id, terminal, answer } = await open(t);
  mockSetPaneState(id, answer);
  await endLostCommand(id, () => true, muxPaneState);
  await settled(terminal);
  assert.equal(paneBusy(id).state, "idle");
  const { active } = terminal.buffer;
  assert.deepEqual([active.cursorX, active.cursorY], [2, 3]);
  assert.equal(active.getLine(3)?.translateToString(true), "$ ");
});

test("it runs on wherever that is not certain", async (t) => {
  const others: Record<string, Partial<PaneStateDto> | Error> = {
    "still running": { state: "running" },
    "a shell without marks": { shellMarks: false },
    "the cursor elsewhere": { cursor: [3, 3] },
    "another size": { size: [41, 12] },
    "nobody answers": new Error("gone"),
  };
  for (const [name, other] of Object.entries(others)) {
    const { id, terminal, answer } = await open(t);
    mockSetPaneState(id, other instanceof Error ? other : { ...answer, ...other });
    await endLostCommand(id, () => true, muxPaneState);
    await settled(terminal);
    assert.equal(paneBusy(id).state, "running", name);
  }
  const { id, terminal, answer } = await open(t);
  mockSetPaneState(id, answer);
  await endLostCommand(id, () => false, muxPaneState);
  await settled(terminal);
  assert.equal(paneBusy(id).state, "running", "output has come since");
});
