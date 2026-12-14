// The fonts Settings offers for the terminal, and its answer to a typed name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PREFS } from "../../../lib/prefs";
import { findFont, fontChoices, fontNote, weightChoices, type ListedFont } from "../choices";
import { isFixedWidth, isFontInstalled, type MeasureText } from "../installed";

/**
 * A machine with these fonts: the first of a list it has is the one drawn. A
 * number is the width of every character, a pair that of a narrow and a wide one.
 */
function machine(fonts: Record<string, number | [narrow: number, wide: number]>): MeasureText {
  const all: typeof fonts = { monospace: 10, serif: [4, 13], ...fonts };
  return (families, text) => {
    const found = families
      .split(",")
      .map((name) => name.trim())
      // In quotes a keyword is a name like any other, and no font has it.
      .map((name) => (/^"(monospace|serif)"$/.test(name) ? "no font" : name.replace(/^"|"$/g, "")))
      .find((name) => name in all);
    const width = all[found ?? "serif"];
    const of = (character: string) =>
      typeof width === "number" ? width : width[/[il.1|]/.test(character) ? 0 : 1];
    return [...text].reduce((sum, character) => sum + of(character), 0);
  };
}

const listed = (family: string, weights = [400, 700], italic = true): ListedFont => ({
  family,
  weights,
  italic,
});

test("a font is installed when it is drawn as itself", () => {
  const mac = machine({ Menlo: 10, Monaco: 9.5 });
  assert.equal(isFontInstalled("Menlo", mac), true, "as wide as the standard one, and there");
  assert.equal(isFontInstalled("Monaco", mac), true);
  assert.equal(isFontInstalled("Consolas", mac), false);
  assert.equal(isFontInstalled("", mac), false);
});

test("a font has a fixed width when its narrow letters are as wide as the others", () => {
  const mac = machine({ Menlo: 10, Georgia: [5, 12] });
  assert.equal(isFixedWidth("Menlo", mac), true);
  assert.equal(isFixedWidth("Georgia", mac), false);
});

