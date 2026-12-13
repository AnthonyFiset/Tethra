// TerminalMenu.tsx: what the terminal's right-click menu offers, and where on
// the screen it opens.
import assert from "node:assert/strict";
import { test } from "node:test";

import { menuKeyTarget, placeMenu, terminalMenuGroups, type TerminalMenuActions } from "../TerminalMenu";

const noop = (): void => undefined;

const ALL: TerminalMenuActions = {
  openLink: noop,
  copyLink: noop,
  selection: "text",
  copy: noop,
  paste: noop,
  selectAll: noop,
  assist: noop,
  clear: noop,
  find: noop,
  splitRight: noop,
  splitDown: noop,
  close: noop,
};

const labels = (actions: TerminalMenuActions): string[][] =>
  terminalMenuGroups(actions).map((group) => group.map(({ label }) => label));

test("the menu's lines, in order", () => {
  assert.deepEqual(labels(ALL), [
    ["Open link", "Copy link address"],
    ["Copy", "Paste", "Select all", "Send selection to Assist"],
    ["Clear", "Find", "Split right", "Split down"],
    ["Close tab"],
  ]);
  // A view that cannot split or close, with nothing selected, and an engine
  // that has its own way to select everything.
  const bare: TerminalMenuActions = { selection: "", copy: noop, paste: noop, clear: noop };
  assert.deepEqual(labels(bare), [["Copy", "Paste"], ["Clear"]]);
  const [copy, paste] = terminalMenuGroups(bare)[0];
  assert.equal(copy.disabled, true, "there is nothing to copy");
  assert.notEqual(paste.disabled, true);
  assert.deepEqual(labels({ ...bare, assist: noop })[0], ["Copy", "Paste", "Assist"]);
  // A file that opens, and what is only shown.
  const file = { ...bare, openLink: noop, openLinkLabel: "Open file", copyLink: noop, copyLinkLabel: "Copy path" };
  assert.deepEqual(labels({ ...file, showLink: noop })[0], ["Open file", "Show in Finder", "Copy path"]);
  assert.deepEqual(labels({ ...file, openLinkLabel: "Show in Finder" })[0], ["Show in Finder", "Copy path"]);
  // A link that is not a web address.
  assert.deepEqual(labels({ ...bare, copyLink: noop })[0], ["Copy link address"]);
});

test("each line does what it says", () => {
  const done: string[] = [];
  const recorded = Object.fromEntries(
    Object.keys(ALL).map((name) => [name, name === "selection" ? "text" : () => done.push(name)]),
  ) as unknown as TerminalMenuActions;
  for (const entry of terminalMenuGroups(recorded).flat()) entry.run();
  assert.deepEqual(done, [
    "openLink",
    "copyLink",
    "copy",
    "paste",
    "selectAll",
    "assist",
    "clear",
    "find",
    "splitRight",
    "splitDown",
    "close",
  ]);
});

test("the menu stays inside the window, whatever its height", () => {
  const view = { width: 1000, height: 700 };
  const size = { width: 200, height: 330 };
  // Room below and to the right: it opens at the pointer.
  assert.deepEqual(placeMenu({ x: 100, y: 100 }, size, view), { left: 100, top: 100 });
  // None below: it opens above the pointer. None to the right: it moves left.
  assert.deepEqual(placeMenu({ x: 950, y: 690 }, size, view), { left: 792, top: 360 });
  // Neither below nor above: as low as it goes.
  assert.deepEqual(placeMenu({ x: 100, y: 200 }, size, { width: 1000, height: 400 }), { left: 100, top: 62 });
  // A window smaller than the menu: the first lines are on screen.
  assert.deepEqual(placeMenu({ x: 5, y: 60 }, size, { width: 150, height: 200 }), { left: 8, top: 8 });
});

test("the arrows go round the lines, and other keys are left alone", () => {
  const go = (key: string, at: number): number | undefined => menuKeyTarget(key, at, 3);
  assert.deepEqual([go("ArrowDown", 0), go("ArrowDown", 2), go("ArrowUp", 0), go("ArrowUp", 2)], [1, 0, 2, 1]);
  // No line has the keyboard yet.
  assert.deepEqual([go("ArrowDown", -1), go("ArrowUp", -1)], [0, 2]);
  assert.deepEqual([go("Home", 2), go("End", 0)], [0, 2]);
  assert.equal(go("a", 0), undefined);
  assert.equal(menuKeyTarget("ArrowDown", -1, 0), undefined);
});
