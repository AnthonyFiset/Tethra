// Theme files of other terminals: what is taken from each format, and what a
// broken or hostile file gets for an answer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { contrastRatio, toHex } from "../color";
import { ownTheme, ownThemeId, createOwnThemes, storedOwnThemes, themeNameOf, OWN_THEMES_MAX } from "../ownThemes";
import { readThemeBytes, readThemeFile, THEME_FILE_MAX, THEME_TOO_LARGE, type ThemeColours } from "../readThemeFile";
import { resolveTheme } from "../resolve";
import { BUILT_IN_THEMES } from "../themes";
import type { Hex } from "../types";
import { themeProblems } from "../validate";
import { ITERM_DARK_COLOURS, ITERM_LIGHT_COLOURS, iTermPreset, keyValueThemes, WARP_DARK, WARP_LIGHT } from "./themeFiles";

function read(text: string): { colours: ThemeColours; notes: readonly string[] } {
  const result = readThemeFile(text);
  if (!result.ok) assert.fail(result.reason);
  return result;
}

function refused(text: string): string {
  const result = readThemeFile(text);
  if (result.ok) assert.fail("the file was taken");
  return result.reason;
}

test("a Warp theme gives its colours, in the order of the ANSI numbers", () => {
  const { colours, notes } = read(WARP_DARK);
  assert.deepEqual(notes, []);
  assert.equal(colours.background, "#10202b");
  assert.equal(colours.foreground, "#dfe9ee");
  assert.equal(colours.accent, "#4fb3d9");
  assert.equal(colours.cursor, "#ffd166");
  assert.deepEqual(colours.ansi, [
    "#0a151c", "#ef5b5b", "#7bc96f", "#e9c46a", "#4d9de0", "#c678dd", "#4bc0c8", "#c8d6de",
    "#4c6472", "#ff8f87", "#a5e887", "#ffe08a", "#7cc4ff", "#e3a6f5", "#8be8e5", "#ffffff",
  ]);
  assert.equal(ownTheme("Harbour", colours).appearance, "dark");
});

test("a gradient becomes the colour in its middle, and a picture is left out with a word", () => {
  const { colours, notes } = read(WARP_LIGHT);
  assert.equal(colours.background, "#f8f2e5");
  assert.equal(colours.accent, "#1272a4");
  assert.equal(ownTheme("Shore", colours).appearance, "light");
  assert.deepEqual(notes, [
    "Its background is a gradient. Tethra uses the color in the middle.",
    "Its background picture is left out.",
  ]);
});

