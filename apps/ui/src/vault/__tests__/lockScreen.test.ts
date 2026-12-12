// What may still be done while the vault is locked. A shell of this computer
// lives on behind the lock screen, so a command that slips through is a way
// to type into it without the master password.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { worksWhileLocked } from "../lockedCommands";

const read = (path: string): string => readFileSync(path, "utf8");

/** The ids of the Mac's menu bar, from where the menu is built. */
const menuIds = [
  ...new Set(
    [...read("apps/tauri/src-tauri/src/app_menu.rs").matchAll(/"([a-z]+\.[a-z_]+)"/g)].map(
      (match) => match[1] ?? "",
    ),
  ),
];

test("the menu commands that work behind a locked vault are these and no others", () => {
  assert.ok(menuIds.length > 20, `only ${menuIds.length} menu commands were found`);
  assert.deepEqual(menuIds.filter(worksWhileLocked).sort(), [
    "app.check_updates",
    "edit.copy",
    "edit.paste",
    "edit.select_all",
    "file.new_window",
    "help.docs",
    "help.issue",
    "help.release_notes",
  ]);
});

test("a tab that was closed cannot be brought back from behind the lock screen", () => {
  assert.ok(menuIds.includes("file.reopen_tab"));
  assert.equal(worksWhileLocked("file.reopen_tab"), false);
});

test("a command nobody has thought about is refused", () => {
  for (const id of ["", "file", "terminal.paste_and_run", "toString", "constructor"]) {
    assert.equal(worksWhileLocked(id), false, id);
  }
});

// The rest is the browser's work, which no test without a browser can watch.
// These hold the three lines in place that everything else rests on.
test("the app asks about the lock before it looks at a command", () => {
  const app = read("apps/ui/src/App.tsx");
  const handler = app.slice(app.indexOf("function handleMenuCommand("));
  assert.match(
    handler.slice(0, 400),
    /^[^\n]*\n\s*if \(!status\.unlocked && !worksWhileLocked\(commandId\)\) return;\n/,
  );
  const native = app.slice(app.indexOf("onAction: (sessionId, action) => {"));
  assert.match(native, /^[^\n]*\n\s*if \(lockedRef\.current\) return;\n/);
  const keys = app.slice(0, app.indexOf("const onKeyDown = (event: KeyboardEvent) => {"));
  assert.match(keys, /if \(!status\.unlocked\) return;\s*$/);
});

test("the lock screen is a modal dialog, outside the app that it covers", () => {
  const screen = read("apps/ui/src/vault/LockScreen.tsx");
  assert.match(screen, /\.showModal\(\)/);
  assert.match(screen, /createPortal\([\s\S]*document\.body,\s*\)/);
  assert.match(screen, /onCancel=\{\(event\) => event\.preventDefault\(\)\}/);
  assert.match(read("apps/ui/src/App.tsx"), /<LockScreen>\s*<VaultGate /);
});

test("no terminal of the native engine is shown while the vault is locked", () => {
  const app = read("apps/ui/src/App.tsx");
  assert.match(app, /const nativeOccluded =\s*!status\.unlocked \|\|/);
});
