// What the app writes and types to start a project's agent (../startAgent.ts),
// and what is left when the tab or the vault is closed on the way.
import assert from "node:assert/strict";
import { test } from "node:test";

import { firstPrompt, startAgent, type AgentStart } from "../startAgent";

const KEYS = "/tmp/tethra-byok.1";
const FILE = "/tmp/tethra-launch.1";
const SCRIPT = "one\ntwo\n";

interface Seen {
  steps: string[];
  typed: string[];
  discarded: string[];
}

/** A start in which everything works, with `change` in its place. */
function run(change: Partial<AgentStart> = {}, stopAfter?: string): { seen: Seen; result: Promise<boolean> } {
  const seen: Seen = { steps: [], typed: [], discarded: [] };
  let open = true;
  const step = (name: string): void => {
    seen.steps.push(name);
    if (name === stopAfter) open = false;
  };
  const start: AgentStart = {
    goesOn: () => open,
    prompt: async () => step("prompt"),
    writeKeys: async () => {
      step("keys");
      return KEYS;
    },
    script: () => SCRIPT,
    writeScript: async (script) => {
      assert.equal(script, SCRIPT);
      step("script");
      return { path: FILE, shell: "zsh" };
    },
    type: async (text) => {
      step("type");
      seen.typed.push(text);
    },
    discard: async (paths) => {
      seen.discarded.push(...paths);
    },
    ...change,
  };
  return { seen, result: startAgent(start) };
}

test("the script goes into a file and one line is typed that reads it", async () => {
  const { seen, result } = run();
  assert.equal(await result, true);
  assert.deepEqual(seen.typed, [` . '${FILE}'\n`]);
  assert.deepEqual(seen.discarded, []);
});

test("nothing is typed before the shell can take it", async () => {
  let ready = (): void => {};
  const { seen, result } = run({ prompt: () => new Promise((resolve) => (ready = resolve)) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  // The files are made while the app waits.
  assert.deepEqual(seen.steps, ["keys", "script"]);
  ready();
  assert.equal(await result, true);
  assert.equal(seen.typed.length, 1);
});

test("a tab closed on the way leaves no file", async () => {
  for (const [after, files] of [["keys", [KEYS]], ["script", [KEYS, FILE]]] as const) {
    const { seen, result } = run({}, after);
    assert.equal(await result, false);
    assert.deepEqual(seen.typed, [], after);
    assert.deepEqual(seen.discarded, files, after);
  }
  // And one closed while the app waits for the prompt, with everything made.
  let open = true;
  const { seen, result } = run({
    goesOn: () => open,
    prompt: () => new Promise((resolve) => setTimeout(() => ((open = false), resolve()), 20)),
  });
  assert.equal(await result, false);
  assert.deepEqual([seen.typed, seen.discarded], [[], [KEYS, FILE]]);
});

test("a line that cannot be written leaves no file, and the reason is passed on", async () => {
  const { seen, result } = run({ type: () => Promise.reject(new Error("session not found")) });
  await assert.rejects(result, /session not found/);
  assert.deepEqual(seen.discarded, [KEYS, FILE]);
});

test("where no file can be made the script is typed", async () => {
  const { seen, result } = run({ writeScript: () => Promise.reject("no second channel") });
  assert.equal(await result, true);
  assert.deepEqual(seen.typed, [SCRIPT]);
  // It reads the keys itself.
  assert.deepEqual(seen.discarded, []);
});

test("a vault that is locked is no reason to type the script", async () => {
  const { seen, result } = run({ writeScript: () => Promise.reject("E_LOCKED: vault is locked") });
  assert.equal(await result, false);
  assert.deepEqual([seen.typed, seen.discarded], [[], [KEYS]]);
});

test("one line is typed as it is, and a tab with nothing to run types nothing", async () => {
  const line = run({ script: () => "agent\n", writeKeys: async () => undefined });
  assert.equal(await line.result, true);
  assert.deepEqual(line.seen.typed, ["agent\n"]);
  assert.ok(!line.seen.steps.includes("script"));

  const none = run({ script: () => "" });
  assert.equal(await none.result, true);
  assert.deepEqual([none.seen.typed, none.seen.discarded], [[], [KEYS]]);
});

test("a files' removal that fails hides no other error", async () => {
  const { result } = run({ discard: () => Promise.reject(new Error("host is gone")) }, "script");
  assert.equal(await result, false);
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("the wait ends with the prompt, and after its limit without one", async () => {
  const started = Date.now();
  let looks = 0;
  await firstPrompt(() => ++looks > 2, 5_000);
  assert.ok(Date.now() - started < 1_000);
  await firstPrompt(() => false, 60);
  assert.ok(Date.now() - started >= 60);
});
