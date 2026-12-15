// The preference store (../prefs.ts): the typed registry, the one-time
// migration, change notification inside a window and between windows, and
// storage that fails. What the shipped getters and setters did is pinned in
// prefsShipped.test.ts, and the first start on a shipped profile in
// prefsStartup.test.ts.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { createElement, type ReactElement } from "react";
// The build of the renderer that needs no Node built-in, as in the app.
import { renderToString } from "react-dom/server.browser";

import {
  adjustFontSize,
  createPrefStore,
  DEFAULTS,
  getIdleLockSecs,
  getPref,
  getPromptRow,
  getTerminalBell,
  getTerminalFontSize,
  getTerminalLineHeight,
  migratePrefs,
  PREF_NAMES,
  PREFS,
  PREFS_VERSION_KEY,
  resetPref,
  resetTerminalPrefs,
  setIdleLockSecs,
  setPref,
  setTerminalBell,
  setTerminalBlocksUi,
  setTerminalFontSize,
  setTerminalLineHeight,
  subscribePref,
  subscribeTerminalBlocksUi,
  usePref,
  windowLinks,
  type PrefName,
  type PrefStorage,
} from "../prefs";
import { SHIPPED_PROFILE, SHIPPED_PROFILE_MIGRATED } from "./shippedProfile";

const FONT_SIZE = "tethra.terminal.fontSize";
const LINE_HEIGHT = "tethra.terminal.lineHeight";
const BELL = "tethra.terminal.bell";
const BELL_MODE = "tethra.terminal.bellMode";
/** A profile that needs no migration. */
const MIGRATED = { [PREFS_VERSION_KEY]: "1" };

beforeEach(() => {
  localStorage.clear();
});

/** A storage of its own, with a way to look at everything in it. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    clear: () => items.clear(),
    dump: () => Object.fromEntries([...items].sort(([a], [b]) => a.localeCompare(b))),
  };
}

/** Stands in for the `storage` events of a browser window. */
function storageEvents() {
  type Listener = (event: { key: string | null; storageArea: unknown }) => void;
  const listeners: Listener[] = [];
  return {
    source: {
      addEventListener(_type: "storage", listener: Listener): void {
        listeners.push(listener);
      },
    },
    listeners,
    /** What the browser raises in the other windows after a write (or a clear: null). */
    raise(key: string | null, storageArea: unknown = localStorage): void {
      for (const listener of listeners) listener({ key, storageArea });
    },
  };
}

/** The names a subscriber is told, in order. */
function recorder(): { names: PrefName[]; listener: (name: PrefName) => void } {
  const names: PrefName[] = [];
  return { names, listener: (name) => names.push(name) };
}

/**
 * Resolves when everything posted on a channel has arrived. A timer alone
 * does not say so: on a busy machine the process can be held up for longer
 * than the timer, which then fires before the event loop has looked at the
 * channel. The wait ends on the turn of the loop after the timer, and that
 * turn passes the channel first.
 */
function delivered(): Promise<void> {
  return new Promise((resolve) => setTimeout(() => setImmediate(resolve), 25));
}

// ─── The defects this store removes ─────────────────────────────────────────

test("font size 13 is a value like any other", () => {
  setTerminalFontSize(13);
  assert.equal(getTerminalFontSize(), 13);
});

test("line height 1.25 is a value like any other", () => {
  setTerminalLineHeight(1.25);
  assert.equal(getTerminalLineHeight(), 1.25);
});

test("one zoom step up from 12 is 13, and one step down from 14 is 13", () => {
  setTerminalFontSize(12);
  setTerminalFontSize(getTerminalFontSize() + 1);
  assert.equal(getTerminalFontSize(), 13);
  setTerminalFontSize(14);
  setTerminalFontSize(getTerminalFontSize() - 1);
  assert.equal(getTerminalFontSize(), 13);
});

// ─── Migration ──────────────────────────────────────────────────────────────

test("migration of an empty profile records the version and nothing else", () => {
  const storage = memoryStorage();
  migratePrefs(storage);
  assert.deepEqual(storage.dump(), { [PREFS_VERSION_KEY]: "1" });
});

test("migration rewrites the old defaults 13 and 1.25", () => {
  const storage = memoryStorage({ [FONT_SIZE]: "13", [LINE_HEIGHT]: "1.25" });
  migratePrefs(storage);
  assert.deepEqual(storage.dump(), {
    [PREFS_VERSION_KEY]: "1",
    [FONT_SIZE]: "12.5",
    [LINE_HEIGHT]: "1",
  });
});

test("migration rewrites every spelling of 13 and 1.25 the shipped version remapped", () => {
  for (const raw of ["13", "13.0", " 13 ", "1.3e1"]) {
    const storage = memoryStorage({ [FONT_SIZE]: raw });
    migratePrefs(storage);
    assert.equal(storage.getItem(FONT_SIZE), "12.5", JSON.stringify(raw));
  }
  for (const raw of ["1.25", "1.250", "1.25 "]) {
    const storage = memoryStorage({ [LINE_HEIGHT]: raw });
    migratePrefs(storage);
    assert.equal(storage.getItem(LINE_HEIGHT), "1", JSON.stringify(raw));
  }
  // Neighbours were never remapped and are left as stored.
  const near = memoryStorage({ [FONT_SIZE]: "13.5", [LINE_HEIGHT]: "1.251" });
  migratePrefs(near);
  assert.deepEqual(near.dump(), {
    [PREFS_VERSION_KEY]: "1",
    [FONT_SIZE]: "13.5",
    [LINE_HEIGHT]: "1.251",
  });
});

