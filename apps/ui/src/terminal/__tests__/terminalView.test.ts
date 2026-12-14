// TerminalView.tsx: which parts a session's view is made of, as far as that
// depends on the session, and what the view does to its terminal when it
// comes onto the page and leaves it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";

import { mockNativeTerminalFrames, mockNativeTerminalVisibility } from "../../lib/ipc.mock";
import { LinkConfirmDialog } from "../LinkConfirmDialog";
import { PasteConfirmDialog } from "../PasteConfirmDialog";
import { TerminalView } from "../TerminalView";
import { cancelLinkQuestion, openTerminalLink } from "../links";
import { disposeNativeMetalSession, registerNativeMetalSession } from "../nativeMetal";
import { pushNotice } from "../notices";
import { askBeforeWriting, cancelPasteQuestion } from "../paste";
import { createTerminal, disposeTerminal } from "../registry";

const callbacks = { onInput: () => undefined, onResize: () => undefined };

let created = 0;

function xtermSession(t: TestContext): string {
  const sessionId = `view-${++created}`;
  createTerminal(sessionId, callbacks);
  t.after(() => disposeTerminal(sessionId));
  return sessionId;
}

function markup(sessionId: string, props: { visible?: boolean; findOpen?: boolean } = {}): string {
  return renderToStaticMarkup(
    createElement(TerminalView, { sessionId, active: true, color: "transparent", ...props }),
  );
}

/** The strip's own tag and everything in it, or null when the view has no strip. */
function strip(html: string): string | null {
  const start = html.indexOf('<div role="status"');
  return start < 0 ? null : html.slice(start);
}

test("a terminal's view carries the notice strip with the session's rows", (t) => {
  const sessionId = xtermSession(t);
  pushNotice({ sessionId, key: "osc52-write", tone: "success", text: "A program copied 12 characters to the clipboard" });
  const html = markup(sessionId);
  assert.match(html, /data-terminal-engine="xterm"/);
  const notices = strip(html);
  assert.ok(notices, "the view has a strip");
  assert.match(notices, /^<div role="status" aria-live="polite"[^>]*data-terminal-notices/);
  assert.match(notices, /data-notice-key="osc52-write"/);
  assert.match(notices, />A program copied 12 characters to the clipboard<\/p>/);
});

test("the strip is told when the view is hidden and when its find bar is open", (t) => {
  const sessionId = xtermSession(t);
  pushNotice({ sessionId, key: "a", tone: "info", text: "x" });
  assert.doesNotMatch(strip(markup(sessionId, { visible: false })) ?? "", /data-notice-key/);
  assert.match(strip(markup(sessionId, { visible: true })) ?? "", /data-notice-key="a"/);

  assert.match(strip(markup(sessionId, { findOpen: false })) ?? "", /^<div[^>]*class="[^"]*\btop-2\b/);
  const withFind = markup(sessionId, { findOpen: true });
  assert.match(withFind, /aria-label="Find in terminal"/);
  assert.match(strip(withFind) ?? "", /^<div[^>]*class="[^"]*\btop-13\b/);
});

test("a Metal session's view has no strip: the native view would cover it", (t) => {
  const sessionId = `view-metal-${++created}`;
  registerNativeMetalSession(sessionId, callbacks);
  t.after(() => disposeNativeMetalSession(sessionId));
  const html = markup(sessionId);
  assert.match(html, /data-terminal-engine="native-metal"/);
  assert.equal(strip(html), null);
});

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

/** The elements `component` returns for `props`, as React is given them. */
function tree<P extends object>(component: (props: P) => ReactNode, props: P): ReactNode {
  let returned: ReactNode;
  // Called inside another component, so that its hooks have somewhere to live.
  renderToStaticMarkup(
    createElement(() => {
      returned = component(props);
      return null;
    }),
  );
  return returned;
}

/** Every element in `node`, itself included, down to the components it names. */
function elementsIn(node: ReactNode): AnyElement[] {
  if (Array.isArray(node)) return node.flatMap(elementsIn);
  if (!isValidElement(node)) return [];
  const element = node as AnyElement;
  return [element, ...elementsIn(element.props.children)];
}

test("the questions stand beside the surface, so a click in one is not one on the terminal", (t) => {
  for (const [visible, active] of [[true, true], [true, false], [false, false]]) {
    const view = { color: "transparent", visible, active };
    const all = elementsIn(tree(TerminalView, { sessionId: xtermSession(t), ...view }));
    const surface = all.find((element) => "data-terminal-surface" in element.props);
    assert.ok(surface?.props.onContextMenu, "the surface opens the terminal's menu");

    // React hands what happens in a dialog to the elements that hold it in
    // the tree, wherever on the page the dialog is drawn.
    for (const Question of [PasteConfirmDialog, LinkConfirmDialog]) {
      const questions = all.filter((element) => element.type === Question);
      assert.equal(questions.length, 1);
      assert.ok(!elementsIn(surface).includes(questions[0]), "the surface does not hold the question");
      assert.equal(questions[0].props.visible, visible, "and the question knows whether its terminal is on screen");
      assert.equal(questions[0].props.active, active, "and whether it is the one in use");
    }
  }
});

