// The terminal's font as plain data and as custom properties (../index.ts),
// and the lists of families it is made of.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { PREFS, resetPref, setPref, type PrefName } from "../../../lib/prefs";
import { applyWeights, currentTerminalFont, fontCss, onTerminalFontChange } from "..";
import { gridFamilies, textFamilies } from "../family";

function reset(t: TestContext, ...names: PrefName[]): void {
  t.after(() => names.forEach(resetPref));
}

test("the glyph font leads the grid's list, and is in no other", () => {
  for (const family of [PREFS.fontFamily.def, "Menlo", "SF Mono", "", 'x", "y']) {
    assert.match(gridFamilies(family), /^"Tethra Blocks", /, family);
    assert.doesNotMatch(textFamilies(family), /Tethra/, family);
  }
});

test("the app's own font stands behind every other, so no name leaves a terminal without one", () => {
  assert.equal(
    textFamilies("Menlo"),
    '"Menlo", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace',
  );
  assert.equal(
    textFamilies(PREFS.fontFamily.def),
    '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace',
  );
  assert.equal(
    textFamilies("Menlo", "Symbols Nerd Font Mono"),
    '"Menlo", "Symbols Nerd Font Mono", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace',
  );
  assert.match(textFamilies("SF Mono"), /^"SF Mono", ui-monospace, "JetBrains/);
});

test("a stored name cannot end its quotes or its declaration", () => {
  const list = textFamilies('a"; } body { color: red } \\ \n');
  assert.match(list, /^"a; } body { color: red }", "JetBrains Mono Variable"/);
  assert.equal((list.match(/"/g) ?? []).length % 2, 0);
});

test("the font is one object while nothing changes, and a new one after a change", (t) => {
  reset(t, "fontFamily", "fontSize", "lineHeight");
  const before = currentTerminalFont();
  assert.equal(currentTerminalFont(), before);
  const heard: string[] = [];
  t.after(onTerminalFontChange((font) => heard.push(`${font.name} ${font.size} ${font.lineHeight}`)));
  setPref("fontFamily", "Menlo");
  setPref("fontSize", 14);
  setPref("lineHeight", 1.2);
  setPref("cursorBlink", false);
  assert.deepEqual(heard, ["Menlo 12.5 1", "Menlo 14 1", "Menlo 14 1.2"]);
  assert.equal(currentTerminalFont().family, "Menlo");
  resetPref("cursorBlink");
});

test("bold is heavier than plain text at every weight", (t) => {
  reset(t, "fontWeight", "fontWeightBold");
  for (const weight of PREFS.fontWeight.options) {
    for (const bold of PREFS.fontWeightBold.options) {
      setPref("fontWeight", weight);
      setPref("fontWeightBold", bold);
      const font = currentTerminalFont();
      assert.equal(font.weight, weight);
      assert.ok(font.boldWeight > weight, `${font.boldWeight} over ${weight}`);
    }
  }
});

test("a terminal takes the weights, and is left alone when it has them", (t) => {
  reset(t, "fontWeight");
  const terminal = new Terminal();
  t.after(() => terminal.dispose());
  setPref("fontWeight", 600);
  applyWeights(terminal);
  assert.equal(terminal.options.fontWeight, 600);
  assert.equal(terminal.options.fontWeightBold, 800);
  let changes = 0;
  (terminal as unknown as { _core: { optionsService: { onOptionChange(call: () => void): void } } })._core.optionsService.onOptionChange(
    () => (changes += 1),
  );
  applyWeights(terminal);
  assert.equal(changes, 0);
});

test("the stylesheets get the font without the glyph font, with its size, height and weights", (t) => {
  reset(t, "fontFamily", "fontSize", "fontWeight");
  setPref("fontFamily", "Menlo");
  setPref("fontSize", 14);
  setPref("fontWeight", 500);
  assert.equal(
    fontCss(currentTerminalFont()),
    [
      ":root {",
      '  --term-font-family: "Menlo", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace;',
      "  --term-font-size: 14px;",
      "  --term-line-height: 1;",
      "  --term-font-weight: 500;",
      "  --term-font-weight-bold: 700;",
      "}",
    ].join("\n"),
  );
});