test("migration turns the bell switch into a bell mode, and only when it was on", () => {
  for (const raw of ["1", "true"]) {
    const on = memoryStorage({ [BELL]: raw });
    migratePrefs(on);
    assert.deepEqual(on.dump(), { [PREFS_VERSION_KEY]: "1", [BELL]: raw, [BELL_MODE]: "sound" });
  }
  for (const raw of ["0", "false", "", "yes"]) {
    const off = memoryStorage({ [BELL]: raw });
    migratePrefs(off);
    assert.deepEqual(off.dump(), { [PREFS_VERSION_KEY]: "1", [BELL]: raw });
  }
  const chosen = memoryStorage({ [BELL]: "1", [BELL_MODE]: "visual" });
  migratePrefs(chosen);
  assert.equal(chosen.getItem(BELL_MODE), "visual", "a mode already chosen is kept");
});

test("migration run twice leaves the storage of the first run", () => {
  const storage = memoryStorage({ [FONT_SIZE]: "13", [LINE_HEIGHT]: "1.25", [BELL]: "true" });
  migratePrefs(storage);
  const once = storage.dump();
  migratePrefs(storage);
  assert.deepEqual(storage.dump(), once);
});

test("a migrated profile is not migrated again: a stored 13 stays 13", () => {
  const profile = { ...MIGRATED, [FONT_SIZE]: "13", [LINE_HEIGHT]: "1.25", [BELL]: "1" };
  const storage = memoryStorage(profile);
  migratePrefs(storage);
  assert.deepEqual(storage.dump(), profile);
  const store = createPrefStore({ storage });
  assert.equal(store.get("fontSize"), 13);
  assert.equal(store.get("lineHeight"), 1.25);
  assert.equal(store.get("bellMode"), "off");
});

test("migration takes an unreadable version for none and leaves a later one alone", () => {
  const garbled = memoryStorage({ [PREFS_VERSION_KEY]: "abc", [FONT_SIZE]: "13" });
  migratePrefs(garbled);
  assert.deepEqual(garbled.dump(), { [PREFS_VERSION_KEY]: "1", [FONT_SIZE]: "12.5" });

  const later = memoryStorage({ [PREFS_VERSION_KEY]: "2", [FONT_SIZE]: "13" });
  migratePrefs(later);
  assert.deepEqual(later.dump(), { [PREFS_VERSION_KEY]: "2", [FONT_SIZE]: "13" });
});

test("migration of a full profile of the shipped version changes three values and adds the version", () => {
  const storage = memoryStorage({ ...SHIPPED_PROFILE });
  migratePrefs(storage);
  assert.deepEqual(storage.dump(), { ...SHIPPED_PROFILE_MIGRATED });
});

test("a store migrates the profile it is opened on", () => {
  const storage = memoryStorage({ [FONT_SIZE]: "13" });
  const opened = createPrefStore({ storage });
  assert.equal(opened.get("fontSize"), 12.5);
  assert.equal(storage.getItem(PREFS_VERSION_KEY), "1");
  opened.set("fontSize", 13);
  assert.equal(createPrefStore({ storage }).get("fontSize"), 13, "13 survives the next start");
});

test("what is chosen after the storage was cleared is not migrated at the next start", () => {
  const storage = memoryStorage({ ...MIGRATED, [FONT_SIZE]: "16" });
  const store = createPrefStore({ storage });

  // Cleared in this window, which hears no event of its own clear. The
  // version went with everything else, and a profile without one is taken
  // for an old one.
  storage.clear();
  store.set("fontSize", 13);
  store.set("lineHeight", 1.25);

  const next = createPrefStore({ storage });
  assert.equal(next.get("fontSize"), 13);
  assert.equal(next.get("lineHeight"), 1.25);
  assert.deepEqual(storage.dump(), {
    [PREFS_VERSION_KEY]: "1",
    [FONT_SIZE]: "13",
    [LINE_HEIGHT]: "1.25",
  });
});

test("nor is what is chosen after another window cleared the storage", () => {
  const storage = memoryStorage({ ...MIGRATED, [FONT_SIZE]: "16" });
  const store = createPrefStore({ storage });
  storage.clear();
  store.changedElsewhere(null);
  assert.equal(store.get("fontSize"), 12.5);
  store.set("fontSize", 13);
  assert.equal(createPrefStore({ storage }).get("fontSize"), 13);
});

// ─── The registry ───────────────────────────────────────────────────────────

test("every preference has a key of its own under tethra. and its default", () => {
  const keys = PREF_NAMES.map((name) => PREFS[name].key);
  assert.equal(new Set(keys).size, keys.length, "no two preferences share a key");
  for (const key of keys) {
    assert.match(key, /^tethra\.[a-z]+(\.[A-Za-z0-9]+)?$/);
    assert.notEqual(key, PREFS_VERSION_KEY);
    assert.notEqual(key, BELL, "the old bell key is not a preference any more");
  }
  // DEFAULTS is the one place a default is written down. `bell` is the
  // exception: it is the old on/off view of `bellMode`.
  assert.deepEqual(Object.keys(DEFAULTS).sort(), [...PREF_NAMES, "bell"].sort());
  for (const name of PREF_NAMES) {
    assert.equal(PREFS[name].def, DEFAULTS[name], name);
    assert.equal(getPref(name), DEFAULTS[name], `${name} on an empty profile`);
  }
});

