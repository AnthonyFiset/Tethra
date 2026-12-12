import assert from "node:assert/strict";
import { test } from "node:test";

import type { TerminalEnginePref } from "../../../lib/prefs";
import { resolveTerminalEngine } from "../../../terminal/nativeMetal";
import { engineText } from "../engine";

const CHOICES: readonly TerminalEnginePref[] = ["auto", "native-metal", "xterm"];
const ON_OFF = [true, false];

test("the engine the row names is the one a new tab gets", () => {
  for (const pref of CHOICES) {
    for (const blocks of ON_OFF) {
      for (const metal of ON_OFF) {
        const text = engineText(pref, blocks, metal);
        const { engine } = resolveTerminalEngine(pref, blocks, metal);
        const native = /use the native Metal engine/.test(text?.status ?? "");
        assert.equal(native, engine === "native-metal", `${pref}, blocks ${blocks}, metal ${metal}`);
      }
    }
  }
});

test("there is a choice only where choosing changes something", () => {
  for (const pref of CHOICES) {
    assert.equal(engineText(pref, true, true)?.options, undefined, `${pref} with the prompt box on`);
    assert.equal(engineText(pref, false, false)?.options, undefined, `${pref} without Metal`);
    assert.deepEqual(Object.keys(engineText(pref, false, true)?.options ?? {}), CHOICES);
  }
});

test("a machine without the native engine hears of it only when it was chosen", () => {
  assert.equal(engineText("auto", false, false), undefined);
  assert.equal(engineText("xterm", true, false), undefined);
  assert.match(engineText("native-metal", false, false)?.detail ?? "", /not available/);
});

test("with the prompt box on the row says what to turn off", () => {
  assert.match(engineText("native-metal", true, true)?.detail ?? "", /Turn them off/);
});

test("where the native engine can be chosen, the row says what it lacks", () => {
  const detail = engineText("auto", false, true)?.detail ?? "";
  assert.match(detail, /colors of Tethra Dark/);
  assert.match(detail, /input methods/);
});
