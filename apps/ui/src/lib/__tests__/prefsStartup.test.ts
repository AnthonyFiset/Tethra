// The first start on a profile the shipped version left behind. The profile
// is put in localStorage before ../prefs.ts is loaded, as it is in the app,
// so the module is imported inside the test and not at the top of the file.
import assert from "node:assert/strict";
import { test } from "node:test";

import { contents, SHIPPED_PROFILE, SHIPPED_PROFILE_MIGRATED } from "./shippedProfile";

test("loading the store migrates a profile of the shipped version, once", async () => {
  for (const [key, value] of Object.entries(SHIPPED_PROFILE)) localStorage.setItem(key, value);

  const prefs = await import("../prefs");

  assert.deepEqual(contents(localStorage), { ...SHIPPED_PROFILE_MIGRATED });

  // What that user had on screen, through the names the app calls.
  assert.equal(prefs.getTerminalFontSize(), 12.5);
  assert.equal(prefs.getTerminalLineHeight(), 1);
  assert.equal(prefs.getTerminalBell(), true);
  assert.equal(prefs.getPref("bellMode"), "sound");
  assert.equal(prefs.getLandingPref(), "workspace");
  assert.equal(prefs.getTerminalFontFamily(), "Cascadia Code");
  assert.equal(prefs.getTerminalLigatures(), true);
  assert.equal(prefs.getTerminalCursorBlink(), false);
  assert.equal(prefs.getTerminalCursorStyle(), "underline");
  assert.equal(prefs.getTerminalScrollback(), 50_000);
  assert.equal(prefs.getTerminalCopyOnSelect(), true);
  assert.equal(prefs.getTerminalBlocksUi(), false);
  assert.equal(prefs.getTerminalEnginePref(), "native-metal");
  assert.equal(prefs.getNotifyWaiting(), false);
  assert.equal(prefs.getNotifyDone(), true);
  assert.equal(prefs.getNotifyFailed(), false);
  assert.equal(prefs.getIdleLockSecs(), 3600);
  assert.equal(prefs.getMaterialPref(), "vibrant");
  assert.equal(prefs.getChromeOpacity(), 88);
  assert.equal(prefs.getTerminalOpacity(), 100);
  assert.equal(prefs.getDefaultShell(), "/opt/homebrew/bin/fish");
  assert.equal(prefs.getLoginShell(), false);

  // The user now chooses 13 and 1.25. They stay chosen: the module has
  // already run its migration, and the next start finds the version.
  prefs.setTerminalFontSize(13);
  prefs.setTerminalLineHeight(1.25);
  assert.equal(prefs.getTerminalFontSize(), 13);
  assert.equal(prefs.getTerminalLineHeight(), 1.25);
  const nextStart = prefs.createPrefStore({ storage: localStorage });
  assert.equal(nextStart.get("fontSize"), 13);
  assert.equal(nextStart.get("lineHeight"), 1.25);
  assert.deepEqual(contents(localStorage), {
    ...SHIPPED_PROFILE_MIGRATED,
    "tethra.terminal.fontSize": "13",
    "tethra.terminal.lineHeight": "1.25",
  });
});