test("a font name cannot end its quotes", () => {
  const seen: string[] = [];
  isFontInstalled('a", serif; "b\n\\', (families) => (seen.push(families), 1));
  assert.equal(seen.length, 2);
  for (const families of seen) assert.equal(families.match(/"/g)?.length, 2, families);
});

test("the fonts offered are the one that comes with the app and the listed ones a page can draw", () => {
  const mac = machine({ Menlo: 10, "Iosevka Term": 8 });
  const choices = fontChoices(
    [listed("Apple Braille"), listed("Iosevka Term", [300, 400]), listed("JetBrains Mono"), listed("Menlo")],
    mac,
  );
  assert.deepEqual(
    choices.map(({ label }) => label),
    ["JetBrains Mono", "Iosevka Term", "Menlo"],
  );
  assert.equal(choices[0].family, PREFS.fontFamily.def);
});

test("where the system lists nothing, the well-known names are tried", () => {
  const choices = fontChoices([], machine({ Consolas: 10, Menlo: 10 }));
  assert.deepEqual(
    choices.map(({ label }) => label),
    ["JetBrains Mono", "Consolas", "Menlo"],
  );
  assert.deepEqual(fontChoices([], undefined).length, 1, "nothing to measure in");
});

test("a typed name is taken when the terminal can have that very font, and refused otherwise", () => {
  const mac = machine({ Menlo: 10, "Some Mono": 9, Georgia: [5, 12], "ui-monospace": 10 });
  const choices = fontChoices([listed("Menlo")], mac);
  assert.deepEqual(findFont("Menlo", choices, mac), { family: "Menlo" });
  assert.deepEqual(findFont("  menlo ", choices, mac), { family: "Menlo" }, "spelled as it is listed");
  assert.deepEqual(findFont("JetBrains Mono", choices, mac), { family: PREFS.fontFamily.def });
  assert.deepEqual(findFont("Some Mono", choices, mac), { family: "Some Mono" }, "installed, not listed");

  assert.deepEqual(findFont('"Menlo"', choices, mac), { family: "Menlo" }, "copied with its quotes");
  assert.deepEqual(findFont('Some Mono"\\', choices, mac), { family: "Some Mono" }, "kept without them");

  const refusal = (name: string) => {
    const answer = findFont(name, choices, mac);
    assert.ok("refused" in answer, `${name} was taken`);
    return answer.refused;
  };
  assert.match(refusal("No Such Mono"), /^No Such Mono is not installed/);
  assert.match(refusal("Georgia"), /fixed-width/);
  assert.match(refusal("   "), /name of a font/);
  assert.match(refusal('""'), /name of a font/);
  assert.match(refusal("monospace"), /not installed/, "a keyword is no font");
  assert.match(refusal("ui-monospace"), /not installed/, "also where it is drawn as one");
  assert.ok("refused" in findFont("Some Mono", choices, undefined), "nothing to measure in");
});

test("the row says when the font in use is not the stored one, and when italics are made up", () => {
  const mac = machine({ Menlo: 10, Monaco: 10 });
  const choices = fontChoices([listed("Menlo"), listed("Monaco", [400], false)], mac);
  assert.equal(fontNote(PREFS.fontFamily.def, choices, mac), undefined);
  assert.equal(fontNote("Menlo", choices, mac), undefined);
  assert.match(fontNote("Monaco", choices, mac) ?? "", /no italics of its own/);
  assert.equal(
    fontNote("Cascadia Code", choices, mac),
    "Cascadia Code is not installed. The terminal uses JetBrains Mono until it is.",
  );
  // The system's own font is there under a keyword, which textFamilies() adds.
  assert.match(
    fontNote("SF Mono", choices, machine({ "ui-monospace": 10 })) ?? "",
    /^The fixed-width font of macOS itself/,
  );
  assert.match(fontNote("SF Mono", choices, mac) ?? "", /^SF Mono is not installed/);
});

test("the Mac's own font is offered and taken by its name, where the page can draw it", () => {
  const mac = machine({ Menlo: 10, "ui-monospace": 10.2 });
  const list = [listed("Andale Mono"), listed("Menlo"), listed("PT Mono")];
  const choices = fontChoices(list, machine({ "Andale Mono": 9, Menlo: 10, "PT Mono": 9, "ui-monospace": 10.2 }));
  assert.deepEqual(
    choices.map(({ label }) => label),
    ["JetBrains Mono", "Andale Mono", "Menlo", "PT Mono", "SF Mono"],
    "in its place by name",
  );
  for (const typed of ["SF Mono", "sf mono", ' "SF Mono" ']) {
    assert.deepEqual(findFont(typed, choices, mac), { family: "SF Mono" });
  }
  // Asked for where the system could not list its fonts.
  assert.ok(fontChoices([], mac).some(({ family }) => family === "SF Mono"));
  // Installed as a font like any other as well: once on the list.
  const both = machine({ "SF Mono": 10.2, "ui-monospace": 10.2 });
  assert.equal(fontChoices([listed("SF Mono")], both).filter(({ label }) => label === "SF Mono").length, 1);
  // No Mac: no such keyword, and no such font.
  const other = machine({ Consolas: 10 });
  assert.ok(!fontChoices([], other).some(({ family }) => family === "SF Mono"));
  assert.ok("refused" in findFont("SF Mono", fontChoices([], other), other));
});

test("a name too long to be stored is refused with the reason", () => {
  const long = "Very Long Mono ".repeat(6).trim();
  const mac = machine({ [long]: 10 });
  assert.ok(long.length > 80);
  const answer = findFont(long, [], mac);
  assert.deepEqual(answer, {
    refused: `A font name can have up to 80 characters, and this one has ${long.length}. The terminal keeps its font.`,
  });
  const just = "M".repeat(80);
  assert.deepEqual(findFont(` "${just}" `, [], machine({ [just]: 10 })), { family: just });
});

test("the weights offered are the ones the font has, and the stored one", () => {
  const { options } = PREFS.fontWeight;
  const names = (stored: number, choice?: Parameters<typeof weightChoices>[2]) =>
    weightChoices(options, stored, choice).map(({ label }) => label);
  const menlo = { family: "Menlo", label: "Menlo", weights: [400, 700] };
  assert.deepEqual(names(400), ["Light", "Regular", "Medium", "Semibold"]);
  assert.deepEqual(names(400, menlo), ["Regular"]);
  assert.deepEqual(names(500, menlo), ["Regular", "Medium (not in Menlo)"]);
});