test("a Warp theme is read with Windows line ends, a byte order mark, and colours without quotes", () => {
  const plain = read(WARP_DARK).colours;
  assert.deepEqual(read(WARP_DARK.replaceAll("\n", "\r\n")).colours, plain);
  assert.deepEqual(read(`\ufeff---\n${WARP_DARK}`).colours, plain);
  assert.deepEqual(read(WARP_DARK.replaceAll(/["']/g, "")).colours, plain);
  assert.deepEqual(read(WARP_DARK.replaceAll(/(: "#\w+")/g, "$1 # a remark")).colours, plain);
});

test("a preset of iTerm2 gives its colours", () => {
  const { colours, notes } = read(iTermPreset(ITERM_LIGHT_COLOURS));
  assert.deepEqual(notes, []);
  assert.equal(colours.background, "#f7f4ec");
  assert.equal(colours.foreground, "#3b3a36");
  assert.equal(colours.cursor, "#b3261e");
  assert.equal(colours.selection, "#d9e4f2");
  assert.equal(colours.ansi[0], "#3b3a36");
  assert.equal(colours.ansi[15], "#ffffff");
  assert.equal(ownTheme("Paper", colours).appearance, "light");
  // A comment can hold anything, the end of the file too.
  const commented = iTermPreset(ITERM_DARK_COLOURS).replace("<dict>", "<!-- <dict><key>x</key> --><dict>");
  assert.equal(read(commented).colours.background, "#1d1a16");
  assert.equal(ownTheme("Ink", read(commented).colours).appearance, "dark");
});

test("a preset in Display P3 is turned into sRGB", () => {
  const { colours } = read(iTermPreset({ ...ITERM_DARK_COLOURS, "Ansi 1 Color": "#ea3323" }, "P3"));
  // Red of sRGB is (0.9175, 0.2003, 0.1387) in Display P3.
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(colours.ansi[1].slice(at, at + 2), 16));
  assert.ok(r >= 254 && g <= 2 && b <= 4, colours.ansi[1]);
  assert.equal(colours.ansi[15], "#ffffff");
});

test("themes of kitty and Ghostty give their colours", () => {
  const { colours } = read(WARP_DARK);
  const { kitty, ghostty } = keyValueThemes(colours.background, colours.foreground, colours.ansi);
  assert.deepEqual(read(kitty).colours.ansi, colours.ansi);
  assert.equal(read(kitty).colours.background, "#10202b");
  // "none" says nothing about the cursor.
  assert.equal(read(kitty).colours.cursor, "#dfe9ee");
  assert.deepEqual(read(ghostty).colours.ansi, colours.ansi);
  assert.equal(read(ghostty).colours.foreground, "#dfe9ee");
  assert.equal(read(ghostty).colours.cursor, "#ff00aa");
});

test("a broken file is refused with the place it is broken at", () => {
  const cases: Array<[text: string, reason: RegExp]> = [
    [WARP_DARK.replace('"#4d9de0"', "tomato"), /^"terminal_colors: normal: blue" is not a color in this file: "tomato"\.$/],
    [WARP_DARK.replace(/ +blue: .*\n/g, ""), /^Colors are missing in this theme: "terminal_colors: normal: blue", "terminal_colors: bright: blue"\.$/],
    [WARP_DARK.replace(/ {2}bright:\n(?: {4}.*\n)+/, ""), /: "terminal_colors: bright: black", "terminal_colors: bright: red", "terminal_colors: bright: green" and 5 more\.$/],
    [WARP_DARK.replace(/background.*/, ""), /^Colors are missing in this theme: "background"\.$/],
    [WARP_DARK.replace("  normal:", " normal:"), /^Line \d+ of this file cannot be read/],
    [WARP_DARK.replace("  normal:", "\tnormal:"), /^Line \d+ of this file cannot be read/],
    [WARP_DARK.replace('"#10202b"', "[1, 2]"), /^"background" is not a color/],
    [WARP_DARK.replace('"#10202b"', "{top: '#000000'}"), /^"background" is not a color/],
    [iTermPreset({ "Background Color": "#000000" }), /^Colors are missing in this theme: "Foreground Color", "Ansi 0 Color", "Ansi 1 Color" and 14 more\.$/],
    [iTermPreset(ITERM_DARK_COLOURS).replace(/<real>0\.\d+<\/real>/, "<real>red</real>"), /is not a color in this file\.$/],
    ["bplist00\0\0", /binary form/],
    ["", /^This is not a theme file/],
    ["hello\nworld", /^This is not a theme file/],
    ["<html><body>no</body></html>", /^This is not a theme file/],
    ['{"background": "#000000"}', /^This is not a theme file/],
  ];
  for (const [text, reason] of cases) assert.match(refused(text), reason);
});

test("what a hostile file says is shown as text that cannot reorder or hide anything", () => {
  const reason = refused(WARP_DARK.replace('"#4d9de0"', `"\u202e\u0007${"x".repeat(5000)}"`));
  assert.ok(reason.length < 140, String(reason.length));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(reason, /[\u0000-\u001f\u202e]/);
  // No name in a file reaches an object of the app.
  assert.equal(read(WARP_DARK.replace("details: darker", '__proto__:\n  polluted: "yes"')).colours.background, "#10202b");
  assert.equal(({} as { polluted?: string }).polluted, undefined);
});

test("bytes that are no text, and files that are too large, are refused before they are read", () => {
  const large = new Uint8Array(THEME_FILE_MAX + 1);
  assert.deepEqual(readThemeBytes(large), { ok: false, reason: THEME_TOO_LARGE });
  for (const bytes of [[0xff, 0xfe, 0x61, 0x00], [0x89, 0x50, 0x4e, 0x47], [0x61, 0x00, 0x62]]) {
    const result = readThemeBytes(new Uint8Array(bytes));
    assert.ok(!result.ok && /^This is not a theme file/.test(result.reason));
  }
  const binary = readThemeBytes(new Uint8Array([...Buffer.from("bplist00"), 0xd1, 0x01, 0xff]));
  assert.ok(!binary.ok && /binary form/.test(binary.reason));
  assert.ok(readThemeBytes(new TextEncoder().encode(WARP_DARK)).ok);
  assert.ok(readThemeBytes(Buffer.from(`# d\u00e9j\u00e0 vu\n${WARP_DARK}`, "latin1")).ok);
});

test("no file of the size that is taken keeps the window busy", () => {
  const fill = (unit: string) => unit.repeat(Math.floor((THEME_FILE_MAX - 200) / unit.length));
  const files = [
    `<${fill("<!--")}`, `<${fill("<key")}`, `<${fill("<key ")}`, `<plist>${fill("<dict>")}`, `<${fill("<!-- -->")}`,
    `terminal_colors:\n${fill("a")}`, `terminal_colors:\n${fill(" ")}x`, `terminal_colors:\na${fill(" ")}x`,
    `terminal_colors:\na: "${fill("#")}`, `terminal_colors:\na: {${fill("a: b,")}}`,
    `terminal_colors:\n${fill("a:\n")}`,
    `terminal_colors:\n${Array.from({ length: 650 }, (_, depth) => `${" ".repeat(depth)}a:\n`).join("")}`,
    `a${fill(" ")}=${"x"}`, fill("a"), fill("a \n"), fill(" "), fill("\n"), fill("\r"), fill('"'),
  ];
  for (const text of files) {
    const started = performance.now();
    readThemeFile(text);
    const took = performance.now() - started;
    assert.ok(took < 400, `${JSON.stringify(text.slice(0, 24))} took ${took.toFixed(0)} ms`);
  }
});

test("text that cannot be read on its background is made stronger, with a word", () => {
  const { colours, notes } = read(WARP_DARK.replace("'#dfe9ee'", "'#33444f'"));
  assert.ok(contrastRatio(colours.foreground, colours.background) >= 4.5);
  assert.deepEqual(notes, ["Its text was too close to its background to be read. Tethra makes it stronger."]);
});

test("whatever colours a file has, the theme meets the rules the app's own meet", () => {
  let seed = 7;
  const byte = () => ((seed = (seed * 48271) % 2147483647) >> 8) & 0xff;
  const hex = (): Hex => toHex([byte(), byte(), byte()]);
  for (let round = 0; round < 400; round++) {
    const colours = Object.fromEntries(Object.keys(ITERM_DARK_COLOURS).map((name) => [name, hex()]));
    const def = ownTheme(`Random ${round}`, read(iTermPreset(colours)).colours);
    assert.deepEqual(themeProblems(def), [], JSON.stringify(colours));
    const { vars } = resolveTheme(def);
    const ratio = (a: keyof typeof vars, b: keyof typeof vars) => contrastRatio(vars[a] as Hex, vars[b] as Hex);
    assert.ok(ratio("--term-fg", "--term-selection") >= 3, `selection ${JSON.stringify(colours)}`);
    assert.ok(ratio("--term-selection", "--term-bg") >= 1.1, `selection ${JSON.stringify(colours)}`);
    assert.ok(ratio("--term-cursor", "--term-bg") >= 3, `cursor ${JSON.stringify(colours)}`);
    assert.ok(ratio("--term-accent-fg", "--term-accent") >= 4.5, `accent ${JSON.stringify(colours)}`);
  }
});

test("a theme is called what its file is called", () => {
  assert.equal(themeNameOf("Harbour Night.yaml"), "Harbour Night");
  assert.equal(themeNameOf("/Users/somebody/Themes/paper.itermcolors"), "paper");
  assert.equal(themeNameOf("C:\\themes\\ink.conf"), "ink");
  assert.equal(themeNameOf("Ayu Mirage"), "Ayu Mirage");
  assert.equal(themeNameOf("v1.2.yml"), "v1.2");
  assert.equal(themeNameOf(".yaml"), "Theme");
  assert.equal(themeNameOf("gnp\u202eexe.yaml"), "gnp\ufffdexe");
  assert.equal(Array.from(themeNameOf(`${"長".repeat(300)}.yaml`)).length, 48);
});

test("the id of a theme can be stored, says where it came from and tells names apart", () => {
  const names = ["Dracula", "dracula", "日本", "夜", "a/b", "Theme", "x".repeat(48), "- -"];
  const ids = names.map(ownThemeId);
  assert.equal(new Set(ids).size, names.length);
  for (const id of ids) assert.match(id, /^own-(?:[a-z0-9]+-)*[0-9a-f]{8}$/);
  assert.ok(ids.every((id) => id.length <= 64));
  assert.ok(BUILT_IN_THEMES.every(({ id }) => !id.startsWith("own-")));
});

test("stored themes come back as they were, and only what is whole comes back", () => {
  const themes = [
    ownTheme("Harbour.conf", read(WARP_DARK).colours),
    ownTheme("Paper", read(iTermPreset(ITERM_LIGHT_COLOURS)).colours),
  ];
  const own = createOwnThemes();
  const raw = storedOwnThemes(themes);
  assert.deepEqual(own(raw), themes);
  // Nothing but a name and colours is stored.
  assert.deepEqual(JSON.parse(raw).map((entry: object) => Object.keys(entry)), [["name", "colours"], ["name", "colours"]]);
  // The same objects again, so that nothing is drawn anew for a theme that stayed.
  const [first, second] = own(raw);
  assert.equal(own(storedOwnThemes([second]))[0], second);
  assert.notEqual(own(raw)[0], first);

  const entries = JSON.parse(raw) as object[];
  const damaged = [null, 1, "x", {}, { name: "a" }, { name: 1, colours: {} }, { name: "b", colours: { ansi: [] } },
    { ...entries[0], colours: { background: "red;}" } }, { ...entries[0], name: "evil\u202e" }, entries[1], entries[1]];
  assert.deepEqual(createOwnThemes()(JSON.stringify(damaged)).map(({ name }) => name), ["evil\ufffd", "Paper"]);
  for (const text of ["", "{", "null", "{}", "[[]]"]) assert.deepEqual(createOwnThemes()(text), []);
  const many = Array.from({ length: 60 }, (_, index) => ({ ...entries[0], name: `n${index}` }));
  assert.equal(createOwnThemes()(JSON.stringify(many)).length, OWN_THEMES_MAX);
  assert.equal(storedOwnThemes([]), "");
});

test("a file of the largest size is read at once, however its gaps are made", () => {
  const gap = " ".repeat(THEME_FILE_MAX - 100);
  const started = performance.now();
  // What ends a line to a pattern does not end one to the file.
  refused(`terminal_colors:\na:${gap}x\u2028x\n`);
  refused(`terminal_colors:\na: {b:${gap}x\u2028x}\n`);
  refused(`terminal_colors:\na${gap}x\n`);
  refused(`background${gap}\u2028`);
  const took = performance.now() - started;
  assert.ok(took < 2000, `${took.toFixed(0)} ms`);
});
