// terminal/input/lineReports.ts: what a session's shell says of its line, and who hears it.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { TerminalEvent } from "../../../lib/generated/TerminalEvent";
import type { Answer } from "../completion";
import { heard, offersCompletion, onAnswer, onLine } from "../lineReports";

const report = (body: string): TerminalEvent => ({ kind: "lineReport", body });
const block = (phase: string): TerminalEvent => ({ kind: "block", phase }) as TerminalEvent;
const OFFER = report("I;v=1;s=zsh;sv=5.9;c=1");

test("a shell can be asked only at a prompt for which it has said so", () => {
  heard("a", block("promptStart"));
  assert.equal(offersCompletion("a"), false);
  heard("a", OFFER);
  assert.deepEqual([offersCompletion("a"), offersCompletion("b")], [true, false]);
  // The next prompt may be that of another shell.
  heard("a", block("promptStart"));
  assert.equal(offersCompletion("a"), false);
  for (const body of ["I;v=1;s=zsh;sv=5.8;c=0", "I;v=1;s=zsh;sv=5.9", "I;v=1;x=c=1;c=10"]) {
    heard("a", OFFER);
    heard("a", report(body));
    assert.equal(offersCompletion("a"), false, body);
  }
  heard("a", OFFER);
  heard("a", { kind: "closed" } as TerminalEvent);
  assert.equal(offersCompletion("a"), false);
});

test("an answer goes to the session it is of, and the end of a prompt ends the waiting", () => {
  const told: (Answer | null)[] = [];
  const stop = onAnswer("a", (answer) => told.push(answer));
  heard("b", report("C;0;0;2;2;ls"));
  assert.deepEqual(told, []);
  heard("a", report("C;0;0;2;2;ls"));
  assert.deepEqual(told.splice(0), [
    { total: 0, at: { text: "ls", caret: 2 }, start: 0, candidates: [] },
  ]);
  heard("a", block("commandStart"));
  assert.deepEqual(told, [], "the prompt is at its end, and the line begins");
  heard("a", block("outputStart"));
  heard("a", block("promptStart"));
  heard("a", report("C;broken"));
  assert.deepEqual(told.splice(0), [null, null, null]);
  stop();
  heard("a", report("C;0;0;2;2;ls"));
  assert.deepEqual(told, []);
});

test("a box that has gone does not take the answers from the one in its place", () => {
  let told = 0;
  const first = onAnswer("a", () => assert.fail("it is gone"));
  const second = onAnswer("a", () => (told += 1));
  first();
  heard("a", report("C;0;0;2;2;ls"));
  assert.equal(told, 1);
  second();
});

test("a box is told the line of the shell, also one that comes after it was told", () => {
  const told: unknown[] = [];
  heard("c", report("L;3;0;a\\x0ab;;0"));
  const stop = onLine("c", (line) => told.push(line && line !== "unshown" ? line.text : line));
  assert.deepEqual(told.splice(0), ["a\nb"]);
  heard("c", report("L;1;0;a;;0"));
  heard("c", report("L;x;0;a;;0"));
  heard("c", report("L;-"));
  assert.deepEqual(told.splice(0), ["a", "unshown"], "what cannot be read is not told");
  heard("c", report("L;3;0;a\\x0ab;;0"));
  heard("c", block("outputStart"));
  assert.deepEqual(told.splice(0), ["a\nb", null]);
  stop();
  onLine("c", (line) => told.push(line))();
  assert.deepEqual(told, [], "that line is gone");
});