test("the preferences other parts of the app rely on: names, keys, defaults, values", () => {
  const contract: Array<
    [name: PrefName, key: string, def: string | number | boolean, options?: readonly (string | number)[]]
  > = [
    ["terminalTheme", "tethra.theme.id", "tethra-dark"],
    ["terminalThemeDark", "tethra.theme.dark", "tethra-dark"],
    ["terminalThemeLight", "tethra.theme.light", "tethra-light"],
    ["followSystemTheme", "tethra.theme.followSystem", false],
    ["fontFamily", "tethra.terminal.fontFamily", "JetBrains Mono Variable"],
    ["fontFallback", "tethra.terminal.fontFallback", ""],
    ["fontWeight", "tethra.terminal.fontWeight", 400, [300, 400, 500, 600]],
    ["fontWeightBold", "tethra.terminal.fontWeightBold", 700, [600, 700, 800]],
    ["fontSmoothing", "tethra.terminal.fontSmoothing", "thin", ["thin", "system"]],
    ["contrast", "tethra.terminal.contrast", "named", ["named", "all", "off"]],
    ["bellMode", "tethra.terminal.bellMode", "off", ["off", "visual", "sound"]],
    ["osc52", "tethra.terminal.osc52", "write", ["off", "write", "readWrite"]],
    ["optionKey", "tethra.terminal.optionKey", "meta", ["meta", "compose", "leftMeta", "rightMeta"]],
    ["confirmMultilinePaste", "tethra.terminal.confirmMultilinePaste", true],
    ["linkOpen", "tethra.terminal.linkOpen", "cmdClick", ["cmdClick", "click"]],
    [
      "fileEditor",
      "tethra.terminal.fileEditor",
      "textEditor",
      ["textEditor", "vscode", "cursor", "zed", "finder"],
    ],
    ["screenReaderMode", "tethra.terminal.screenReaderMode", false],
    ["unicodeWidths", "tethra.terminal.unicodeWidths", "legacy", ["legacy", "clusters"]],
    ["kittyKeyboard", "tethra.terminal.kittyKeyboard", false],
    ["newTabFolder", "tethra.sessions.newTabFolder", "current", ["current", "home"]],
    ["closeTabOnExit", "tethra.sessions.closeTabOnExit", "clean", ["clean", "always", "never"]],
    ["closeRunning", "tethra.sessions.closeRunning", "ask", ["ask", "detach", "end"]],
    ["restoreWorkspace", "tethra.sessions.restoreWorkspace", true],
    ["restoreHistoryRows", "tethra.sessions.restoreHistoryRows", 5000],
    ["clearTerminalsOnLock", "tethra.sessions.clearTerminalsOnLock", false],
    ["blockStickyHeader", "tethra.terminal.blockStickyHeader", true],
    ["blockSpacing", "tethra.terminal.blockSpacing", "comfortable", ["comfortable", "compact"]],
    ["inputSuggestions", "tethra.terminal.inputSuggestions", true],
    ["inputCompletionMenu", "tethra.terminal.inputCompletionMenu", true],
    ["metalLayer", "tethra.terminal.metalLayer", "above", ["above", "below"]],
  ];
  for (const [name, key, def, options] of contract) {
    assert.equal(PREFS[name].key, key, name);
    assert.equal(getPref(name), def, name);
    assert.deepEqual((PREFS[name] as { options?: readonly unknown[] }).options, options, name);
  }
  assert.equal("minimumContrast" in PREFS, false, "contrast is a mode, not a ratio");
});

test("every value of a choice can be set, read back and found in storage", () => {
  const choices: PrefName[] = [];
  for (const name of PREF_NAMES) {
    const spec = PREFS[name] as { key: string; options?: readonly (string | number)[] };
    if (!spec.options) continue;
    choices.push(name);
    for (const option of spec.options) {
      setPref(name, option as never);
      assert.equal(getPref(name), option, `${name} = ${option}`);
      assert.equal(localStorage.getItem(spec.key), String(option));
    }
    const last = getPref(name);
    setPref(name, "no such value" as never);
    setPref(name, 12345 as never);
    assert.equal(getPref(name), last, `${name} ignores a value it does not have`);
  }
  // The loop found the choices: both kinds, of names and of numbers.
  for (const name of ["landing", "optionKey", "closeRunning", "fontWeight", "idleLockSecs"] as const) {
    assert.ok(choices.includes(name), name);
  }
});

test("every on/off preference is stored as 1 or 0 and reads true and false too", () => {
  const switches: PrefName[] = [];
  for (const name of PREF_NAMES) {
    if (typeof DEFAULTS[name] !== "boolean") continue;
    switches.push(name);
    const { key } = PREFS[name];
    setPref(name, true as never);
    assert.equal(localStorage.getItem(key), "1", name);
    assert.equal(getPref(name), true, name);
    setPref(name, false as never);
    assert.equal(localStorage.getItem(key), "0", name);
    assert.equal(getPref(name), false, name);
    localStorage.setItem(key, "true");
    assert.equal(getPref(name), true, name);
    localStorage.setItem(key, "false");
    assert.equal(getPref(name), false, name);
  }
  for (const name of ["blocksUi", "cursorBlink", "confirmMultilinePaste", "restoreWorkspace"] as const) {
    assert.ok(switches.includes(name), name);
  }
});

test("a new on/off preference with a stored string it cannot read gives its default", () => {
  for (const name of [
    "confirmMultilinePaste",
    "restoreWorkspace",
    "kittyKeyboard",
    "blockStickyHeader",
    "inputSuggestions",
    "followSystemTheme",
  ] as const) {
    for (const raw of ["maybe", "", "TRUE", " 1", "2"]) {
      localStorage.setItem(PREFS[name].key, raw);
      assert.equal(getPref(name), DEFAULTS[name], `${name} = ${JSON.stringify(raw)}`);
    }
  }
});

