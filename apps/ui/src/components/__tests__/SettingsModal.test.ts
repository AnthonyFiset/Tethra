// The rows of Settings as they are rendered: openSettings finds a row by its
// address, so each row has one of its own, inside the section that shows it.
// Scrolling to a row and focusing it need a browser and are not tested here.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { createElement } from "react";
// The build of the renderer that needs no Node built-in, as in the app.
import { renderToString } from "react-dom/server.browser";

import { resetPref, setMaterialPref, type MaterialPref } from "../../lib/prefs";
import {
  missingRow,
  settingsTarget,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from "../settings/openSettings";

/** The addresses of the rows Settings shows in `section`, top to bottom. */
async function rowsOf(
  section: SettingsSectionId,
  material: MaterialPref = "opaque",
): Promise<string[]> {
  // On macOS Settings is a dialog in a portal, which a render to a string
  // leaves out. Elsewhere it is a page of the window: render that. The chrome
  // style is read when the modules load, so they are loaded after the switch.
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
  setMaterialPref(material);
  try {
    const { SettingsModal } = await import("../SettingsModal");
    const html = renderToString(
      createElement(SettingsModal, {
        open: true,
        onClose: () => undefined,
        initialSection: section,
        sidebarCollapsed: false,
        onSidebarCollapsedChange: () => undefined,
        onOpenSurface: () => undefined,
        appVersion: "0.0.0",
      }),
    );
    assert.match(html, /aria-label="Settings"/, "Settings was rendered");
    return [...html.matchAll(/data-settings-row="([^"]*)"/g)].map((match) => match[1]);
  } finally {
    resetPref("material");
    if (platform) Object.defineProperty(navigator, "platform", platform);
  }
}

test("every row has an address in its own section, and no two rows share one", async () => {
  const all: string[] = [];
  for (const section of SETTINGS_SECTIONS) {
    // A translucent material adds the two opacity rows to Appearance.
    const rows = await rowsOf(section, "custom");
    for (const row of rows) {
      assert.match(row, new RegExp(`^${section}\\.[A-Za-z][A-Za-z0-9]*$`), `${row} in ${section}`);
    }
    all.push(...rows);
  }
  assert.deepEqual([...new Set(all)], all, "no address twice");
  assert.ok(all.includes("appearance.terminalOpacity"), "the opacity rows were looked at");
});

test("the rows Settings shows, by address", async () => {
  assert.deepEqual(await rowsOf("general"), ["general.landing", "general.updates"]);
  assert.deepEqual(await rowsOf("appearance"), [
    "appearance.sidebar",
    "appearance.chrome",
    "appearance.material",
  ]);
  assert.deepEqual(await rowsOf("appearance", "custom"), [
    "appearance.sidebar",
    "appearance.chrome",
    "appearance.material",
    "appearance.chromeOpacity",
    "appearance.terminalOpacity",
  ]);
  // The engine row (terminal.renderer) is shown only where the native engine
  // answers, which it does not outside the app.
  assert.deepEqual(await rowsOf("terminal"), [
    "terminal.font",
    "terminal.fontSize",
    "terminal.lineHeight",
    "terminal.ligatures",
    "terminal.cursor",
    "terminal.cursorBlink",
    "terminal.scrollback",
    "terminal.copyOnSelect",
    "terminal.confirmPaste",
    "terminal.clipboard",
    "terminal.blocks",
    "terminal.bell",
  ]);
  assert.deepEqual(await rowsOf("shell"), ["shell.default", "shell.login"]);
  assert.deepEqual(await rowsOf("keyboard"), []);
  assert.deepEqual(await rowsOf("advanced"), ["advanced.sidebar", "advanced.diagnostics"]);
});

test("a request for an opacity row has a row to go to only while the window is translucent", async () => {
  const request = settingsTarget("appearance.chromeOpacity");
  assert.equal(missingRow(request, await rowsOf("appearance", "custom")), false);
  // Opaque: the dialog shows Appearance and drops the request. Kept, it
  // would take the focus from the material control when that brings the row.
  assert.equal(missingRow(request, await rowsOf("appearance", "opaque")), true);
});

test("no control of Settings is disabled for the time its action runs", () => {
  // A control that is disabled while it holds the keyboard focus gives the
  // focus up: it falls to the page behind Settings, and the next key press is
  // typed into the terminal there. What a row shows without a reset is a
  // label, disabled for good, and so is a control that is switched off in
  // every state. The runner starts every test in the repository root.
  const folder = "apps/ui/src/components";
  const sources = [
    `${folder}/SettingsModal.tsx`,
    ...readdirSync(`${folder}/settings`)
      .filter((name) => name.endsWith(".tsx"))
      .map((name) => `${folder}/settings/${name}`),
  ];
  const conditions = sources.flatMap((source) =>
    [...readFileSync(source, "utf8").matchAll(/(?<![-\w])disabled=\{([^}]*)\}/g)].map(
      (match) => `${source}: ${match[1]}`,
    ),
  );
  assert.deepEqual(conditions, [`${folder}/SettingsModal.tsx: !onReset`]);
});
