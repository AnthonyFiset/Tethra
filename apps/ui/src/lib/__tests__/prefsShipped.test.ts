// Backward compatibility of ../prefs.ts with the version that shipped: every
// exported getter and setter, against the record in ./shippedPrefs.ts. A
// preference that reads differently after an update changes the user's
// terminal without the user having done anything.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as prefs from "../prefs";
import { SHIPPED_GETTERS, SHIPPED_SETTERS } from "./shippedPrefs";

// Listed by name, not looked up on the module: if an exported function is
// renamed or removed, this file stops type-checking.
const getters: Record<string, () => string | number | boolean> = {
  getLandingPref: prefs.getLandingPref,
  getTerminalFontSize: prefs.getTerminalFontSize,
  getTerminalLigatures: prefs.getTerminalLigatures,
  getTerminalCursorBlink: prefs.getTerminalCursorBlink,
  getTerminalCopyOnSelect: prefs.getTerminalCopyOnSelect,
  getTerminalBlocksUi: prefs.getTerminalBlocksUi,
  getTerminalEnginePref: prefs.getTerminalEnginePref,
  getTerminalFontFamily: prefs.getTerminalFontFamily,
  getTerminalLineHeight: prefs.getTerminalLineHeight,
  getTerminalCursorStyle: prefs.getTerminalCursorStyle,
  getTerminalScrollback: prefs.getTerminalScrollback,
  getTerminalBell: prefs.getTerminalBell,
  getNotifyWaiting: prefs.getNotifyWaiting,
  getNotifyDone: prefs.getNotifyDone,
  getNotifyFailed: prefs.getNotifyFailed,
  getDefaultShell: prefs.getDefaultShell,
  getLoginShell: prefs.getLoginShell,
  getIdleLockSecs: prefs.getIdleLockSecs,
  getMaterialPref: prefs.getMaterialPref,
  getChromeOpacity: prefs.getChromeOpacity,
  getTerminalOpacity: prefs.getTerminalOpacity,
};

const setters: Record<string, (value: never) => void> = {
  setLandingPref: prefs.setLandingPref,
  setTerminalFontSize: prefs.setTerminalFontSize,
  setTerminalLigatures: prefs.setTerminalLigatures,
  setTerminalCursorBlink: prefs.setTerminalCursorBlink,
  setTerminalCopyOnSelect: prefs.setTerminalCopyOnSelect,
  setTerminalBlocksUi: prefs.setTerminalBlocksUi,
  setTerminalEnginePref: prefs.setTerminalEnginePref,
  setTerminalFontFamily: prefs.setTerminalFontFamily,
  setTerminalLineHeight: prefs.setTerminalLineHeight,
  setTerminalCursorStyle: prefs.setTerminalCursorStyle,
  setTerminalScrollback: prefs.setTerminalScrollback,
  setTerminalBell: prefs.setTerminalBell,
  setNotifyWaiting: prefs.setNotifyWaiting,
  setNotifyDone: prefs.setNotifyDone,
  setNotifyFailed: prefs.setNotifyFailed,
  setDefaultShell: prefs.setDefaultShell,
  setLoginShell: prefs.setLoginShell,
  setIdleLockSecs: prefs.setIdleLockSecs,
  setMaterialPref: prefs.setMaterialPref,
  setChromeOpacity: prefs.setChromeOpacity,
  setTerminalOpacity: prefs.setTerminalOpacity,
};

function callSetter(name: string, argument: string | number | boolean): void {
  (setters[name] as (value: unknown) => void)(argument);
}

/** `key = "raw"`, for an assertion message. */
function stored(key: string, raw: string | null): string {
  return `${key} ${raw === null ? "absent" : `= ${JSON.stringify(raw)}`}`;
}

test("the record covers every getter and setter", () => {
  assert.deepEqual(SHIPPED_GETTERS.map((entry) => entry.getter).sort(), Object.keys(getters).sort());
  assert.deepEqual(SHIPPED_SETTERS.map((entry) => entry.setter).sort(), Object.keys(setters).sort());
});

for (const { getter, key, reads } of SHIPPED_GETTERS) {
  test(`${getter} reads a stored value as the shipped version did`, () => {
    for (const [raw, value] of reads) {
      localStorage.clear();
      if (raw !== null) localStorage.setItem(key, raw);
      assert.deepStrictEqual(getters[getter](), value, stored(key, raw));
    }
  });
}

for (const { setter, key, writes } of SHIPPED_SETTERS) {
  test(`${setter} stores what the shipped version stored`, () => {
    for (const [argument, raw] of writes) {
      localStorage.clear();
      callSetter(setter, argument);
      assert.deepStrictEqual(
        localStorage.getItem(key),
        raw,
        `${setter}(${JSON.stringify(argument)})`,
      );
    }
  });
}
