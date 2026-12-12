// visibility.ts: when a terminal counts as out of sight, who gets the keyboard
// when it comes into view, and that xterm still has the parts the guard
// against drawing twice takes hold of. How it looks is for a real browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type { Terminal } from "@xterm/xterm";

import { registerNativeMetalSession } from "../nativeMetal";
import { createTerminal, disposeTerminal, focusTerminal } from "../registry";
import { TerminalView } from "../TerminalView";
import {
  PARKED_ATTR,
  cancelPendingFocus,
  focusWhenShown,
  installSelectionRenderGuard,
  isParked,
} from "../visibility";

/** A page with one thing that has the keyboard, and terminals that may be parked. */
function page(t: TestContext) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let due = new Map<number, () => void>();
  let asked = 0;
  t.mock.method(globalThis, "requestAnimationFrame", (frame: () => void) => {
    due.set(++asked, frame);
    return asked;
  });
  t.mock.method(globalThis, "cancelAnimationFrame", (id: number) => void due.delete(id));
  const body = { name: "body" };
  const doc = { body, activeElement: body as object };
  const held = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = doc;
  t.after(() => {
    cancelPendingFocus();
    (globalThis as { document?: unknown }).document = held;
  });
  const focused: string[] = [];
  return {
    doc,
    focused,
    terminal(name: string) {
      const state = { parked: true, isConnected: true };
      const element = {
        closest: (selector: string) => (state.parked && selector === `[${PARKED_ATTR}]` ? {} : null),
        get isConnected() {
          return state.isConnected;
        },
      };
      return { state, terminal: { element, focus: () => focused.push(name) } as unknown as Terminal };
    },
    frames(ms: number) {
      for (let end = now + ms; now < end; ) {
        now += 16;
        const frames = due;
        due = new Map();
        for (const frame of frames.values()) frame();
      }
    },
  };
}

test("a parked terminal gets the keyboard once it is on show, and only once", (t) => {
  const p = page(t);
  const { state, terminal } = p.terminal("a");
  assert.equal(isParked(terminal), true);
  focusWhenShown(terminal);
  p.frames(64);
  assert.deepEqual(p.focused, []);
  state.parked = false;
  p.frames(64);
  assert.deepEqual(p.focused, ["a"]);
});

test("the request lapses: after a second, with the terminal, when another is made, when the keyboard is taken", (t) => {
  const p = page(t);
  const slow = p.terminal("slow");
  focusWhenShown(slow.terminal);
  p.frames(1100);
  slow.state.parked = false;
  p.frames(64);

  const closed = p.terminal("closed");
  focusWhenShown(closed.terminal);
  closed.state.parked = false;
  closed.state.isConnected = false;
  p.frames(64);

  const first = p.terminal("first");
  const second = p.terminal("second");
  focusWhenShown(first.terminal);
  focusWhenShown(second.terminal);
  first.state.parked = false;
  second.state.parked = false;
  p.frames(64);
  assert.deepEqual(p.focused, ["second"]);

  const late = p.terminal("late");
  focusWhenShown(late.terminal);
  p.doc.activeElement = { name: "a search field" };
  late.state.parked = false;
  p.frames(64);
  assert.deepEqual(p.focused, ["second"]);
});

test("the app may give a session the keyboard before its tab is on show", (t) => {
  const sessionId = "visibility-focus";
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(sessionId));
  const p = page(t);
  const { state, terminal: stand } = p.terminal("shown");
  Object.defineProperty(terminal, "element", { value: stand.element });
  terminal.focus = () => stand.focus();
  focusTerminal(sessionId);
  assert.deepEqual(p.focused, [], "the browser would refuse it now");
  state.parked = false;
  p.frames(64);
  assert.deepEqual(p.focused, ["shown"]);
  focusTerminal(sessionId);
  assert.deepEqual(p.focused, ["shown", "shown"], "at once when it is on show");
});

test("a view that is not on show is parked, unless the native engine draws it", (t) => {
  const callbacks = { onInput: () => undefined, onResize: () => undefined };
  createTerminal("seen", callbacks);
  registerNativeMetalSession("seen-metal", callbacks);
  t.after(() => ["seen", "seen-metal"].forEach(disposeTerminal));
  const surface = (sessionId: string, visible: boolean): string =>
    /^<div[^>]*>/.exec(
      renderToStaticMarkup(
        createElement(TerminalView, { sessionId, active: visible, visible, pane: true, color: "transparent" }),
      ),
    )?.[0] ?? "";
  assert.match(surface("seen", false), /content-visibility:hidden.*data-parked/);
  assert.doesNotMatch(surface("seen", true), /content-visibility|data-parked|opacity-0/);
  assert.doesNotMatch(surface("seen-metal", false), /content-visibility|data-parked/);
});

test("without a selection the rows are not drawn again, with one they are", () => {
  const drawn: unknown[] = [];
  const renderer = { handleSelectionChanged: (start: unknown) => void drawn.push(start) };
  const terminal = { _core: { _renderService: { _renderer: { value: renderer } } } } as unknown as Terminal;
  assert.equal(installSelectionRenderGuard(terminal), true);
  const at = [0, 0];
  renderer.handleSelectionChanged(undefined);
  renderer.handleSelectionChanged.call(renderer, ...([at, at, false] as unknown as [unknown]));
  renderer.handleSelectionChanged(undefined);
  renderer.handleSelectionChanged(undefined);
  assert.deepEqual(drawn, [at, undefined], "drawn when it appears and when it goes");
  assert.equal(installSelectionRenderGuard({} as Terminal), false);
});

test("xterm still has the parts the guard takes hold of", () => {
  // They are private: an update of xterm can rename them, and then every
  // scroll is drawn twice again with nothing else to show for it.
  const source = (file: string): string =>
    readFileSync(`apps/ui/node_modules/@xterm/xterm/src/browser/${file}`, "utf8");
  assert.match(source("CoreBrowserTerminal.ts"), /this\._renderService = /);
  assert.match(source("services/RenderService.ts"), /private _renderer: MutableDisposable<IRenderer>/);
  assert.match(source("services/RenderService.ts"), /this\._renderer\.value\?\.handleSelectionChanged\(/);
  assert.match(source("renderer/dom/DomRenderer.ts"), /public handleSelectionChanged\(/);
});
