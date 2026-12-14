// The themes the app ships (../themes) and the rules a theme must meet
// (../validate.ts). The registry is plain data: this file loads and checks
// every theme with no browser at all.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { PREFS } from "../../../lib/prefs";
import { contrastRatio } from "../color";
import { FAIL_CONTRAST_SHARE, resolveTheme } from "../resolve";
import { BUILT_IN_THEMES } from "../themes";
import { TETHRA_DARK } from "../themes/tethra-dark";
import type { Hex, TerminalThemeDef, TermVarName } from "../types";
import { themeProblems, themeSetProblems } from "../validate";

/** Tethra Dark with some fields replaced, wrong types allowed. */
function broken(change: Record<string, unknown>): TerminalThemeDef {
  return { ...TETHRA_DARK, ...change } as TerminalThemeDef;
}

test("every shipped theme meets every rule", () => {
  assert.deepEqual(themeSetProblems(BUILT_IN_THEMES), []);
});

test("the theme used when a stored choice names none is Tethra Dark", () => {
  assert.equal(BUILT_IN_THEMES[0], TETHRA_DARK);
  assert.equal(TETHRA_DARK.id, "tethra-dark");
  assert.equal(TETHRA_DARK.name, "Tethra Dark");
});

test("the theme preference can store every shipped theme, and starts on one of them", () => {
  for (const def of BUILT_IN_THEMES) {
    assert.equal(PREFS.terminalTheme.encode(def.id), def.id, def.id);
  }
  assert.ok(
    BUILT_IN_THEMES.some((def) => def.id === PREFS.terminalTheme.def),
    `no theme has the default id ${PREFS.terminalTheme.def}`,
  );
});

/** What chrome inside a terminal is painted on. */
const SURFACES: TermVarName[] = [
  "--term-bg",
  "--term-surface",
  "--term-surface-hover",
  "--term-block-active-bg",
  "--term-block-hover-bg",
  "--term-block-fail-bg",
];

/**
 * The pairs of `fore` on `back` that have less contrast than `ratio` in some
 * shipped theme, each with what it has. A theme may state a derived colour
 * outright, and a stated colour is used as it is: this is what checks it.
 */
function tooClose(fore: TermVarName[], back: TermVarName[], ratio: number): string[] {
  return BUILT_IN_THEMES.flatMap((def) => {
    const { vars } = resolveTheme(def);
    return fore.flatMap((name) =>
      back
        .map((under) => ({ under, has: contrastRatio(vars[name] as Hex, vars[under] as Hex) }))
        .filter(({ has }) => has < ratio)
        .map(({ under, has }) => `${def.id}: ${name} on ${under} has ${has.toFixed(2)}`),
    );
  });
}

test("on every shipped theme, text is readable on whatever it is drawn on", () => {
  const text: TermVarName[] = [
    "--term-fg",
    "--term-fg-muted",
    "--term-fg-subtle",
    "--term-accent-soft",
  ];
  // Solarized's author drew its text at 4.1 and 4.7:1. The app leaves it at
  // that, and sees to it that a surface takes next to nothing away.
  const own = new Map(BUILT_IN_THEMES.map((def) => [def.id, contrastRatio(def.foreground, def.background)]));
  const least = Math.min(...own.values());
  assert.equal(least.toFixed(2), "4.13");
  assert.deepEqual([...own].filter(([, ratio]) => ratio < 4.5), [["solarized-light", least]]);
  assert.deepEqual(tooClose(["--term-fg"], SURFACES, 0.95 * least), []);
  assert.deepEqual(
    tooClose(text, SURFACES, 4.5).filter((pair) => !pair.startsWith("solarized-light: --term-fg on")),
    [],
  );
  assert.deepEqual(tooClose(["--term-accent-fg"], ["--term-accent"], 4.5), []);
  // What a command printed, while it is selected or found.
  const highlights: TermVarName[] = [
    "--term-selection",
    "--term-selection-inactive",
    "--term-search-match",
    "--term-search-active",
  ];
  // The theme's own text, before textColours.ts looks after it.
  assert.deepEqual(tooClose(["--term-fg"], highlights, 3), []);
  // Words on a status colour, and status colours as words.
  const status: TermVarName[] = ["--term-success", "--term-danger", "--term-warning"];
  assert.deepEqual(tooClose(status, ["--term-bg"], 4.5), []);
  // The character under a block cursor.
  assert.deepEqual(tooClose(["--term-cursor-accent"], ["--term-cursor"], 3), []);
});

