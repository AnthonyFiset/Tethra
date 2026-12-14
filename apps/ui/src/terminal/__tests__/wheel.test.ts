// wheel.ts: how many arrow keys a full-screen program gets for a turn of the
// wheel, and where xterm's own way of it stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { noteDrawnAnew, screenTaken } from "../takenScreen";
import { createWheel } from "../wheel";

const ESC = "\u001b";
const PIXELS = 0;

test("the rows are as many as were turned, in one event or in many", () => {
  const wheel = createWheel();
  const turn = (deltaY: number, deltaMode = PIXELS): number => wheel.turn({ deltaY, deltaMode }, 17, 30);
  assert.equal(turn(51), 3);
  assert.equal(turn(-170), -10);
  // A trackpad: 100 events of 4 pixels are 400 pixels, 23 rows and a half.
  let rows = 0;
  for (let at = 0; at < 100; at += 1) rows += turn(4);
  assert.equal(rows, 23);
  // The other way starts anew: what was left over does not eat its first row.
  assert.equal(turn(-17), -1);
  assert.equal(turn(-16), 0);
  assert.equal(turn(-1), -1);
  wheel.reset();
  assert.equal(turn(3, 1), 3, "in lines");
  assert.equal(turn(-1, 2), -30, "in pages");
  assert.equal(turn(100_000), 30, "no more than is in view");
  assert.equal(turn(1), 0, "and none of it comes later");
});

test("a program that does not take the mouse gets arrows, and nobody else does", async (t) => {
  const id = "wheel-1";
  const sent: string[] = [];
  const { terminal } = createTerminal(id, {
    onInput: (data) => sent.push(new TextDecoder().decode(data)),
    onResize: () => undefined,
  });
  t.after(() => disposeTerminal(id));
  const core = (terminal as unknown as { _core: Record<string, unknown> })._core;
  const none = () => undefined;
  core._renderService = {
    dimensions: { css: { canvas: { width: 750, height: 510 }, cell: { width: 7.5, height: 17 } } },
    refreshRows: none, handleCursorMove: none, handleResize: none, dispose: none,
  };
  const handler = (core as { _customWheelEventHandler?: (event: unknown) => boolean })._customWheelEventHandler;
  assert.ok(handler);
  let kept = 0;
  const turn = (deltaY: number, more: Partial<WheelEvent> = {}): boolean =>
    handler({ deltaY, deltaMode: PIXELS, preventDefault: () => (kept += 1), stopPropagation: none, ...more });
  const print = (data: string): Promise<void> => {
    writeTerminal(id, new TextEncoder().encode(data));
    return new Promise((done) => (terminal as Terminal).write("", done));
  };

  assert.equal(turn(170), true, "the scrollback is xterm's");
  await print(`${ESC}[?1049h`);
  assert.equal(turn(51), false);
  assert.deepEqual(sent.splice(0), [`${ESC}[B`.repeat(3)]);
  assert.equal(kept, 1);
  await print(`${ESC}[?1h`);
  assert.equal(turn(-34), false);
  assert.deepEqual(sent.splice(0), [`${ESC}OA`.repeat(2)]);
  assert.equal(turn(5), false, "less than a row is kept for later");
  assert.equal(turn(51, { shiftKey: true }), true);
  assert.deepEqual(sent, []);
  for (const mode of [1000, 1002, 1003]) {
    await print(`${ESC}[?${mode}h`);
    assert.equal(turn(170), true, `mode ${mode}`);
    await print(`${ESC}[?${mode}l`);
  }
  await print(`${ESC}[?1049l`);
  assert.equal(turn(170), true);
  assert.deepEqual(sent, []);

  // In tmux, which keeps the other screen to itself, by what is known of it.
  const by = { running: true };
  const arrows = (): string[] => {
    const scrolls = turn(34);
    assert.equal(scrolls, sent.length === 0);
    return sent.splice(0);
  };
  noteDrawnAnew(id, terminal, { by, named: false, forSize: false });
  assert.deepEqual(arrows(), [], "the host has not said whose screen it is");
  const screen = screenTaken(id)!;
  Object.assign(screen, { unsure: false, has: true });
  assert.deepEqual(arrows(), [`${ESC}OB`.repeat(2)]);
  noteDrawnAnew(id, terminal, { by, named: false, forSize: false });
  assert.deepEqual(arrows(), [], "it can have given it back");
  Object.assign(screen, { unsure: false, back: true });
  assert.deepEqual(arrows(), [], "it has");
  by.running = false;
  const less = { running: true };
  Object.assign(screen, { has: false });
  noteDrawnAnew(id, terminal, { by: less, named: true, forSize: false });
  assert.deepEqual(arrows(), [`${ESC}OB`.repeat(2)], "less is known for taking it");
  less.running = false;
  assert.deepEqual(arrows(), [], "and it is over");
});
