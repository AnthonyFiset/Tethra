// The rows of Settings as they are rendered: openSettings finds a row by its
// address, so each row has one of its own, inside the section that shows it.
// Scrolling to a row and focusing it need a browser and are not tested here.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { createElement } from "react";
// The build of the renderer that needs no Node built-in, as in the app.
import { renderToString } from "react-dom/server.browser";

import {
  getPref,
  PREF_NAMES,
  PREFS,
  resetPref,
  resetTerminalPrefs,
  setMaterialPref,
  setPref,
  type MaterialPref,
} from "../../lib/prefs";
import { TERMINAL_CAPS, type TerminalCaps } from "../../terminal/capabilities";
import { WARP_DARK } from "../../terminal/theme/__tests__/themeFiles";
import { learnEditors } from "../../terminal/fileLinks";
import { BUILT_IN_THEMES } from "../../terminal/theme/themes";
import {
  missingRow,
  settingsTarget,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from "../settings/openSettings";

/** Rows that are shown once the app does what they say, and what says that it does. */
const WITH_CODE: ReadonlyArray<readonly [keyof TerminalCaps, string]> = [
  ["blockSpacing", "terminal.blockSpacing"],
  ["outputPlace", "terminal.outputPlace"],
  ["inputSuggestions", "terminal.suggestions"],
  ["inputCompletionMenu", "terminal.completions"],
  ["blockStickyHeader", "terminal.stickyHeader"],
  ["linkOpen", "terminal.links"],
  ["fileEditor", "terminal.files"],
  ["newTabFolder", "terminal.newTabFolder"],
  ["closeTabOnExit", "terminal.closeTabOnExit"],
  ["closeRunning", "terminal.closeRunning"],
  ["restoreHistoryRows", "terminal.history"],
  ["screenReaderMode", "terminal.screenReader"],
  ["bell", "terminal.bell"],
];

/** What Settings is made of. The runner starts every test in the repository root. */
const FOLDER = "apps/ui/src/components";
const SOURCES = [
  `${FOLDER}/SettingsModal.tsx`,
  ...readdirSync(`${FOLDER}/settings`)
    .filter((name) => name.endsWith(".tsx"))
    .map((name) => `${FOLDER}/settings/${name}`),
];

/** The addresses of the rows Settings shows in `section`, top to bottom. */
async function rowsOf(
  section: SettingsSectionId,
  material: MaterialPref = "opaque",
): Promise<string[]> {
  const html = await render(section, material);
  return [...html.matchAll(/data-settings-row="([^"]*)"/g)].map((match) => match[1]);
}

async function render(
  section: SettingsSectionId,
  material: MaterialPref = "opaque",
): Promise<string> {
  // What files can be opened with is known once the app has answered.
  await learnEditors();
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
    return html;
  } finally {
    resetPref("material");
    if (platform) Object.defineProperty(navigator, "platform", platform);
  }
}

test("every row has an address in its own section, and no two rows share one", async () => {
  const all: string[] = [];
  for (const section of SETTINGS_SECTIONS) {
    // A translucent material adds a row to Appearance.
    const rows = await rowsOf(section, "custom");
    for (const row of rows) {
      assert.match(row, new RegExp(`^${section}\\.[A-Za-z][A-Za-z0-9]*$`), `${row} in ${section}`);
    }
    all.push(...rows);
  }
  assert.deepEqual([...new Set(all)], all, "no address twice");
  assert.ok(all.includes("appearance.chromeOpacity"), "the opacity row was looked at");
});

