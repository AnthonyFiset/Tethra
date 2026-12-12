// registry.ts: a setting that shows in a terminal reaches the terminals that
// are open when it changes, whoever changed it, and is applied to them once.
import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import {
  mockNativeTerminalConfigs,
  setMockNativeTerminalAvailable,
} from "../../lib/ipc.mock";
import {
  adjustFontSize,
  createPrefStore,
  getPref,
  PREF_NAMES,
  PREFS,
  resetPref,
  resetTerminalPrefs,
  setPref,
  windowLinks,
  type PrefName,
} from "../../lib/prefs";
import { initNativeMetalSupport } from "../nativeMetal";
import { applyTerminalPrefs, createTerminal, disposeTerminal } from "../registry";

// With the native engine present, each application of the settings leaves one
// configuration behind in the mock backend. That is how they are counted.
before(async () => {
  setMockNativeTerminalAvailable(true);
  assert.equal(await initNativeMetalSupport(), true);
});

let created = 0;

function open(t: TestContext): Terminal {
  const sessionId = `terminal-prefs-${++created}`;
  const { terminal } = createTerminal(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  t.after(async () => {
    disposeTerminal(sessionId);
    for (const name of PREF_NAMES) resetPref(name);
    await settled();
  });
  return terminal;
}

/** Let promise callbacks that are already due run. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** How often the settings were applied while `change` ran and settled. */
async function applications(change: () => void): Promise<number> {
  const earlier = mockNativeTerminalConfigs.length;
  change();
  await settled();
  return mockNativeTerminalConfigs.length - earlier;
}

test("a changed setting reaches every open terminal with nothing else called", async (t) => {
  const terminals = [open(t), open(t)];
  setPref("lineHeight", 1.25);
  setPref("cursorStyle", "bar");
  await settled();
  for (const { options } of terminals) {
    assert.equal(options.lineHeight, 1.25);
    assert.equal(options.cursorStyle, "bar");
  }
  assert.equal(mockNativeTerminalConfigs.at(-1)?.lineHeight, 1.25);
});

test("a setting changed in another window reaches the terminals open in this one", async (t) => {
  const terminal = open(t);
  const other = createPrefStore({ storage: localStorage, links: windowLinks(undefined) });
  other.set("fontSize", 16);
  for (let i = 0; i < 100 && terminal.options.fontSize !== 16; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(terminal.options.fontSize, 16);
});

/** A value the preference can hold, other than its default. */
function another(name: PrefName): unknown {
  const spec: { def: unknown; options?: readonly unknown[]; min?: number; max?: number } =
    PREFS[name];
  if (spec.options) return spec.options.find((option) => option !== spec.def);
  if (typeof spec.def === "boolean") return !spec.def;
  if (typeof spec.def === "number") return spec.def === spec.max ? spec.min : spec.max;
  return "menlo"; // a font, a shell or a theme: a word that each of them takes
}

test("no setting is left out: once a change has settled, applying them all again changes nothing", async (t) => {
  const terminal = open(t);
  applyTerminalPrefs();
  const now = (): unknown => ({
    xterm: { ...terminal.options },
    native: mockNativeTerminalConfigs.at(-1),
  });
  for (const name of PREF_NAMES) {
    setPref(name, another(name) as never);
    assert.notDeepEqual(getPref(name), PREFS[name].def, `${name} was changed`);
    await settled();
    const followed = now();
    applyTerminalPrefs();
    assert.deepEqual(followed, now(), `a change of "${name}" waits for somebody to apply it`);
  }
});

test("settings that change together are applied once", async (t) => {
  open(t);
  assert.equal(
    await applications(() => {
      setPref("fontSize", 16);
      setPref("lineHeight", 1.25);
      setPref("cursorStyle", "bar");
    }),
    1,
  );
  // It sets them back one after another.
  assert.equal(await applications(resetTerminalPrefs), 1);
  assert.equal(await applications(resetTerminalPrefs), 0, "nothing changed");
});

test("a caller that applies its change itself does not have it applied twice", async (t) => {
  const terminal = open(t);
  const twice = await applications(() => {
    adjustFontSize(1);
    applyTerminalPrefs();
    assert.equal(terminal.options.fontSize, 13.5, "applied by the time the call returns");
  });
  assert.equal(twice, 1);
});

test("the zoom keys change the size of every open terminal, once per key press", async (t) => {
  const terminals = [open(t), open(t)];
  const core = (
    terminals[0] as unknown as {
      _core?: { _customKeyEventHandler?: (event: KeyboardEvent) => boolean };
    }
  )._core;
  const handle = core?._customKeyEventHandler;
  assert.ok(handle, "xterm keeps the custom key handler in _core");
  const press = (key: string): Promise<number> =>
    applications(() => {
      for (const type of ["keydown", "keypress", "keyup"]) {
        const event = {
          type,
          key,
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          preventDefault: () => undefined,
        } as unknown as KeyboardEvent;
        assert.equal(handle(event), false, "the key is not for the program");
      }
    });

  const sizes: unknown[] = [];
  for (const key of ["=", "+", "-", "0"]) {
    assert.equal(await press(key), 1, key);
    sizes.push(terminals.map(({ options }) => options.fontSize));
  }
  assert.deepEqual(sizes, [
    [13.5, 13.5],
    [14.5, 14.5],
    [13.5, 13.5],
    [12.5, 12.5],
  ]);
});