test("on every shipped theme, a selection and a find match can be told from the background", () => {
  // Solarized's matches are told by their border, which every match has.
  const fills: TermVarName[] = [
    "--term-selection",
    "--term-selection-inactive",
    "--term-search-active",
  ];
  assert.deepEqual(tooClose(fills, ["--term-bg"], 1.1), []);
  // The one a search stands on is not taken for the others.
  assert.deepEqual(tooClose(["--term-search-active"], ["--term-search-match"], 1.05), []);
});

test("every theme says whose work it is, and one that is not Tethra's says where it is published", () => {
  const notice = readFileSync("apps/ui/src/terminal/theme/themes/NOTICE.md", "utf8").split("\n");
  for (const { id, name, source } of BUILT_IN_THEMES) {
    if (source.author === "Tethra") continue;
    const line = notice.find((row) => row.startsWith("|") && row.includes(name));
    assert.ok(line?.includes(source.author) && line.includes(`${source.url} `), `${name} in NOTICE.md`);
    assert.equal(source.licence, "MIT", id);
    assert.match(source.url ?? "", /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/, id);
  }
});

test("there are light themes to choose from, Tethra's own among them", () => {
  const light = BUILT_IN_THEMES.filter((def) => def.appearance === "light").map((def) => def.id);
  assert.ok(light.includes("tethra-light"));
  assert.ok(light.length > 1);
});

test("an ink and a dim share are checked too", () => {
  assert.deepEqual(themeProblems(broken({ textSubstitutes: { 0: "grey", 16: "#000000" } })), [
    'textSubstitutes[0] is "grey", not "#rrggbb" in lower case',
    "textSubstitutes has 16, which is not an ANSI colour",
  ]);
  assert.deepEqual(themeProblems(broken({ dim: 1 })), ["dim is 1, not a share between 0 and 1"]);
});

test("on every shipped theme, a mark that says something by its colour can be seen", () => {
  const marks: TermVarName[] = [
    "--term-cursor",
    "--term-accent",
    "--term-success",
    "--term-danger",
    "--term-warning",
    "--term-block-active-edge",
    "--term-block-fail-edge",
    "--term-focus-ring",
  ];
  assert.deepEqual(tooClose(marks, SURFACES, 3), []);
  // The borders of find matches, which stand on the terminal's background.
  const borders: TermVarName[] = ["--term-search-match-border", "--term-search-active-border"];
  assert.deepEqual(tooClose(borders, ["--term-bg"], 3), []);
});

test("on every shipped theme, a failed command has a red ground that no readable colour loses contrast on", () => {
  for (const def of BUILT_IN_THEMES) {
    const ground = resolveTheme(def).vars["--term-block-fail-bg"] as Hex;
    const red = (hex: Hex) => parseInt(hex.slice(1, 3), 16) - parseInt(hex.slice(3, 5), 16);
    assert.ok(red(ground) - red(def.background) >= 5, `${def.id}: ${ground} on ${def.background} cannot be seen`);
    for (const ink of [def.foreground, ...def.ansi]) {
      const has = contrastRatio(ink, def.background);
      // What can hardly be read on the theme's own background is no measure.
      if (has < 3) continue;
      const share = contrastRatio(ink, ground) / has;
      assert.ok(share >= FAIL_CONTRAST_SHARE - 0.005, `${def.id}: ${ink} keeps ${share.toFixed(3)}`);
    }
  }
});

test("a theme needs exactly sixteen ANSI colours", () => {
  assert.deepEqual(themeProblems(broken({ ansi: TETHRA_DARK.ansi.slice(0, 15) })), [
    "ansi has 15 colours, not 16",
  ]);
  assert.deepEqual(themeProblems(broken({ ansi: [...TETHRA_DARK.ansi, "#ffffff"] })), [
    "ansi has 17 colours, not 16",
  ]);
  assert.deepEqual(themeProblems(broken({ ansi: undefined })), ["ansi has 0 colours, not 16"]);
});

