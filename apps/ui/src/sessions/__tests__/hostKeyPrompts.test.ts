import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostKeyPrompt } from "../../lib/generated/HostKeyPrompt";
import { HostKeyPrompts, SAME_CLICK_MS } from "../hostKeyPrompts";

const prompt = (promptId: string, hostId: string, fingerprint = `SHA256:${hostId}`): HostKeyPrompt => ({
  promptId,
  hostId,
  algorithm: "ssh-ed25519",
  fingerprint,
});

function asked(): { prompts: HostKeyPrompts; shown: () => string | undefined } {
  let first: HostKeyPrompt | undefined;
  return { prompts: new HostKeyPrompts((next) => (first = next)), shown: () => first?.promptId };
}

const ids = (list: HostKeyPrompt[]): string[] => list.map((entry) => entry.promptId);

test("a second question does not take the place of the one that is being read", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("2", "b"));
  assert.equal(shown(), "1");
  assert.deepEqual(ids(prompts.answer(true, 1_000)), ["1"]);
  assert.equal(shown(), "2", "and is asked afterwards");
  assert.deepEqual(ids(prompts.answer(false, 5_000)), ["2"]);
  assert.equal(shown(), undefined);
});

test("the second click of a double click does not accept the next key", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("2", "b"));
  prompts.answer(true, 1_000);
  assert.deepEqual(prompts.answer(true, 1_000 + SAME_CLICK_MS - 1), []);
  assert.equal(shown(), "2");
  assert.deepEqual(ids(prompts.answer(true, 1_000 + SAME_CLICK_MS)), ["2"]);
});

test("one answer is enough for several connections to a host, and only for the same key", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("2", "a"));
  prompts.ask(prompt("3", "a", "SHA256:another"));
  assert.deepEqual(ids(prompts.answer(true, 1_000)), ["1", "2"]);
  assert.equal(shown(), "3");
});

test("a question that arrives twice is answered once", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("1", "a"));
  assert.deepEqual(ids(prompts.answer(true, 1_000)), ["1"]);
  assert.equal(shown(), undefined);
});

test("a lock takes all of them away", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("2", "b"));
  prompts.clear();
  assert.equal(shown(), undefined);
  assert.deepEqual(prompts.answer(true, 1_000), []);
});

test("a question that is over goes away, and the next one is not accepted by the same click", () => {
  const { prompts, shown } = asked();
  prompts.ask(prompt("1", "a"));
  prompts.ask(prompt("2", "b"));
  prompts.ask(prompt("3", "c"));
  prompts.over("2", 900);
  assert.equal(shown(), "1", "one that waits behind it leaves it alone");
  prompts.over("1", 1_000);
  assert.equal(shown(), "3");
  assert.deepEqual(prompts.answer(true, 1_000 + SAME_CLICK_MS - 1), []);
  prompts.over("1", 1_400);
  assert.deepEqual(ids(prompts.answer(true, 1_000 + SAME_CLICK_MS)), ["3"]);
});