test("numbers are clamped to the range and snapped to the step when written", () => {
  const cases: Array<
    [name: "fontSize" | "lineHeight" | "scrollback" | "restoreHistoryRows", value: number, stored: string]
  > = [
    ["fontSize", 12.74, "12.5"],
    ["fontSize", 12.75, "13"],
    ["fontSize", 30, "24"],
    ["fontSize", 5, "10"],
    ["lineHeight", 1.149, "1.15"],
    ["lineHeight", 1.15, "1.15"],
    ["lineHeight", 1.35, "1.35"],
    ["lineHeight", 1.45, "1.45"],
    ["lineHeight", 2.4, "2"],
    ["lineHeight", 0.2, "1"],
    ["scrollback", 1234.6, "1235"],
    ["scrollback", 5, "1000"],
    ["restoreHistoryRows", 0, "0"],
    ["restoreHistoryRows", -3, "0"],
    ["restoreHistoryRows", 2_000_000, "100000"],
  ];
  for (const [name, value, stored] of cases) {
    localStorage.clear();
    setPref(name, value);
    assert.equal(localStorage.getItem(PREFS[name].key), stored, `${name} ${value}`);
    assert.equal(getPref(name), Number(stored), `${name} ${value}`);
  }
});

test("every step of the font size and the line height is stored exactly", () => {
  assert.deepEqual([PREFS.fontSize.min, PREFS.fontSize.max, PREFS.fontSize.step], [10, 24, 0.5]);
  assert.deepEqual([PREFS.lineHeight.min, PREFS.lineHeight.max, PREFS.lineHeight.step], [1, 2, 0.05]);
  for (let size = 10; size <= 24; size += 0.5) {
    setPref("fontSize", size);
    assert.equal(getPref("fontSize"), size);
    assert.equal(localStorage.getItem(FONT_SIZE), String(size));
  }
  // Counted in whole steps, so the loop itself adds no rounding error.
  for (let step = 0; step <= 20; step++) {
    const height = Number((1 + step * 0.05).toFixed(2));
    setPref("lineHeight", height);
    assert.equal(getPref("lineHeight"), height);
    assert.equal(localStorage.getItem(LINE_HEIGHT), String(height));
  }
});

test("a value the preference cannot hold is ignored", () => {
  const told = recorder();
  const stop = subscribePref("*", told.listener);
  setPref("fontSize", 15);
  setPref("fontSize", Number.NaN);
  setPref("fontSize", Number.POSITIVE_INFINITY);
  setPref("fontSize", Number.NEGATIVE_INFINITY);
  setPref("fontSize", "16" as never);
  setPref("ligatures", "yes" as never);
  setPref("osc52", "everything" as never);
  setPref("fontWeight", 450 as never);
  setPref("terminalTheme", "Not An Id");
  setPref("defaultShell", 7 as never);
  stop();
  assert.equal(getPref("fontSize"), 15);
  assert.equal(getPref("ligatures"), false);
  assert.equal(getPref("osc52"), "write");
  assert.equal(getPref("fontWeight"), 400);
  assert.equal(getPref("terminalTheme"), "tethra-dark");
  assert.equal(getPref("defaultShell"), "");
  assert.deepEqual(told.names, ["fontSize"]);
});

test("a stored string that cannot be read gives the default and stays in storage", () => {
  const unreadable: Array<[name: PrefName, raw: string]> = [
    ["fontSize", "huge"],
    ["fontSize", "99"],
    ["osc52", "readwrite"],
    ["optionKey", "alt"],
    ["fontWeight", "450"],
    ["fontWeight", ""],
    ["terminalTheme", "../../etc"],
    ["terminalTheme", "x".repeat(65)],
    ["restoreHistoryRows", "-1"],
    ["restoreHistoryRows", ""],
    ["closeRunning", "kill"],
  ];
  for (const [name, raw] of unreadable) {
    const { key } = PREFS[name];
    localStorage.setItem(key, raw);
    assert.equal(getPref(name), DEFAULTS[name], `${name} = ${JSON.stringify(raw)}`);
    assert.equal(localStorage.getItem(key), raw, "reading does not rewrite");
  }
});

test("a font name cannot end the quotes it is put in", () => {
  const key = PREFS.fontFamily.key;
  setPref("fontFamily", 'Menlo"');
  assert.equal(localStorage.getItem(key), "Menlo");
  setPref("fontFamily", '"\\');
  assert.equal(getPref("fontFamily"), DEFAULTS.fontFamily, "nothing left of the name");
  setPref("fontFamily", 'Men"lo\\\u0000');
  assert.equal(getPref("fontFamily"), "Menlo");
  localStorage.removeItem(key);
});

test("a theme id nobody has is still a preference, and a font name too long to store changes nothing", () => {
  setPref("terminalTheme", "a-theme-from-a-later-version");
  assert.equal(getPref("terminalTheme"), "a-theme-from-a-later-version");

  setPref("fontFamily", `  ${"M".repeat(80)}  `);
  assert.equal(getPref("fontFamily"), "M".repeat(80));
  // Cut to size it would be the name of another font, or of none.
  setPref("fontFamily", `Menlo ${"M".repeat(80)}`);
  assert.equal(getPref("fontFamily"), "M".repeat(80));
  setPref("fontFamily", "   ");
  assert.equal(getPref("fontFamily"), DEFAULTS.fontFamily);
  setPref("fontFallback", " Symbols Nerd Font Mono ");
  assert.equal(getPref("fontFallback"), "Symbols Nerd Font Mono");
  setPref("fontFallback", "");
  assert.equal(getPref("fontFallback"), "");
});

test("a value written straight to storage is what the next read returns", () => {
  assert.equal(getPref("blocksUi"), true);
  localStorage.setItem(PREFS.blocksUi.key, "0");
  assert.equal(getPref("blocksUi"), false);
  localStorage.removeItem(PREFS.blocksUi.key);
  assert.equal(getPref("blocksUi"), true);
});

