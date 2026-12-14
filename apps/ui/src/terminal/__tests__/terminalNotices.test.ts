// TerminalNotices.tsx rendered to markup: what the strip puts in the page for
// the rows in the store. No page is needed for that; the timing of rows is
// the store's and is tested with it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";

import { TerminalNotices } from "../TerminalNotices";
import { installNotices, pushNotice, type NoticeInput } from "../notices";

let created = 0;

function open(t: TestContext): {
  sessionId: string;
  push(notice: Omit<NoticeInput, "sessionId">): void;
  markup(props?: { visible?: boolean; findOpen?: boolean }): string;
} {
  const sessionId = `strip-${++created}`;
  const disposables: Array<{ dispose(): void }> = [];
  installNotices({ sessionId, onDispose: (d) => disposables.push(d) });
  t.after(() => {
    for (const d of disposables.splice(0)) d.dispose();
  });
  return {
    sessionId,
    push: (notice) => pushNotice({ ...notice, sessionId }),
    markup: (props = {}) =>
      renderToStaticMarkup(
        createElement(TerminalNotices, { sessionId, visible: true, findOpen: false, ...props }),
      ),
  };
}

/** The markup of each row, in the order drawn. */
function rows(markup: string): string[] {
  return markup.split(/(?=<div data-notice-key=)/).slice(1);
}

test("the strip is a polite live region that is there before any row is", (t) => {
  const { markup } = open(t);
  const html = markup();
  assert.match(html, /^<div role="status" aria-live="polite" aria-atomic="false"/);
  assert.deepEqual(rows(html), []);
  assert.match(html, /pointer-events-none/, "the strip itself takes no clicks from the terminal");
});

test("each notice is one row: a dot for its tone and its text", (t) => {
  const { push, markup } = open(t);
  push({ key: "osc52-write", tone: "success", text: "A program copied 1,204 characters to the clipboard" });
  push({ key: "osc52-read", tone: "info", text: "A program read the clipboard" });
  push({ key: "paste-controls", tone: "warning", text: "Removed 3 hidden control characters from the pasted text" });
  const drawn = rows(markup());
  assert.equal(drawn.length, 3);

  assert.match(drawn[0], /^<div data-notice-key="osc52-write" data-notice-tone="success"/);
  assert.match(drawn[0], />A program copied 1,204 characters to the clipboard<\/p>/);
  assert.match(drawn[0], /<span class="[^"]*\bbg-success\b[^"]*"><\/span>/);
  assert.match(drawn[1], /^<div data-notice-key="osc52-read" data-notice-tone="info"/);
  assert.match(drawn[1], /<span class="[^"]*\bbg-fg-subtle\b[^"]*"><\/span>/);
  assert.match(drawn[2], /^<div data-notice-key="paste-controls" data-notice-tone="warning"/);
  assert.match(drawn[2], /<span class="[^"]*\bbg-warning\b[^"]*"><\/span>/);

  for (const row of drawn) {
    assert.match(row, /pointer-events-auto/, "a row can be pointed at");
    assert.doesNotMatch(row, /<button/, "no action was given");
    assert.doesNotMatch(row, /role="progressbar"/);
  }
});

test("an action is a button that says what it does", (t) => {
  const { push, markup } = open(t);
  push({
    key: "osc52-read-refused",
    tone: "warning",
    text: "A program asked to read the clipboard. Tethra did not allow it.",
    action: { label: "Settings", run: () => undefined },
  });
  const [row] = rows(markup());
  assert.match(row, /<button type="button" class="[^"]*">Settings<\/button>/);
  assert.match(row, /<button[^>]*\bfocus-visible:ring-2\b/, "keyboard focus on it is visible");
});

test("a long label is held to half of the strip, so the text beside it keeps room in a narrow terminal", (t) => {
  const { push, markup } = open(t);
  push({ key: "long", tone: "info", text: "A program asked for something", action: { label: "W".repeat(24), run: () => undefined } });
  const html = markup();
  // The limit is counted in the strip's width, so the strip has to be the
  // container it is counted in; without one it would be the window's width.
  assert.match(html, /^<div role="status"[^>]* class="[^"]*@container/);
  const [row] = rows(html);
  assert.match(row, /<button type="button" class="[^"]*\bmax-w-\[50cqw\][^"]*\bwrap-anywhere\b[^"]*">W{24}<\/button>/);
});

test("in a strip too narrow for both, the button goes below the text", (t) => {
  const { push, markup } = open(t);
  const text = "A program asked to read the clipboard. Tethra did not allow it.";
  push({ key: "refused", tone: "warning", text, action: { label: "Settings", run: () => undefined } });
  const [row] = rows(markup());
  // The row may break into two lines, and then the dot and the text take all
  // of the first one. Both at the same width of the strip, or the text would
  // be squeezed at the widths in between.
  const breaks = /^<div [^>]*class="[^"]*@max-\[([\d.]+rem)\]:flex-wrap\b/.exec(row)?.[1];
  assert.ok(breaks, "the row can break");
  assert.ok(row.includes(`@max-[${breaks}]:basis-full"><span aria-hidden="true"`), "the text's line is its own");
  assert.ok(row.includes(`@max-[${breaks}]:max-w-full`), "and the label has the other");
  assert.ok(row.indexOf(text) < row.indexOf("<button"), "read and reached in this order");
});

test("progress is drawn as a bar with the share done, and its row is not read out again as it moves", (t) => {
  const { push, markup } = open(t);
  push({
    key: "paste-progress",
    tone: "info",
    text: "Pasting 1 MB of 4 MB",
    progress: { done: 1, total: 4 },
    action: { label: "Cancel", run: () => undefined },
  });
  const [row] = rows(markup());
  assert.match(row, /^<div data-notice-key="paste-progress"[^>]*\baria-live="off"/);
  assert.match(row, /role="progressbar"[^>]*aria-valuemin="0" aria-valuemax="100" aria-valuenow="25"/);
  assert.match(row, /style="width:25%"/);
  assert.match(row, />Cancel<\/button>/);

  const labelledBy = /role="progressbar" aria-labelledby="([^"]+)"/.exec(row)?.[1];
  assert.ok(labelledBy, "the bar is named by the row's text");
  assert.ok(row.includes(`<p id="${labelledBy}"`));
});

test("text is drawn as text, never as markup", (t) => {
  const { push, markup } = open(t);
  push({
    key: "a",
    tone: "info",
    text: '<img src=x onerror="alert(1)"> & more',
    action: { label: "<b>Go</b>", run: () => undefined },
  });
  const html = markup();
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; more"));
  assert.ok(html.includes("&lt;b&gt;Go&lt;/b&gt;"));
  assert.doesNotMatch(html, /<img|<b>/);
});

test("nothing is drawn while the session is not on screen", (t) => {
  const { push, markup } = open(t);
  push({ key: "a", tone: "info", text: "waiting" });
  assert.deepEqual(rows(markup({ visible: false })), []);
  assert.equal(rows(markup({ visible: true })).length, 1);
});

test("the strip moves down when the find bar is open", (t) => {
  const { markup } = open(t);
  const top = (html: string): string[] => /class="([^"]*)"/.exec(html)?.[1].split(" ").filter((c) => /^(top|mt)-/.test(c)) ?? [];
  // Both begin below a pinned header, where there is one.
  assert.deepEqual(top(markup({ findOpen: false })), ["mt-(--block-pinned-h)", "top-2"]);
  assert.deepEqual(top(markup({ findOpen: true })), ["mt-(--block-pinned-h)", "top-13"]);
});
