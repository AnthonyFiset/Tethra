// Which pane of a split shows the focus cue (../SplitPanes.tsx). There is no
// DOM here, so the component is rendered to markup and the markup is read:
// that pins which panes get a cue, and that the cue is a click-through layer
// coming after the pane's content. Whether it is painted above the terminal,
// and whether a press goes through it, are questions for a browser engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
// The browser build of the renderer: the Node build loads Node's own modules
// with require(), which a bundled ES module cannot do.
import { renderToStaticMarkup } from "react-dom/server.browser";

import { SplitPanes } from "../SplitPanes";
import { leaf, split, type LayoutNode } from "../layout";

interface RenderOptions {
  focusedId?: string;
  zoomedId?: string;
  narrow?: boolean;
}

/** The markup of `layout`, each pane's content being a marker with its id. */
function render(layout: LayoutNode, options: RenderOptions = {}): string {
  return renderToStaticMarkup(
    createElement(SplitPanes, {
      layout,
      focusedId: options.focusedId,
      zoomedId: options.zoomedId,
      narrow: options.narrow ?? false,
      onFocus: () => undefined,
      onLayoutChange: () => undefined,
      renderPane: (sessionId: string) => createElement("pane-content", { id: sessionId }),
    }),
  );
}

interface PaneMarkup {
  pane: string;
  /** The cue drawn right after the pane's content, if any. */
  cue: string | undefined;
  /** Whether the pane's box is marked as keeping its outermost pixel for the cue. */
  marked: boolean;
}

/** Every pane in document order. */
function panes(markup: string): PaneMarkup[] {
  const found: PaneMarkup[] = [];
  const pane =
    /<div([^>]*)><pane-content id="([^"]+)"><\/pane-content>(<div[^>]*data-pane-cue="([^"]+)"[^>]*><\/div>)?/g;
  for (const match of markup.matchAll(pane)) {
    found.push({ pane: match[2], cue: match[4], marked: /\bdata-split-pane=""/.test(match[1]) });
  }
  return found;
}

test("in a split, the focused pane gets the line around it and every other pane the veil", () => {
  const layout = split("horizontal", leaf("a"), split("vertical", leaf("b"), leaf("c")));
  assert.deepEqual(panes(render(layout, { focusedId: "b" })), [
    { pane: "a", cue: "inactive", marked: true },
    { pane: "b", cue: "focused", marked: true },
    { pane: "c", cue: "inactive", marked: true },
  ]);
  assert.deepEqual(panes(render(layout, { focusedId: "c" })), [
    { pane: "a", cue: "inactive", marked: true },
    { pane: "b", cue: "inactive", marked: true },
    { pane: "c", cue: "focused", marked: true },
  ]);
});

test("the cue is a layer over the whole pane that lets every press through", () => {
  const markup = render(split("horizontal", leaf("a"), leaf("b")), { focusedId: "a" });
  const layers = markup.match(/<div[^>]*data-pane-cue="[^"]+"[^>]*>/g) ?? [];
  assert.equal(layers.length, 2);
  for (const layer of layers) {
    assert.match(layer, /class="[^"]*\bpointer-events-none\b/, layer);
    assert.match(layer, /class="[^"]*\babsolute\b[^"]*\binset-0\b/, layer);
    assert.match(layer, /aria-hidden="true"/, layer);
  }
  // Colours come from theme tokens: the accent for the line, the terminal's
  // own background, at six parts in a hundred, for the veil.
  const [focused, inactive] = layers;
  assert.match(focused, /box-shadow:inset 0 0 0 1px var\(--term-focus-ring, var\(--color-accent\)\)/);
  assert.match(
    inactive,
    /background-color:var\(--term-pane-inactive-veil, color-mix\(in srgb, var\(--terminal-bg\) 6%, transparent\)\)/,
  );
  assert.doesNotMatch(markup, /#[0-9a-fA-F]{3,8}\b/, "no colour literal");
});

test("a pane on its own shows no cue", () => {
  assert.deepEqual(panes(render(leaf("only"), { focusedId: "only" })), [
    { pane: "only", cue: undefined, marked: false },
  ]);
});

test("a zoomed pane keeps its cue; a narrow window shows one pane without one", () => {
  const layout = split("horizontal", leaf("a"), leaf("b"));
  assert.deepEqual(panes(render(layout, { focusedId: "b", zoomedId: "b" })), [
    { pane: "b", cue: "focused", marked: true },
  ]);
  assert.deepEqual(panes(render(layout, { focusedId: "b", narrow: true })), [
    { pane: "b", cue: undefined, marked: true },
  ]);
});

test("zooming in a narrow window changes nothing about the pane's box", () => {
  // The box is the same size before and after, so nothing measures it again:
  // a native view that had not left the line its pixel would stay over it.
  const layout = split("horizontal", leaf("a"), leaf("b"));
  const box = (zoomedId?: string) =>
    render(layout, { focusedId: "b", narrow: true, zoomedId }).match(/^<div[^>]*>/)?.[0];
  assert.match(box() ?? "", /\bdata-split-pane=""/);
  assert.equal(box("b"), box());
});

test("nothing is drawn on the pane's own box, where the terminal would cover it", () => {
  const layout = split("horizontal", leaf("a"), leaf("b"));
  for (const markup of [render(layout, { focusedId: "a" }), render(layout, { focusedId: "a", zoomedId: "a" })]) {
    assert.doesNotMatch(markup, /class="[^"]*\bring-/);
  }
});