test("every colour of a theme is #rrggbb in lower case", () => {
  assert.deepEqual(themeProblems(broken({ background: "#0D0D0D" })), [
    'background is "#0D0D0D", not "#rrggbb" in lower case',
  ]);
  assert.deepEqual(themeProblems(broken({ foreground: "#EDEDEE" })), [
    'foreground is "#EDEDEE", not "#rrggbb" in lower case',
  ]);
  assert.deepEqual(themeProblems(broken({ cursor: "#fff" })), [
    'cursor is "#fff", not "#rrggbb" in lower case',
  ]);
  assert.deepEqual(themeProblems(broken({ selection: "rgba(44, 74, 117, 0.5)" })), [
    'selection is "rgba(44, 74, 117, 0.5)", not "#rrggbb" in lower case',
  ]);
  assert.deepEqual(themeProblems(broken({ cursorAccent: "black" })), [
    'cursorAccent is "black", not "#rrggbb" in lower case',
  ]);
  assert.deepEqual(themeProblems(broken({ accent: "#3d8ef0ff" })), [
    'accent is "#3d8ef0ff", not "#rrggbb" in lower case',
  ]);
  const ansi = TETHRA_DARK.ansi.map((colour, index) => (index === 9 ? "red" : colour));
  assert.deepEqual(themeProblems(broken({ ansi })), ['ansi[9] is "red", not "#rrggbb" in lower case']);
  assert.deepEqual(themeProblems(broken({ ui: { "--term-line": "var(--color-line)" } })), [
    'ui["--term-line"] is "var(--color-line)", not "#rrggbb" in lower case',
  ]);
  // The colours a theme may leave out are not held against it.
  const { ui: _, ...minimal } = TETHRA_DARK;
  assert.equal(minimal.cursorAccent, undefined);
  assert.equal(minimal.accent, undefined);
  assert.deepEqual(themeProblems(minimal), []);
});

test("a background the text cannot be read on is refused", () => {
  assert.deepEqual(themeProblems(broken({ foreground: "#555555" })), [
    "text on background has contrast 2.61, below 4.0",
  ]);
  // Either side of the line, on #0d0d0d: 3.98 and 4.04.
  assert.deepEqual(themeProblems(broken({ foreground: "#717171" })), [
    "text on background has contrast 3.98, below 4.0",
  ]);
  assert.deepEqual(themeProblems(broken({ foreground: "#727272" })), []);
});

test("a theme is dark when its background is darker than its text, and says so", () => {
  assert.deepEqual(themeProblems(broken({ appearance: "light" })), [
    'appearance is "light" but the background is darker than the text',
  ]);
  const paper = { background: "#fbfbfc" as Hex, foreground: "#1c1d21" as Hex };
  assert.deepEqual(themeProblems(broken({ ...paper, appearance: "light" })), []);
  assert.deepEqual(themeProblems(broken({ ...paper })), [
    'appearance is "dark" but the background is lighter than the text',
  ]);
  assert.deepEqual(themeProblems(broken({ appearance: "sepia" })), [
    'appearance is "sepia", not "dark" or "light"',
  ]);
});

test("an id is kebab-case, short enough to store", () => {
  const refused = ["Tethra-Dark", "tethra dark", "tethra_dark", "-dark", "dark-", "tethra--dark", "", "a".repeat(65)];
  for (const id of refused) {
    assert.deepEqual(
      themeProblems(broken({ id })),
      [`id ${JSON.stringify(id)} is not kebab-case of at most 64 characters`],
      id,
    );
    assert.equal(PREFS.terminalTheme.encode(id), undefined, `the preference would not store ${id}`);
  }
  assert.deepEqual(themeProblems(broken({ id: "a".repeat(64) })), []);
  assert.deepEqual(themeProblems(broken({ id: "solarized-dark-2" })), []);
});

test("a theme has a name, an author and a licence", () => {
  assert.deepEqual(themeProblems(broken({ name: "  " })), ["name is empty"]);
  assert.deepEqual(themeProblems(broken({ source: { author: "Someone", licence: "" } })), [
    "source needs an author and a licence",
  ]);
  assert.deepEqual(themeProblems(broken({ source: { author: "", licence: "MIT" } })), [
    "source needs an author and a licence",
  ]);
  assert.deepEqual(themeProblems(broken({ source: undefined })), [
    "source needs an author and a licence",
  ]);
});

test("a theme may only state values that are worked out, never its own colours twice", () => {
  assert.deepEqual(themeProblems(broken({ ui: { "--term-bg": "#000000" } })), [
    "ui states --term-bg, which is not a derived theme variable",
  ]);
  assert.deepEqual(themeProblems(broken({ ui: { "--term-cursor-width": "#000000" } })), [
    "ui states --term-cursor-width, which is not a derived theme variable",
  ]);
  assert.deepEqual(themeProblems(broken({ ui: { "--color-base": "#000000" } })), [
    "ui states --color-base, which is not a derived theme variable",
  ]);
});

test("two themes cannot share an id, and a set needs a theme", () => {
  assert.deepEqual(themeSetProblems([TETHRA_DARK, { ...TETHRA_DARK, name: "Copy" }]), [
    "tethra-dark: the id is used twice",
  ]);
  assert.deepEqual(themeSetProblems([]), ["there is no theme"]);
  assert.deepEqual(themeSetProblems([TETHRA_DARK, broken({ id: "other", name: "" })]), [
    "other: name is empty",
  ]);
});
