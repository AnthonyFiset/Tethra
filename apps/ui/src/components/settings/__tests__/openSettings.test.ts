// openSettings(row): where an address leads, and who is handed a request.
// The module keeps the app shell's openers and the open dialog in module
// state, so every test detaches what it attached.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  attachSettingsDialog,
  missingRow,
  onOpenSettings,
  openSettings,
  settingsTarget,
  type SettingsTarget,
} from "../openSettings";

/** An app shell that opens Settings whenever asked, and remembers for what. */
function shell(answer?: boolean) {
  const requests: SettingsTarget[] = [];
  const stop = onOpenSettings((target) => {
    requests.push(target);
    return answer;
  });
  return { requests, stop };
}

/** The Settings dialog on screen; `targets` is where it was told to go. */
function dialog() {
  const targets: SettingsTarget[] = [];
  const detach = attachSettingsDialog((target) => targets.push(target));
  return { targets, detach };
}

test("an address is a section, or a section and a row", () => {
  assert.deepEqual(settingsTarget("terminal"), { section: "terminal" });
  assert.deepEqual(settingsTarget("terminal.clipboard"), {
    section: "terminal",
    row: "terminal.clipboard",
  });
  assert.deepEqual(settingsTarget("appearance.fontSize"), {
    section: "appearance",
    row: "appearance.fontSize",
  });
  for (const section of ["general", "appearance", "terminal", "shell", "keyboard", "advanced"]) {
    assert.deepEqual(settingsTarget(section), { section });
  }
});

test("an address that names no section leads to General", () => {
  for (const address of [
    "",
    "vault",
    "vault.sync",
    "Terminal.clipboard",
    "terminal.",
    "terminal.clip board",
    "terminal.a.b",
    ".clipboard",
    "terminal.1st",
    'terminal."]',
    "constructor",
  ]) {
    assert.deepEqual(settingsTarget(address), { section: "general" }, JSON.stringify(address));
  }
  assert.deepEqual(settingsTarget(undefined as never), { section: "general" });
});

test("a request for a row that is not on screen is missing its row", () => {
  const shown = ["appearance.sidebar", "appearance.chrome", "appearance.material"];
  assert.equal(missingRow(settingsTarget("appearance.material"), shown), false);
  assert.equal(missingRow(settingsTarget("appearance.chromeOpacity"), shown), true);
  assert.equal(missingRow(settingsTarget("appearance.chromeOpacity"), []), true);
  // The same name in another section is another row.
  assert.equal(missingRow(settingsTarget("advanced.sidebar"), shown), true);
  // A request for a section asks for no row, so none is missing.
  assert.equal(missingRow(settingsTarget("appearance"), shown), false);
  assert.equal(missingRow(settingsTarget("appearance"), []), false);
});

test("with nothing listening, openSettings says so and leaves nothing behind", () => {
  assert.equal(openSettings("terminal.clipboard"), false);
  // A dialog opened by hand afterwards is not sent anywhere.
  const settings = dialog();
  settings.detach();
  assert.deepEqual(settings.targets, []);
});

test("a request made while Settings is closed goes to the app shell, then to the dialog it opens", () => {
  const app = shell();
  assert.equal(openSettings("terminal.clipboard"), true);
  assert.deepEqual(app.requests, [{ section: "terminal", row: "terminal.clipboard" }]);

  const settings = dialog(); // the shell has opened it
  assert.deepEqual(settings.targets, [{ section: "terminal", row: "terminal.clipboard" }]);
  settings.detach();

  // The request is used up: the next time Settings opens, it opens as usual.
  const again = dialog();
  again.detach();
  assert.deepEqual(again.targets, []);
  app.stop();
});

test("a request made while Settings is on screen goes straight to the dialog", () => {
  const app = shell();
  const settings = dialog();
  assert.equal(openSettings("appearance"), true);
  assert.equal(openSettings("terminal.bell"), true);
  assert.deepEqual(settings.targets, [
    { section: "appearance" },
    { section: "terminal", row: "terminal.bell" },
  ]);
  assert.deepEqual(app.requests, [], "the shell is not asked to open what is open");
  settings.detach();

  assert.equal(openSettings("shell"), true);
  assert.deepEqual(app.requests, [{ section: "shell" }], "closed again: back to the shell");
  dialog().detach(); // takes the request, so that it is not left waiting
  app.stop();
});

test("a shell that cannot show Settings now turns the request down", () => {
  const locked = shell(false);
  assert.equal(openSettings("terminal.clipboard"), false);
  assert.equal(locked.requests.length, 1);
  const settings = dialog();
  settings.detach();
  assert.deepEqual(settings.targets, [], "a request that was turned down does not wait");
  locked.stop();
});

test("openSettings without an address opens General", () => {
  const app = shell();
  assert.equal(openSettings(), true);
  assert.deepEqual(app.requests, [{ section: "general" }]);
  dialog().detach();
  app.stop();
});

test("a shell that has stopped listening is not asked", () => {
  const app = shell();
  app.stop();
  app.stop(); // stopping twice is harmless
  assert.equal(openSettings("terminal"), false);
  assert.deepEqual(app.requests, []);
});

test("a request waits two seconds for the dialog, not longer", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const app = shell();

  openSettings("terminal.clipboard");
  t.mock.timers.tick(2000);
  const inTime = dialog();
  inTime.detach();
  assert.deepEqual(inTime.targets, [{ section: "terminal", row: "terminal.clipboard" }]);

  openSettings("terminal.clipboard");
  t.mock.timers.tick(2001);
  const late = dialog();
  late.detach();
  assert.deepEqual(late.targets, [], "Settings opened by hand later starts where it always does");
  app.stop();
});

test("detaching an old dialog does not detach the one that replaced it", () => {
  const first = dialog();
  const second = dialog();
  first.detach();
  assert.equal(openSettings("keyboard"), true);
  assert.deepEqual(second.targets, [{ section: "keyboard" }]);
  assert.deepEqual(first.targets, []);
  second.detach();
  assert.equal(openSettings("keyboard"), false);
});