test("resetPref goes back to the default", () => {
  setPref("optionKey", "compose");
  setPref("restoreHistoryRows", 250);
  resetPref("optionKey");
  resetPref("restoreHistoryRows");
  assert.equal(getPref("optionKey"), "meta");
  assert.equal(getPref("restoreHistoryRows"), 5000);
});

// ─── Change notification inside a window ────────────────────────────────────

test("a subscriber is told the name of what changed, and nothing once it has stopped", () => {
  const one = recorder();
  const list = recorder();
  const all = recorder();
  const stopOne = subscribePref("osc52", one.listener);
  const stopList = subscribePref(["fontSize", "lineHeight"], list.listener);
  const stopAll = subscribePref("*", all.listener);

  setPref("osc52", "readWrite");
  setPref("fontSize", 14);
  setPref("lineHeight", 1.2);
  setPref("linkOpen", "click");
  assert.deepEqual(one.names, ["osc52"]);
  assert.deepEqual(list.names, ["fontSize", "lineHeight"]);
  assert.deepEqual(all.names, ["osc52", "fontSize", "lineHeight", "linkOpen"]);

  stopOne();
  stopList();
  stopAll();
  setPref("osc52", "off");
  setPref("fontSize", 15);
  assert.deepEqual(one.names, ["osc52"]);
  assert.deepEqual(list.names, ["fontSize", "lineHeight"]);
  assert.equal(all.names.length, 4);
});

test("setting the value a preference already has tells nobody", () => {
  const told = recorder();
  const stop = subscribePref("*", told.listener);
  setPref("fontSize", DEFAULTS.fontSize); // the default, with nothing stored yet
  setPref("fontSize", 14);
  setPref("fontSize", 14);
  setPref("fontSize", 14.2); // snaps to 14
  setPref("optionKey", "meta");
  stop();
  assert.deepEqual(told.names, ["fontSize"]);
});

test("setting the value a preference already has does not write it again", () => {
  const backing = memoryStorage(MIGRATED);
  let writes = 0;
  const store = createPrefStore({
    storage: {
      getItem: backing.getItem,
      setItem(key, value) {
        writes += 1;
        backing.setItem(key, value);
      },
    },
  });
  store.set("fontSize", 14);
  store.set("fontSize", 14);
  store.set("fontSize", 14.2); // snaps to 14
  assert.equal(writes, 1);
});

test("rewriting a value in its usual spelling tells nobody", () => {
  localStorage.setItem(PREFS.ligatures.key, "true");
  const told = recorder();
  const stop = subscribePref("ligatures", told.listener);
  setPref("ligatures", true);
  stop();
  assert.equal(localStorage.getItem(PREFS.ligatures.key), "1");
  assert.deepEqual(told.names, []);
});

test("the same listener subscribed twice is two subscriptions", () => {
  const told = recorder();
  const stopFirst = subscribePref("cursorStyle", told.listener);
  const stopSecond = subscribePref("cursorStyle", told.listener);
  setPref("cursorStyle", "block");
  assert.equal(told.names.length, 2);
  stopFirst();
  stopFirst(); // stopping twice is harmless
  setPref("cursorStyle", "underline");
  assert.equal(told.names.length, 3);
  stopSecond();
});

test("a listener that throws does not keep the others from hearing", (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const told = recorder();
  const stopBroken = subscribePref("scrollback", () => {
    throw new Error("broken listener");
  });
  const stop = subscribePref("scrollback", told.listener);
  setPref("scrollback", 25_000);
  stopBroken();
  stop();
  assert.deepEqual(told.names, ["scrollback"]);
  assert.equal(getPref("scrollback"), 25_000);
  assert.equal(errors.mock.callCount(), 1);
});

test("a listener may stop itself or another one while being told", () => {
  const calls: string[] = [];
  const stops: Array<() => void> = [];
  stops.push(
    subscribePref("copyOnSelect", () => {
      calls.push("first");
      stops[0]();
      stops[1]();
    }),
    subscribePref("copyOnSelect", () => calls.push("second")),
    subscribePref("copyOnSelect", () => calls.push("third")),
  );
  setPref("copyOnSelect", true);
  setPref("copyOnSelect", false);
  stops[2]();
  assert.deepEqual(calls, ["first", "third", "third"]);
});

test("a listener reads the new value, and may set another preference", () => {
  const seen: Array<[PrefName, unknown]> = [];
  const stop = subscribePref(["fontSize", "lineHeight"], (name) => {
    seen.push([name, getPref(name)]);
    if (name === "fontSize") setPref("lineHeight", 1.5);
  });
  setPref("fontSize", 18);
  stop();
  assert.deepEqual(seen, [
    ["fontSize", 18],
    ["lineHeight", 1.5],
  ]);
});

test("a listener that sets the same preference again: the others hear of the last value once", () => {
  const first: number[] = [];
  const second: number[] = [];
  const stopFirst = subscribePref("fontSize", () => {
    first.push(getPref("fontSize"));
    if (getPref("fontSize") === 14) setPref("fontSize", 15);
  });
  const stopSecond = subscribePref("fontSize", () => second.push(getPref("fontSize")));
  setPref("fontSize", 14);
  stopFirst();
  stopSecond();
  assert.deepEqual(first, [14, 15]);
  assert.deepEqual(second, [15]);
});

// ─── The named getters and setters ──────────────────────────────────────────

test("subscribeTerminalBlocksUi hands its listener the new state", () => {
  const states: boolean[] = [];
  const stop = subscribeTerminalBlocksUi((enabled) => states.push(enabled));
  setTerminalBlocksUi(false);
  setTerminalBlocksUi(false);
  setTerminalBlocksUi(true);
  stop();
  setTerminalBlocksUi(false);
  assert.deepEqual(states, [false, true]);
});

