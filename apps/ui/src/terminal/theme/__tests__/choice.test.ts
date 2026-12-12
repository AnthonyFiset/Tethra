import assert from "node:assert/strict";
import { test } from "node:test";

import { chooseMode, chooseTheme, modeOf, themeInUse, withKnownPair, type ThemeChoice } from "../choice";
import { BUILT_IN_THEMES } from "../themes";

const def = (id: string) => BUILT_IN_THEMES.find((theme) => theme.id === id)!;
const SHIPPED: ThemeChoice = {
  followSystemTheme: false,
  terminalTheme: "tethra-dark",
  terminalThemeDark: "tethra-dark",
  terminalThemeLight: "tethra-light",
};

test("while the system is followed it picks from the pair, and has no say otherwise", () => {
  const pair = { ...SHIPPED, terminalTheme: "dracula", terminalThemeDark: "nord" };
  assert.equal(themeInUse(pair, true), "dracula");
  assert.equal(themeInUse(pair, false), "dracula");
  assert.equal(themeInUse({ ...pair, followSystemTheme: true }, true), "nord");
  assert.equal(themeInUse({ ...pair, followSystemTheme: true }, false), "tethra-light");
});

test("light, dark and back again, each with the theme last chosen for it", () => {
  let choice = { ...SHIPPED, ...chooseTheme(SHIPPED, def("nord")) };
  assert.equal(themeInUse(choice, false), "nord");
  choice = { ...choice, ...chooseMode(choice, def("nord"), "light") };
  assert.equal(themeInUse(choice, true), "tethra-light");
  choice = { ...choice, ...chooseTheme(choice, def("gruvbox-light")) };
  choice = { ...choice, ...chooseMode(choice, def("gruvbox-light"), "dark") };
  assert.equal(themeInUse(choice, false), "nord");
  choice = { ...choice, ...chooseMode(choice, def("nord"), "system") };
  assert.equal(modeOf(choice, "dark"), "system");
  assert.equal(themeInUse(choice, true), "nord");
  assert.equal(themeInUse(choice, false), "gruvbox-light");
});

test("a theme chosen before there was a pair comes along to the system", () => {
  const old = { ...SHIPPED, terminalTheme: "dracula" };
  const followed = { ...old, ...chooseMode(old, def("dracula"), "system") };
  assert.equal(themeInUse(followed, true), "dracula");
});

test("a light system gets a light theme, whatever the stored pair names", () => {
  const stored = { ...SHIPPED, followSystemTheme: true, terminalThemeLight: "gone", terminalThemeDark: "gruvbox-light" };
  const choice = withKnownPair(stored, BUILT_IN_THEMES);
  assert.equal(themeInUse(choice, false), "tethra-light");
  assert.equal(themeInUse(choice, true), "tethra-dark");
  const good = { ...SHIPPED, terminalThemeLight: "gruvbox-light", terminalThemeDark: "nord" };
  assert.deepEqual(withKnownPair(good, BUILT_IN_THEMES), good);
});

test("a theme picked for the side that is not in use changes nothing now", () => {
  const followed = { ...SHIPPED, followSystemTheme: true };
  const change = chooseTheme(followed, def("solarized-light"));
  assert.deepEqual(change, { terminalThemeLight: "solarized-light" });
  assert.equal(themeInUse({ ...followed, ...change }, true), "tethra-dark");
});
