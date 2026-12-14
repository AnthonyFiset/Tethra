// Which sessions hosts go on with (../keptSessions.ts).
import assert from "node:assert/strict";
import test from "node:test";

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  },
  window: { addEventListener: () => undefined, removeEventListener: () => undefined },
});

const { countKnown, knownSnapshot, lacksTmux, noteKnown, noteTmux, parseKnown, subscribeKnown } =
  await import("../keptSessions");

const onHost = (hostId: string): number =>
  countKnown(parseKnown(knownSnapshot()), new Set()).get(hostId) ?? 0;

test("a host without tmux keeps no session, however often a tab connects to it", () => {
  let heard = 0;
  const stop = subscribeKnown(() => {
    heard += 1;
  });
  noteKnown("box", "tethra-one");
  noteKnown("other", "tethra-two");
  assert.equal(onHost("box"), 1);

  // The host is asked once the tab is connected.
  heard = 0;
  noteTmux("box", false);
  assert.ok(heard > 0, "what shows it hears of it");
  assert.equal(lacksTmux("box"), true);
  assert.equal(onHost("box"), 0);
  noteKnown("box", "tethra-three");
  assert.equal(onHost("box"), 0);
  assert.equal(onHost("other"), 1);

  // tmux has been installed meanwhile.
  noteTmux("box", true);
  assert.equal(lacksTmux("box"), false);
  noteKnown("box", "tethra-four");
  assert.equal(onHost("box"), 1);
  stop();
});

test("a host that has tmux, as most do, changes nothing", () => {
  noteKnown("usual", "tethra-five");
  const before = knownSnapshot();
  noteTmux("usual", true);
  assert.equal(knownSnapshot(), before);
  assert.equal(onHost("usual"), 1);
});
