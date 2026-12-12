// pure/optionKey.ts: Option as Meta, as the compose key, or one of each by
// side, and the ASCII characters some layouts only reach through Option.
import assert from "node:assert/strict";
import { test } from "node:test";

import { optionAction, trackOption } from "../optionKey";

test("Option key policy: meta, compose, per-side, and ASCII on the Option layer", () => {
  const state = { left: false, right: false };
  const chord = (
    key: string,
    code: string,
    extra: Partial<{ ctrlKey: boolean; metaKey: boolean }> = {},
  ) => ({ key, code, altKey: true, ctrlKey: false, metaKey: false, ...extra });

  trackOption(state, { type: "keydown", code: "AltLeft", altKey: true });
  assert.deepEqual(optionAction(chord("∫", "KeyB"), "meta", state), { kind: "meta" }); // US Option+B
  assert.deepEqual(optionAction(chord("@", "KeyL"), "meta", state), { kind: "ascii", char: "@" }); // German Option+L
  assert.deepEqual(optionAction(chord("|", "Digit7"), "meta", state), { kind: "ascii", char: "|" });
  assert.deepEqual(optionAction(chord("@", "Digit2"), "meta", state), { kind: "ascii", char: "@" }); // Spanish
  assert.deepEqual(optionAction(chord("Dead", "KeyE"), "meta", state), { kind: "meta" });
  assert.deepEqual(optionAction(chord("∫", "KeyB"), "compose", state), { kind: "compose" });
  assert.deepEqual(optionAction(chord("∫", "KeyB"), "leftMeta", state), { kind: "meta" });
  assert.deepEqual(optionAction(chord("∫", "KeyB"), "rightMeta", state), { kind: "compose" });

  trackOption(state, { type: "keyup", code: "AltLeft", altKey: false });
  trackOption(state, { type: "keydown", code: "AltRight", altKey: true });
  assert.deepEqual(optionAction(chord("é", "KeyE"), "leftMeta", state), { kind: "compose" });
  assert.deepEqual(optionAction(chord("∫", "KeyB"), "rightMeta", state), { kind: "meta" });
  assert.deepEqual(optionAction(chord("ArrowLeft", "ArrowLeft"), "compose", state), { kind: "compose" });
  assert.deepEqual(
    optionAction({ key: "b", code: "KeyB", altKey: false, ctrlKey: false, metaKey: false }, "meta", state),
    { kind: "none" },
  );

  // A keyup that was missed is recovered from the next event without Option.
  trackOption(state, { type: "keydown", code: "KeyA", altKey: false });
  assert.deepEqual(state, { left: false, right: false });
});
