// The native engine draws its text in the font the other one uses: the same
// family, weights and second family, from the same settings.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { mockNativeTerminalConfigs, setMockNativeTerminalAvailable } from "../../lib/ipc.mock";
import { PREFS, setPref } from "../../lib/prefs";
import { currentTerminalFont } from "../font";
import {
  currentNativeTerminalConfig,
  initNativeMetalSupport,
  type NativeMetalConfig,
} from "../nativeMetal";

const fontOf = (config: NativeMetalConfig) => ({
  family: config.fontFamily,
  fallback: config.fontFallback,
  size: config.fontSize,
  lineHeight: config.lineHeight,
  weight: config.fontWeight,
  bold: config.fontWeightBold,
});

test("a native terminal starts with the font of the terminal", (t) => {
  t.after(() => localStorage.clear());
  assert.deepEqual(fontOf(currentNativeTerminalConfig()), {
    family: "JetBrains Mono",
    fallback: "",
    size: PREFS.fontSize.def,
    lineHeight: PREFS.lineHeight.def,
    weight: 400,
    bold: 700,
  });

  setPref("fontFamily", "Menlo");
  setPref("fontFallback", "Symbols Nerd Font Mono");
  setPref("fontWeight", 600);
  const font = fontOf(currentNativeTerminalConfig());
  assert.equal(font.family, "Menlo");
  assert.equal(font.fallback, "Symbols Nerd Font Mono");
  assert.equal(font.weight, 600);
  // Bold stays heavier than the rest, as in the other engine.
  assert.equal(font.bold, currentTerminalFont().boldWeight);
  assert.equal(font.bold, 800);
});

test("open native terminals follow a change of any part of the font", async (t) => {
  t.after(() => localStorage.clear());
  setMockNativeTerminalAvailable(true);
  assert.equal(await initNativeMetalSupport(), true);
  const sent = () =>
    mockNativeTerminalConfigs.splice(0).map((config) => fontOf(config as NativeMetalConfig));
  sent();

  // The family and the size go out with what else applyTerminalPrefs applies.
  setPref("fontFallback", "Menlo");
  assert.deepEqual(sent().map((font) => font.fallback), ["Menlo"]);
  setPref("fontWeight", 500);
  assert.deepEqual(sent().map((font) => font.weight), [500]);
  setPref("fontWeightBold", 800);
  assert.deepEqual(sent().map((font) => font.bold), [800]);
});

test("the font built into the native engine is the one this app ships", () => {
  // The tests run from the root of the repository.
  const shipped = "apps/ui/node_modules/@fontsource-variable/jetbrains-mono/files";
  const built = "crates/terminal-metal/assets/fonts";
  const files = readdirSync(shipped).sort();
  assert.equal(files.length, 12);
  assert.deepEqual(
    readdirSync(built).filter((file) => file !== "OFL.txt").sort(),
    files,
  );
  for (const file of files) {
    assert.ok(readFileSync(`${built}/${file}`).equals(readFileSync(`${shipped}/${file}`)), file);
  }
});