test("the bell switch is the bell mode seen as on or off", () => {
  assert.equal(getTerminalBell(), false);
  setTerminalBell(true);
  assert.equal(getPref("bellMode"), "sound");
  assert.equal(getTerminalBell(), true);
  assert.equal(localStorage.getItem(BELL), null, "the old key is no longer written");

  setPref("bellMode", "visual");
  setTerminalBell(true);
  assert.equal(getPref("bellMode"), "visual", "switching on keeps a mode already chosen");
  setTerminalBell(false);
  assert.equal(getPref("bellMode"), "off");
  assert.equal(getTerminalBell(), false);
  assert.equal(DEFAULTS.bell, false);
});

test("the idle lock takes whole seconds from its list and nothing else", () => {
  setIdleLockSecs(299.6);
  assert.equal(getIdleLockSecs(), 300);
  setIdleLockSecs(600); // not offered
  assert.equal(getIdleLockSecs(), 300);
  assert.equal(localStorage.getItem(PREFS.idleLockSecs.key), "300");
  setIdleLockSecs(-5);
  assert.equal(getIdleLockSecs(), 0);
});

test("adjustFontSize zooms by whole pixels, stops at the ends and resets", () => {
  assert.equal(adjustFontSize(1), 13.5);
  assert.equal(adjustFontSize(-1), 12.5);
  assert.equal(adjustFontSize(-1), 11.5);
  assert.equal(adjustFontSize("reset"), 12.5);
  assert.equal(getTerminalFontSize(), 12.5);
  setPref("fontSize", 12);
  assert.equal(adjustFontSize(1), 13, "13 can be reached by zooming");
  setPref("fontSize", 23.5);
  assert.equal(adjustFontSize(1), 24);
  assert.equal(adjustFontSize(1), 24);
  setPref("fontSize", 10.5);
  assert.equal(adjustFontSize(-1), 10);
  assert.equal(adjustFontSize(-1), 10);
});

test("resetTerminalPrefs puts the terminal settings back and tells their subscribers", () => {
  setPref("fontSize", 18);
  setPref("fontFamily", "Menlo");
  setPref("lineHeight", 1.4);
  setPref("ligatures", true);
  setPref("cursorBlink", false);
  setPref("cursorStyle", "block");
  setPref("scrollback", 50_000);
  setPref("copyOnSelect", true);
  setPref("blocksUi", false);
  setPref("tmuxControl", true);
  setPref("terminalEngine", "xterm");
  setPref("bellMode", "visual");
  setPref("confirmMultilinePaste", false);
  setPref("osc52", "off");
  setPref("optionKey", "compose");
  setPref("linkOpen", "click");
  setPref("fileEditor", "finder");
  setPref("newTabFolder", "home");
  setPref("closeTabOnExit", "never");
  setPref("blockStickyHeader", false);
  setPref("blockSpacing", "compact");
  setPref("outputPlace", "top");
  setPref("closeRunning", "end");
  setPref("landing", "workspace");
  const told = recorder();
  const stop = subscribePref("*", told.listener);
  resetTerminalPrefs();
  stop();
  const reset: PrefName[] = [
    "fontSize",
    "fontFamily",
    "lineHeight",
    "ligatures",
    "cursorBlink",
    "cursorStyle",
    "scrollback",
    "copyOnSelect",
    "blocksUi",
    "tmuxControl",
    "terminalEngine",
    "bellMode",
    "confirmMultilinePaste",
    "osc52",
    "optionKey",
    "linkOpen",
    "fileEditor",
    "newTabFolder",
    "closeTabOnExit",
    "closeRunning",
    "blockStickyHeader",
    "blockSpacing",
    "outputPlace",
  ];
  assert.deepEqual(told.names, reset);
  for (const name of reset) assert.equal(getPref(name), DEFAULTS[name], name);
  assert.equal(getPref("landing"), "workspace", "a preference outside the list is left alone");
});

test("a new shell leaves an empty row between commands unless blocks are off or close together", () => {
  assert.equal(getPromptRow(), true);
  setPref("blockSpacing", "compact");
  assert.equal(getPromptRow(), false);
  setPref("blockSpacing", "comfortable");
  setPref("blocksUi", false);
  assert.equal(getPromptRow(), false);
});

test("usePref gives a component the current value", () => {
  setPref("fontSize", 16);
  setPref("optionKey", "leftMeta");
  function Probe(): ReactElement {
    return createElement("i", null, `${usePref("fontSize")} ${usePref("optionKey")}`);
  }
  assert.equal(renderToString(createElement(Probe)), "<i>16 leftMeta</i>");
});

test("values are typed by the name of the preference", () => {
  const osc52: "off" | "write" | "readWrite" = getPref("osc52");
  const optionKey: "meta" | "compose" | "leftMeta" | "rightMeta" = getPref("optionKey");
  const weight: 300 | 400 | 500 | 600 = getPref("fontWeight");
  const rows: number = getPref("restoreHistoryRows");
  const sticky: boolean = getPref("blockStickyHeader");
  const theme: string = getPref("terminalTheme");
  assert.deepEqual(
    [osc52, optionKey, weight, rows, sticky, theme],
    ["write", "meta", 400, 5000, true, "tethra-dark"],
  );

  // @ts-expect-error not a value of this preference
  setPref("osc52", "everything");
  // @ts-expect-error a number where a switch is expected
  setPref("blockStickyHeader", 1);
  // @ts-expect-error no such preference
  assert.throws(() => getPref("minimumContrast"));
  assert.equal(getPref("osc52"), "write");
  assert.equal(getPref("blockStickyHeader"), true);
});

