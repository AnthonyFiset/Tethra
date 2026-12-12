// pure/optionKey.ts: which Option key is Meta, the ASCII characters that some
// layouts only reach through Option, and the characters a chord comes to.
import assert from "node:assert/strict";
import { test } from "node:test";

import { optionAction, optionKeyAction, trackOption, type OptionState } from "../optionKey";
import { chordEvent, isMeta, OPTION_CHORDS, OPTION_SETTINGS } from "./optionVectors";

const held = (side: "left" | "right" | "both" | "unknown"): OptionState => ({
  left: side === "left" || side === "both",
  right: side === "right" || side === "both",
});

test("every chord of the shared table, under every setting and with either Option key", () => {
  assert.deepEqual(OPTION_SETTINGS, ["meta", "compose", "leftMeta", "rightMeta"]);
  for (const setting of OPTION_SETTINGS) {
    for (const side of ["left", "right"] as const) {
      for (const chord of OPTION_CHORDS) {
        const sends = chord.always || isMeta(setting, side) ? chord.meta : chord.compose;
        assert.deepEqual(
          optionKeyAction(chordEvent(chord), setting, held(side)),
          sends === undefined ? { compose: true } : { send: sends },
          `${setting}, ${side}: ${chord.name}`,
        );
      }
    }
  }
});

test("the shared table has the characters that a keyboard can only give with Option", () => {
  // What a German keyboard has no other key for.
  const german = OPTION_CHORDS.filter(({ name }) => name.startsWith("German")).map(({ meta }) => meta);
  for (const char of "@[]{}|\\") assert.ok(german.includes(char), char);
});

test("a side that is not known counts as the left one, and so do both together", () => {
  const optionB = { key: "∫", code: "KeyB", keyCode: 66, altKey: true, shiftKey: false, ctrlKey: false, metaKey: false };
  for (const side of ["left", "unknown", "both"] as const) {
    assert.deepEqual(optionKeyAction(optionB, "leftMeta", held(side)), { send: "\u001bb" }, side);
    assert.deepEqual(optionKeyAction(optionB, "rightMeta", held(side)), { compose: true }, side);
  }
  assert.deepEqual(optionKeyAction(optionB, "leftMeta"), { send: "\u001bb" });
});

test("the keys that are down follow keydown and keyup, and a missed keyup is made good", () => {
  const state = held("unknown");
  const event = (type: string, code: string, altKey: boolean) => trackOption(state, { type, code, altKey });

  event("keydown", "AltLeft", true);
  assert.deepEqual(state, held("left"));
  event("keydown", "KeyB", true);
  assert.deepEqual(state, held("left"), "another key changes nothing while Option is held");
  event("keydown", "AltRight", true);
  assert.deepEqual(state, held("both"));
  event("keyup", "AltLeft", true);
  assert.deepEqual(state, held("right"));

  // Any event that says no Option is held is right about it.
  event("keydown", "KeyA", false);
  assert.deepEqual(state, held("unknown"));
  event("keydown", "AltRight", true);
  event("keyup", "AltLeft", false);
  assert.deepEqual(state, held("unknown"));
});

test("a key event that is no Option chord is left alone", () => {
  const plain = { key: "b", code: "KeyB", altKey: false, ctrlKey: false, metaKey: false };
  const state = held("left");
  assert.deepEqual(optionAction(plain, "meta", state), { kind: "none" });
  assert.deepEqual(optionAction({ ...plain, altKey: true, metaKey: true }, "meta", state), { kind: "none" });
  assert.deepEqual(optionAction({ ...plain, key: "Alt", code: "AltLeft", altKey: true }, "meta", state), {
    kind: "none",
  });
});

test("a key with a name has nothing to compose; an accent has", () => {
  const chord = (key: string, code: string) => ({ key, code, altKey: true, ctrlKey: false, metaKey: false });
  const state = held("left");
  for (const name of ["ArrowUp", "Enter", "F5", "Delete", "Tab"]) {
    assert.deepEqual(optionAction(chord(name, name), "compose", state), { kind: "meta" }, name);
    // It has a form of its own with Option, which is the caller's to know.
    assert.equal(
      optionKeyAction({ ...chord(name, name), keyCode: 0, shiftKey: false }, "compose", state),
      null,
      name,
    );
  }
  assert.deepEqual(optionAction(chord("Dead", "KeyN"), "compose", state), { kind: "compose" });
});

test("word motions are for Option alone", () => {
  const key = (name: string, extra: object = {}) => ({
    key: name,
    code: name,
    keyCode: 0,
    altKey: true,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...extra,
  });
  for (const setting of OPTION_SETTINGS) {
    assert.deepEqual(optionKeyAction(key("ArrowLeft"), setting), { send: "\u001bb" });
    assert.deepEqual(optionKeyAction(key("Backspace"), setting), { send: "\u001b\u007f" });
    // With Shift an arrow selects.
    assert.equal(optionKeyAction(key("ArrowLeft", { shiftKey: true }), setting), null);
    assert.equal(optionKeyAction(key("ArrowRight", { ctrlKey: true }), setting), null);
  }
});

test("an event that says only where the key is still gives its character", () => {
  const made = (code: string, extra: object = {}) => ({
    key: "¬",
    code,
    keyCode: 0,
    altKey: true,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...extra,
  });
  assert.deepEqual(optionKeyAction(made("KeyL"), "meta"), { send: "\u001bl" });
  assert.deepEqual(optionKeyAction(made("KeyL", { shiftKey: true }), "meta"), { send: "\u001bL" });
  assert.deepEqual(optionKeyAction(made("KeyL", { ctrlKey: true }), "meta"), { send: "\u001b\u000c" });
  assert.deepEqual(optionKeyAction(made("Minus", { shiftKey: true }), "meta"), { send: "\u001b_" });
  // Only the key code: an event made up by the app.
  assert.deepEqual(optionKeyAction(made("", { keyCode: 76 }), "meta"), { send: "\u001bl" });
  assert.deepEqual(optionKeyAction(made("", { keyCode: 190 }), "meta"), { send: "\u001b." });
  // A layout may have a plain space on Option+Space: no character of its own.
  assert.deepEqual(optionKeyAction({ ...made("Space", { keyCode: 32 }), key: " " }, "meta"), { send: "\u001b " });
  // A key that a US keyboard does not have, and one with Ctrl that is no letter.
  assert.equal(optionKeyAction(made("IntlRo"), "meta"), null);
  assert.equal(optionKeyAction(made("BracketLeft", { ctrlKey: true }), "meta"), null);
});
