import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULTS } from "../../../lib/prefs";
import { isFontInstalled, type MeasureText } from "../../../terminal/font/installed";
import { fontChoices } from "../fonts";

/** A machine with these fonts: the first of a list it has gives the width. */
function machine(widths: Record<string, number>): MeasureText {
  const all: Record<string, number> = { monospace: 100, serif: 90, ...widths };
  return (families) => {
    const found = families
      .split(",")
      .map((name) => name.trim().replace(/^"|"$/g, ""))
      .find((name) => name in all);
    return all[found ?? "serif"];
  };
}

test("a font is installed when it is drawn as itself", () => {
  const mac = machine({ Menlo: 100, Monaco: 95 });
  assert.equal(isFontInstalled("Menlo", mac), true, "as wide as the standard one, and there");
  assert.equal(isFontInstalled("Monaco", mac), true);
  assert.equal(isFontInstalled("Consolas", mac), false);
});

test("a font name cannot end its quotes", () => {
  const seen: string[] = [];
  isFontInstalled('a", serif; "b\n\\', (families) => (seen.push(families), 1));
  for (const families of seen) assert.equal(families.match(/"/g)?.length, 2, families);
});

test("the fonts offered are the one that comes with the app and the installed ones", () => {
  const mac = machine({ Menlo: 100, "SF Mono": 101 });
  assert.deepEqual(
    fontChoices(DEFAULTS.fontFamily, mac).map(({ label }) => label),
    ["JetBrains Mono", "SF Mono", "Menlo"],
  );
});

test("a stored font that is missing is listed and said to be missing", () => {
  const mac = machine({ Menlo: 100, "Some Mono": 101 });
  assert.deepEqual(fontChoices("Cascadia Code", mac).at(-1), {
    family: "Cascadia Code",
    label: "Cascadia Code (not installed)",
  });
  assert.equal(fontChoices("Some Mono", mac).at(-1)?.label, "Some Mono");
  assert.equal(fontChoices("Menlo", mac).filter(({ family }) => family === "Menlo").length, 1);
});