// ─── Between windows ────────────────────────────────────────────────────────
// "This window" is the module's own store. "Another window" is a second store
// on the same localStorage, as a second window of the app has.

test("a change made in another window is told to this window's subscribers", async () => {
  const other = createPrefStore({ storage: localStorage, links: windowLinks(undefined) });
  const toldOther = recorder();
  other.subscribe("*", toldOther.listener);
  const told = recorder();
  const stop = subscribePref("*", told.listener);

  other.set("fontSize", 15);
  assert.deepEqual(told.names, [], "this window hears later, not during the other's write");
  await delivered();
  stop();
  assert.deepEqual(told.names, ["fontSize"]);
  assert.equal(getPref("fontSize"), 15);
  assert.deepEqual(toldOther.names, ["fontSize"], "the writer is told once, by its own write");
});

test("a change made in this window is told to another window's subscribers", async () => {
  const other = createPrefStore({ storage: localStorage, links: windowLinks(undefined) });
  const told = recorder();
  other.subscribe(["osc52", "linkOpen"], told.listener);

  setPref("osc52", "off");
  setPref("optionKey", "compose"); // the other window has no subscriber for it
  await delivered();
  assert.deepEqual(told.names, ["osc52"]);
  assert.equal(other.get("osc52"), "off");
  assert.equal(other.get("optionKey"), "compose");
});

test("only the key of a changed preference is announced, never its value", async () => {
  const channel = new BroadcastChannel("tethra-prefs");
  const messages: unknown[] = [];
  channel.addEventListener("message", (event: MessageEvent<unknown>) => messages.push(event.data));
  try {
    setPref("defaultShell", "/opt/homebrew/bin/fish");
    setPref("defaultShell", "/opt/homebrew/bin/fish"); // unchanged: nothing to announce
    setPref("fontSize", Number.NaN); // ignored: nothing to announce
    await delivered();
    assert.deepEqual(messages, [{ key: "tethra.shell.default" }]);
  } finally {
    channel.close();
  }
});

test("a storage event of localStorage is told to subscribers, any other is not", () => {
  const storage = memoryStorage(MIGRATED);
  const events = storageEvents();
  const store = createPrefStore({ storage, links: windowLinks(events.source) });
  assert.equal(events.listeners.length, 1, "one storage listener per store");
  const told = recorder();
  store.subscribe("*", told.listener);

  // Another window wrote the key; the browser then raises the event here.
  storage.setItem(LINE_HEIGHT, "1.2");
  events.raise(LINE_HEIGHT);
  assert.deepEqual(told.names, ["lineHeight"]);
  assert.equal(store.get("lineHeight"), 1.2);

  events.raise(LINE_HEIGHT); // the same change, heard again
  events.raise("tethra.openTabs"); // not a preference
  storage.setItem(LINE_HEIGHT, "1.20"); // another spelling of the same value
  events.raise(LINE_HEIGHT);
  storage.setItem(FONT_SIZE, "15");
  events.raise(FONT_SIZE, sessionStorage); // an event of the other storage area
  assert.deepEqual(told.names, ["lineHeight"]);
  events.raise(FONT_SIZE);
  assert.deepEqual(told.names, ["lineHeight", "fontSize"]);
});

test("a change heard on the channel and again as a storage event is told once", async () => {
  const storage = memoryStorage(MIGRATED);
  const events = storageEvents();
  const here = createPrefStore({ storage, links: windowLinks(events.source) });
  const there = createPrefStore({ storage, links: windowLinks(undefined) });
  const told = recorder();
  here.subscribe("cursorStyle", told.listener);

  there.set("cursorStyle", "block");
  await delivered();
  events.raise(PREFS.cursorStyle.key);
  assert.deepEqual(told.names, ["cursorStyle"]);
  assert.equal(here.get("cursorStyle"), "block");
});

test("when another window clears the storage, every preference that changed is told", () => {
  const storage = memoryStorage({
    ...MIGRATED,
    [FONT_SIZE]: "16",
    [PREFS.osc52.key]: "off",
    [PREFS.linkOpen.key]: "cmdClick", // stored, and equal to the default
  });
  const events = storageEvents();
  const store = createPrefStore({ storage, links: windowLinks(events.source) });
  const told = recorder();
  store.subscribe("*", told.listener);

  storage.clear();
  events.raise(null);
  assert.deepEqual([...told.names].sort(), ["fontSize", "osc52"]);
  assert.equal(store.get("fontSize"), 12.5);
  assert.equal(store.get("osc52"), "write");
});

test("a change elsewhere is measured against the value at the time of subscribing", () => {
  const storage = memoryStorage(MIGRATED);
  const store = createPrefStore({ storage });
  const told = recorder();
  // Neither has been read in this window before.
  store.subscribe(["optionKey", "linkOpen"], told.listener);

  storage.setItem(PREFS.linkOpen.key, "cmdClick"); // the default, now written out
  store.changedElsewhere(PREFS.linkOpen.key);
  assert.deepEqual(told.names, []);

  storage.setItem(PREFS.optionKey.key, "compose");
  store.changedElsewhere(PREFS.optionKey.key);
  assert.deepEqual(told.names, ["optionKey"]);
  assert.equal(store.get("optionKey"), "compose");
});

test("a change made elsewhere is told although this window read the new value first", () => {
  const storage = memoryStorage(MIGRATED);
  const store = createPrefStore({ storage });
  const told = recorder();
  store.subscribe("blocksUi", told.listener);

  // Another window switched the command blocks off. Before this window hears
  // of it, it reads the preference, as the terminal does for every chunk of
  // output.
  storage.setItem(PREFS.blocksUi.key, "0");
  assert.equal(store.get("blocksUi"), false);
  assert.deepEqual(told.names, [], "reading tells nobody");
  store.changedElsewhere(PREFS.blocksUi.key);
  assert.deepEqual(told.names, ["blocksUi"]);

  store.changedElsewhere(PREFS.blocksUi.key); // the same change, heard again
  assert.deepEqual(told.names, ["blocksUi"]);
});