test("a question is drawn only while the terminal it is about is on screen", async (t) => {
  const sessionId = xtermSession(t);
  const answer = askBeforeWriting(sessionId, {
    kind: "paste",
    reasons: ["multiline"],
    receiver: "lines",
    lines: 2,
    removed: 0,
    bytes: 7,
    lastLineWaits: true,
    changed: false,
    text: "one\ntwo",
    canStopAsking: true,
  });
  // A yes given over another session's terminal would run the lines in this one.
  assert.equal(tree(PasteConfirmDialog, { sessionId, visible: false, active: false }), null);
  assert.ok(isValidElement(tree(PasteConfirmDialog, { sessionId, visible: true, active: true })));
  assert.ok(isValidElement(tree(PasteConfirmDialog, { sessionId, visible: true, active: false })));

  cancelPasteQuestion(sessionId);
  assert.deepEqual(await answer, { go: false });
  assert.equal(tree(PasteConfirmDialog, { sessionId, visible: true, active: true }), null);
});

test("the question about a link, too, is drawn only while its terminal is on screen", (t) => {
  const sessionId = xtermSession(t);
  const shown = (place: { visible: boolean; active: boolean }): ReactNode =>
    tree(LinkConfirmDialog, { sessionId, ...place });
  assert.equal(shown({ visible: true, active: true }), null, "nothing is asked yet");
  openTerminalLink("https://someone@example.com/", { sessionId });
  assert.equal(shown({ visible: false, active: false }), null);
  assert.ok(isValidElement(shown({ visible: true, active: true })));
  assert.ok(isValidElement(shown({ visible: true, active: false })));
  cancelLinkQuestion(sessionId);
  assert.equal(shown({ visible: true, active: true }), null);
});

type Effect = () => void | (() => void);

/**
 * Put a component on a page that is played by `element`: every element of the
 * component is that one. The effects run, which the server's renderer leaves
 * out. The result takes the component off the page.
 */
function mount<P extends object>(component: (props: P) => ReactNode, props: P, element: object): () => void {
  const effects: Effect[] = [];
  const hooks = () =>
    (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
          H: { useEffect(effect: Effect): void };
        };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.H;
  const returned = tree((given: P) => {
    const current = hooks();
    const { useEffect } = current;
    current.useEffect = (effect) => void effects.push(effect);
    try {
      return component(given);
    } finally {
      current.useEffect = useEffect;
    }
  }, props);
  for (const { props: own } of elementsIn(returned)) {
    if (own.ref) (own.ref as { current: unknown }).current = element;
  }
  const ends = effects.map((effect) => effect());
  return () => ends.forEach((end) => end?.());
}

/** What the view's effects ask of the window. */
function withWindow(t: TestContext): void {
  const own = {
    ResizeObserver: class {
      observe(): void {}
      disconnect(): void {}
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  Object.assign(globalThis, own);
  t.after(() => {
    for (const name of Object.keys(own)) delete (globalThis as Record<string, unknown>)[name];
  });
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

test("a native view gets no frame after its pane has gone", async (t) => {
  withWindow(t);
  const sessionId = `view-metal-${++created}`;
  registerNativeMetalSession(sessionId, callbacks);
  t.after(() => disposeNativeMetalSession(sessionId));
  let size = { right: 800, bottom: 600 };
  const pane = { getBoundingClientRect: () => ({ left: 0, top: 0, ...size }), closest: () => null };
  const frames = () =>
    mockNativeTerminalFrames
      .filter((frame) => frame.sessionId === sessionId && frame.call === "frame")
      .map(({ rect, visible }) => ({ ...rect, visible }));
  const view = { sessionId, color: "transparent", visible: true, active: true };

  const leave = mount(TerminalView, view, pane);
  await nextFrame();
  const shown = { x: 0, y: 0, width: 800, height: 600, visible: true };
  assert.deepEqual(frames(), [shown], "the page has been laid out");
  leave();

  mount(TerminalView, view, pane)(); // gone before the page was laid out
  size = { right: 0, bottom: 0 };
  await nextFrame();
  assert.deepEqual(frames(), [shown], "an empty frame would show the view again, with a grid of no size");
  assert.equal(mockNativeTerminalVisibility.get(sessionId), false);
});

test("a terminal is not fitted after its pane has gone", async (t) => {
  withWindow(t);
  const sessionId = `view-${++created}`;
  const { terminal, fit } = createTerminal(sessionId, callbacks);
  t.after(() => disposeTerminal(sessionId));
  // As opened on a page before; opening it needs a real one.
  Object.defineProperty(terminal, "element", { value: { style: {}, querySelector: () => null } });
  const fits = t.mock.method(fit, "fit", () => undefined).mock;
  const view = { sessionId, color: "transparent", visible: true, active: true };
  const pane = { replaceChildren: () => undefined };
  const fitsInNextFrame = async () => {
    for (let i = 0; i < 10; i++) await null; // attaching fits once more when it has the fonts
    const before = fits.callCount();
    await nextFrame();
    return fits.callCount() - before;
  };

  const leave = mount(TerminalView, view, pane);
  assert.equal(await fitsInNextFrame(), 1, "the page has been laid out");
  leave();
  mount(TerminalView, view, pane)();
  assert.equal(await fitsInNextFrame(), 0);
});
