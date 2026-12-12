// Backward compatibility of ../prefs.ts with the version that shipped: every
// exported getter and setter, against the record in ./shippedPrefs.ts. A
// preference that reads differently after an update changes the user's
// terminal without the user having done anything.
//
// Reading: a profile of the shipped version, started once on this version
// (which migrates it), reads exactly as it did. No exception.
// Writing: the same strings are stored, except the few listed below.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as prefs from "../prefs";
import { SHIPPED_GETTERS, SHIPPED_SETTERS } from "./shippedPrefs";

type Value = string | number | boolean;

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

/**
 * What a profile that is already migrated reads differently from the shipped
 * version, on purpose. A function returns the new value, or undefined where
 * the stored string still reads as it did.
 */
const READS_DIFFERENTLY_ONCE_MIGRATED: Record<string, (raw: string) => Value | undefined> = {
  // 13 and 1.25 were the defaults of an older version and read as the newer
  // defaults. After the migration they are what the user chose.
  getTerminalFontSize: (raw) => (Number(raw) === 13 ? 13 : undefined),
  getTerminalLineHeight: (raw) => (Number(raw) === 1.25 ? 1.25 : undefined),
  // The on/off key is no longer read: the migration moved it to the bell mode.
  getTerminalBell: () => false,
};

/**
 * Where a setter now stores something else, on purpose: [the argument, the
 * key now written, what is stored there (null: nothing)].
 */
const STORES_DIFFERENTLY: Record<
  string,
  ReadonlyArray<readonly [argument: Value, key: string, stored: string | null]>
> = {
  // A size is stored on the half pixel and a line height on 0.05, the steps
  // of the controls. Values between steps could only be typed into storage.
  setTerminalFontSize: [
    [12.7, "tethra.terminal.fontSize", "12.5"],
    [12.74, "tethra.terminal.fontSize", "12.5"],
    [12.75, "tethra.terminal.fontSize", "13"],
  ],
  setTerminalLineHeight: [[1.13, "tethra.terminal.lineHeight", "1.15"]],
  // The switch sets the bell mode, under a key of its own.
  setTerminalBell: [
    [true, "tethra.terminal.bellMode", "sound"],
    [false, "tethra.terminal.bellMode", "off"],
  ],
  // A duration the list does not offer was stored and then read as the
  // default. It is no longer stored.
  setIdleLockSecs: [[600, "tethra.vault.idleLockSecs", null]],
};

test("the record covers every getter and setter", () => {
  assert.deepEqual(SHIPPED_GETTERS.map((entry) => entry.getter).sort(), Object.keys(getters).sort());
  assert.deepEqual(SHIPPED_SETTERS.map((entry) => entry.setter).sort(), Object.keys(setters).sort());
});

for (const { getter, key, reads } of SHIPPED_GETTERS) {
  test(`${getter} reads a profile of the shipped version as that version did`, () => {
    for (const [raw, value] of reads) {
      localStorage.clear();
      if (raw !== null) localStorage.setItem(key, raw);
      // The first start on this version.
      prefs.migratePrefs(localStorage);
      assert.deepStrictEqual(getters[getter](), value, stored(key, raw));
    }
  });

  test(`${getter} reads a migrated profile the same way, but for the old defaults`, () => {
    const differs = READS_DIFFERENTLY_ONCE_MIGRATED[getter];
    let differences = 0;
    for (const [raw, value] of reads) {
      localStorage.clear();
      localStorage.setItem(prefs.PREFS_VERSION_KEY, String(prefs.PREFS_VERSION));
      if (raw !== null) localStorage.setItem(key, raw);
      const now = raw === null ? undefined : differs?.(raw);
      if (now !== undefined && now !== value) differences += 1;
      assert.deepStrictEqual(getters[getter](), now ?? value, stored(key, raw));
    }
    // An exception that no longer applies to any row has to go.
    assert.equal(differences > 0, differs !== undefined, `${getter}: rows that read differently`);
  });
}

for (const { setter, key, writes } of SHIPPED_SETTERS) {
  test(`${setter} stores what the shipped version stored`, () => {
    const changed = STORES_DIFFERENTLY[setter] ?? [];
    const used = new Set<Value>();
    for (const [argument, raw] of writes) {
      localStorage.clear();
      callSetter(setter, argument);
      const call = `${setter}(${JSON.stringify(argument)})`;
      const change = changed.find(([changedArgument]) => changedArgument === argument);
      if (change === undefined) {
        assert.deepStrictEqual(localStorage.getItem(key), raw, call);
        continue;
      }
      const [, changedKey, changedRaw] = change;
      used.add(argument);
      assert.deepStrictEqual(localStorage.getItem(changedKey), changedRaw, call);
      assert.notDeepStrictEqual(
        [changedKey, changedRaw],
        [key, raw],
        `${call} is listed as a difference and is none`,
      );
      // A new key: the old one is left as it was.
      if (changedKey !== key) assert.equal(localStorage.getItem(key), null, call);
    }
    assert.equal(used.size, changed.length, `${setter}: every listed difference is in the record`);
  });
}