test("a subscriber that joins after a change elsewhere does not hide it from the others", () => {
  const storage = memoryStorage(MIGRATED);
  const store = createPrefStore({ storage });
  const early = recorder();
  store.subscribe("cursorStyle", early.listener);

  storage.setItem(PREFS.cursorStyle.key, "block"); // another window, not yet heard here
  const late = recorder();
  store.subscribe("cursorStyle", late.listener); // starts from "block"
  store.changedElsewhere(PREFS.cursorStyle.key);
  assert.deepEqual(early.names, ["cursorStyle"]);
  assert.deepEqual(late.names, [], "it subscribed to the value it already has");
});

test("choosing here what another window has just chosen still tells this window's subscribers, once", () => {
  const storage = memoryStorage(MIGRATED);
  const here = createPrefStore({ storage });
  const there = createPrefStore({ storage });
  const told = recorder();
  here.subscribe("fontSize", told.listener);

  there.set("fontSize", 15);
  here.set("fontSize", 15); // before this window has heard of the other's change
  assert.deepEqual(told.names, ["fontSize"]);
  here.changedElsewhere(FONT_SIZE);
  assert.deepEqual(told.names, ["fontSize"]);
});

test("anything else on the channel is ignored", async () => {
  const told = recorder();
  const stop = subscribePref("*", told.listener);
  const stranger = new BroadcastChannel("tethra-prefs");
  try {
    for (const message of [
      null,
      "tethra.terminal.fontSize",
      7,
      {},
      { key: 7 },
      { key: null },
      { key: "tethra.no.such.key" },
      { key: "__proto__" },
      [],
    ]) {
      stranger.postMessage(message);
    }
    await delivered();
    assert.deepEqual(told.names, []);
  } finally {
    stranger.close();
    stop();
  }
});

// ─── Storage that fails ─────────────────────────────────────────────────────

test("without usable storage the store works in memory for the window", () => {
  const refuses: PrefStorage = {
    getItem() {
      throw new Error("storage is not available");
    },
    setItem() {
      throw new Error("storage is not available");
    },
  };
  for (const storage of [refuses, undefined]) {
    const store = createPrefStore({ storage });
    const told = recorder();
    store.subscribe("*", told.listener);
    assert.equal(store.get("fontSize"), 12.5);
    store.set("fontSize", 13);
    store.set("osc52", "off");
    assert.equal(store.get("fontSize"), 13);
    assert.equal(store.get("osc52"), "off");
    assert.deepEqual(told.names, ["fontSize", "osc52"]);
  }
});

test("a write the storage refuses is kept for this window until another window writes", () => {
  const backing = memoryStorage({ ...MIGRATED, [FONT_SIZE]: "12" });
  const full: PrefStorage = {
    getItem: (key) => backing.getItem(key),
    setItem() {
      throw new Error("quota exceeded");
    },
  };
  const store = createPrefStore({ storage: full });
  const told = recorder();
  store.subscribe("fontSize", told.listener);
  store.set("fontSize", 16);
  assert.equal(store.get("fontSize"), 16);
  assert.equal(backing.getItem(FONT_SIZE), "12");

  backing.setItem(FONT_SIZE, "18"); // another window had room
  store.changedElsewhere(FONT_SIZE);
  assert.equal(store.get("fontSize"), 18);
  assert.deepEqual(told.names, ["fontSize", "fontSize"]);
});

test("once the storage takes writes again, a value kept for this window no longer hides the stored one", () => {
  const backing = memoryStorage({ ...MIGRATED, [FONT_SIZE]: "12" });
  let full = true;
  const storage: PrefStorage = {
    getItem: (key) => backing.getItem(key),
    setItem(key, value) {
      if (full) throw new Error("quota exceeded");
      backing.setItem(key, value);
    },
  };
  const store = createPrefStore({ storage });
  store.set("fontSize", 16);
  assert.equal(backing.getItem(FONT_SIZE), "12", "kept for this window only");

  full = false;
  store.set("fontSize", 17);
  assert.equal(backing.getItem(FONT_SIZE), "17");
  assert.equal(store.get("fontSize"), 17);
});

test("when another window clears the storage, a value kept for this window goes too", () => {
  const backing = memoryStorage({ ...MIGRATED, [FONT_SIZE]: "12" });
  const full: PrefStorage = {
    getItem: (key) => backing.getItem(key),
    setItem() {
      throw new Error("quota exceeded");
    },
  };
  const store = createPrefStore({ storage: full });
  const told = recorder();
  store.subscribe("fontSize", told.listener);
  store.set("fontSize", 16);

  backing.clear();
  store.changedElsewhere(null);
  assert.equal(store.get("fontSize"), 12.5);
  assert.deepEqual(told.names, ["fontSize", "fontSize"]);
});

test("a profile that cannot be rewritten is still read as migrated", () => {
  const backing = memoryStorage({ [FONT_SIZE]: "13", [LINE_HEIGHT]: "1.25" });
  const readOnly: PrefStorage = {
    getItem: (key) => backing.getItem(key),
    setItem() {
      throw new Error("quota exceeded");
    },
  };
  const store = createPrefStore({ storage: readOnly });
  assert.equal(store.get("fontSize"), 12.5);
  assert.equal(store.get("lineHeight"), 1);
  assert.equal(backing.getItem(FONT_SIZE), "13");
});
