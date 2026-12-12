// TerminalView.tsx rendered to markup: which parts a session's view is made
// of. Only the parts whose presence depends on the session are checked here.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";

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