test("the rows Settings shows, by address", async () => {
  assert.deepEqual(await rowsOf("general"), ["general.landing", "general.restoreTabs", "general.updates"]);
  assert.deepEqual(await rowsOf("appearance"), [
    "appearance.mode",
    "appearance.theme",
    "appearance.themeFiles",
    "appearance.contrast",
    "appearance.sidebar",
    "appearance.chrome",
    "appearance.material",
  ]);
  assert.deepEqual(await rowsOf("appearance", "custom"), [
    "appearance.mode",
    "appearance.theme",
    "appearance.themeFiles",
    "appearance.contrast",
    "appearance.sidebar",
    "appearance.chrome",
    "appearance.material",
    "appearance.chromeOpacity",
  ]);
  // The engine row (terminal.renderer) is shown only where the native engine
  // answers, which it does not outside the app, and the one for the Option key
  // (terminal.optionKey) only on a Mac: here Settings is a page of Windows.
  assert.deepEqual(await rowsOf("terminal"), [
    "terminal.font",
    "terminal.fontWeight",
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
    "terminal.tmuxControl",
    ...WITH_CODE.filter(([cap]) => TERMINAL_CAPS[cap]).map(([, row]) => row),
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

test("a row offers its default back only where it stands at something else", async () => {
  const offers = async () => {
    const found: string[] = [];
    for (const id of SETTINGS_SECTIONS) {
      const rows = (await render(id)).split(/data-settings-row="/).slice(1);
      for (const row of rows) if (row.includes("· Reset")) found.push(row.slice(0, row.indexOf('"')));
    }
    return found;
  };
  assert.deepEqual(await offers(), [], "a fresh install has nothing to reset");

  setPref("fontSize", 16);
  setPref("copyOnSelect", !PREFS.copyOnSelect.def);
  setPref("fontWeight", 500);
  assert.deepEqual(await offers(), ["terminal.fontWeight", "terminal.fontSize", "terminal.copyOnSelect"]);
  // A choice that is the default again is the default.
  setPref("fontSize", PREFS.fontSize.def);
  setPref("copyOnSelect", PREFS.copyOnSelect.def);
  setPref("fontWeight", PREFS.fontWeight.def);
  assert.deepEqual(await offers(), []);

  // No row is left out: where there is a way back, it says when it is of use.
  for (const source of SOURCES) {
    const text = readFileSync(source, "utf8");
    const count = (what: RegExp) => [...text.matchAll(what)].length;
    assert.equal(count(/\bonReset=\{/g), count(/\batDefault=\{/g), source);
  }
});

test("the reset of the terminal's settings leaves no row of the section out", async () => {
  // The rows that say what they stand at, and not at what they came with.
  const changed = async (): Promise<string[]> => {
    const rows = (await render("terminal")).split(/data-settings-row="/).slice(1);
    return rows.filter((row) => row.includes("· Reset")).map((row) => row.slice(0, row.indexOf('"')));
  };
  // Each takes the first of these that it can be, and is something else then.
  const values = [
    true, false, 16, 500, 800, "top", "compact", "click", "home", "never", "end", "off", "all", "block",
    "compose", "xterm", "vscode", "workspace", "below", "clusters", "Menlo",
  ];
  for (const name of PREF_NAMES) {
    for (const value of values) if (getPref(name) === PREFS[name].def) setPref(name, value as never);
  }
  try {
    assert.deepEqual(await changed(), await rowsOf("terminal"), "all of them are changed");
    resetTerminalPrefs();
    assert.deepEqual(await changed(), []);
  } finally {
    for (const name of PREF_NAMES) resetPref(name);
  }
});

test("no control of Settings is disabled for the time its action runs", () => {
  // A control that is disabled while it holds the keyboard focus gives the
  // focus up: it falls to the page behind Settings, and the next key press is
  // typed into the terminal there. What a row shows without a reset is a
  // label, disabled for good, and so is a control that is switched off in
  // every state.
  const conditions = SOURCES.flatMap((source) =>
    [...readFileSync(source, "utf8").matchAll(/(?<![-\w])disabled=\{([^}]*)\}/g)].map(
      (match) => `${source}: ${match[1]}`,
    ),
  );
  assert.deepEqual(conditions, [`${FOLDER}/settings/rows.tsx: !onReset`]);
});

/** The opening tag of the first element in `html` that has `attribute`. */
function tag(html: string, attribute: string): string {
  const found = html.match(/<[a-z]+\b[^>]*>/g)?.find((each) => each.includes(attribute));
  assert.ok(found, `${attribute} is in Settings`);
  return found;
}

test("a slider has the range and the step its preference is stored with", async () => {
  setPref("fontSize", 13);
  setPref("lineHeight", 1.25);
  try {
    const html = await render("terminal");
    const size = tag(html, 'aria-label="Font size"');
    for (const part of ['min="10"', 'max="24"', 'step="0.5"', 'value="13"']) {
      assert.ok(size.includes(part), `${part} in ${size}`);
    }
    const height = tag(html, 'aria-label="Line height"');
    for (const part of ['min="100"', 'max="200"', 'step="5"', 'value="125"']) {
      assert.ok(height.includes(part), `${part} in ${height}`);
    }
  } finally {
    resetPref("fontSize");
    resetPref("lineHeight");
  }
});

/** The theme cards of Settings, group by group: what each is called and whether it is chosen. */
async function themeGroups(): Promise<Array<{ label: string; names: string[]; chosen: string[]; stops: string[] }>> {
  const html = await render("appearance");
  return html
    .split('role="radiogroup"')
    .slice(1)
    .map((part) => {
      const cards = part.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
      const name = (card: string) => card.match(/aria-label="([^"]*)"/)?.[1] ?? "";
      return {
        label: part.match(/aria-label="([^"]*)"/)?.[1] ?? "",
        names: cards.map(name),
        chosen: cards.filter((card) => card.includes('aria-checked="true"')).map(name),
        stops: cards.filter((card) => /tabindex="0"/i.test(card)).map(name),
      };
    })
    .filter(({ label }) => label.startsWith("Terminal theme"));
}

const namesOf = (side: "light" | "dark") =>
  BUILT_IN_THEMES.filter((def) => def.appearance === side).map((def) => def.name);

test("the theme picker offers the themes of the side in use, and Tab stops at the chosen one only", async () => {
  setPref("terminalTheme", "tethra-light");
  try {
    assert.deepEqual(await themeGroups(), [
      { label: "Terminal theme", names: namesOf("light"), chosen: ["Tethra Light"], stops: ["Tethra Light"] },
    ]);
  } finally {
    resetPref("terminalTheme");
  }
});

test("while the system decides there is a theme to choose for each side", async () => {
  setPref("followSystemTheme", true);
  setPref("terminalThemeLight", "gruvbox-light");
  try {
    // Nothing says whether the system is light here, which counts as dark.
    assert.deepEqual(await themeGroups(), [
      { label: "Terminal theme while dark", names: namesOf("dark"), chosen: ["Tethra Dark"], stops: ["Tethra Dark"] },
      { label: "Terminal theme while light", names: namesOf("light"), chosen: ["Gruvbox Light"], stops: ["Gruvbox Light"] },
    ]);
  } finally {
    resetPref("followSystemTheme");
    resetPref("terminalThemeLight");
  }
});

test("a theme from a file stands with the app's own of its side, and can be removed", async () => {
  const { addThemeFile, removeOwnTheme } = await import("../../terminal/theme");
  const added = addThemeFile("Harbour & <b>.yaml", new TextEncoder().encode(WARP_DARK));
  assert.ok(added.ok);
  try {
    const [group] = await themeGroups();
    assert.deepEqual(group.names.slice(0, -1), namesOf("dark"));
    assert.equal(group.names.at(-1), "Harbour &amp; &lt;b&gt;");
    assert.deepEqual(group.chosen, group.names.slice(-1));
    const html = await render("appearance");
    assert.deepEqual(html.match(/aria-label="Remove [^"]*"/g), ['aria-label="Remove Harbour &amp; &lt;b&gt;"']);
  } finally {
    removeOwnTheme(added.def.id);
    for (const name of ["ownThemes", "terminalTheme", "terminalThemeDark"] as const) resetPref(name);
  }
  assert.doesNotMatch(await render("appearance"), /aria-label="Remove /);
});

test("a theme is removed at the second press, and a double click is one press", async () => {
  const { RemoveTheme } = await import("../settings/ThemePicker");
  const told: string[] = [];
  const press = (asked: boolean, detail: number): void => {
    const button = RemoveTheme({
      name: "Harbour",
      asked,
      onAsk: (on) => told.push(on ? "ask" : "leave it"),
      onRemove: () => told.push("remove"),
    });
    button.props.onClick({ detail, currentTarget: { focus: () => told.push("focus") } });
  };
  press(false, 1);
  assert.deepEqual(told.splice(0), ["focus", "ask"], "with the focus, so that it is lost when it goes elsewhere");
  press(true, 2);
  assert.deepEqual(told.splice(0), []);
  press(true, 1);
  assert.deepEqual(told.splice(0), ["remove"]);
  // Enter or Space.
  press(true, 0);
  assert.deepEqual(told.splice(0), ["remove"]);
  // WebKit takes the focus off a button that is pressed with the mouse, and
  // the question would be gone before the click is there.
  let kept = false;
  RemoveTheme({ name: "Harbour", asked: true, onAsk: () => {}, onRemove: () => {} })
    .props.onMouseDown({ preventDefault: () => (kept = true) });
  assert.ok(kept);
});

test("the section that is open is the current one of the list", async () => {
  for (const section of ["general", "terminal", "advanced"] as const) {
    const buttons = (await render(section)).match(/<button[^>]*aria-current="page"[^>]*>.*?<\/button>/gs) ?? [];
    assert.equal(buttons.length, 1, section);
    assert.match(buttons[0], new RegExp(`>${section}<`, "i"));
  }
});

test("what is drawn smaller than 28 px can be hit on 28 px", async () => {
  setPref("fontSize", 18);
  setPref("contrast", "all");
  try {
    for (const section of ["appearance", "terminal"] as const) {
      const html = (await render(section)) as string;
      const small = (html.match(/<button[^>]*>/g) ?? []).filter(
        (tag) => /[" ](?:size-[3-6]|h-[3-6]|text-micro)[" ]/.test(tag) && !/ disabled=""|aria-disabled="true"/.test(tag),
      );
      assert.ok(small.length > 0, section);
      assert.deepEqual(small.filter((tag) => !/ after:absolute /.test(tag)), [], section);
    }
  } finally {
    resetPref("fontSize");
    resetPref("contrast");
  }
});

test("a stored theme that does not exist shows as the one that is used for it", async () => {
  setPref("terminalTheme", "no-such-theme");
  try {
    const [group] = await themeGroups();
    assert.deepEqual(group.chosen, [BUILT_IN_THEMES.find((def) => def.id === PREFS.terminalTheme.def)?.name]);
  } finally {
    resetPref("terminalTheme");
  }
});

test("every control of Settings has a name", async () => {
  for (const section of SETTINGS_SECTIONS) {
    const html = await render(section, "custom");
    for (const control of html.match(/<(?:select|input)\b[^>]*>|<button[^>]*role="switch"[^>]*>/g) ?? []) {
      assert.match(control, /aria-label="[^"]+"/, `${section}: ${control}`);
    }
  }
});

test("the palette finds a section by what people call its settings", async () => {
  const { SETTINGS_PALETTE_ENTRIES } = await import("../SettingsModal");
  const found = (word: string) =>
    SETTINGS_PALETTE_ENTRIES.find((entry) => entry.value.toLowerCase().includes(word))?.id;
  for (const word of ["light", "dark mode", "theme", "iterm", "contrast", "material"]) {
    assert.equal(found(word), "appearance", word);
  }
  for (const word of ["font", "font family", "weight", "line height"]) {
    assert.equal(found(word), "terminal", word);
  }
});
