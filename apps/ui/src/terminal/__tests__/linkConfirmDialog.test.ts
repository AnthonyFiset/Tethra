// LinkConfirmDialog.tsx: the address in the question, rendered to markup. The
// dialog around it is drawn through a portal, which needs a document; it is
// checked in a real browser engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";

import { LinkAddress } from "../LinkConfirmDialog";
import { classifyTarget } from "../pure/linkText";

/** The lines of the address in the question, and the markup they stand in. */
function address(target: string): { lines: string[]; html: string } {
  const verdict = classifyTarget(target);
  assert.ok(verdict.kind === "open");
  const html = renderToStaticMarkup(createElement(LinkAddress, { target: verdict }));
  const lines = [...html.matchAll(/<div data-selectable="true" class="[^"]*">([^<]*)<\/div>/g)].map(([, text]) => text);
  return { lines, html };
}

test("the question shows the host on a line of its own, and the name nowhere near it", () => {
  const { lines, html } = address(
    "https://accounts.google.com-signin-v2-identifier-flowName-GlifWebSignIn@evil.example/accounts.google.com/signin/v2/identifier",
  );
  assert.deepEqual(lines, ["evil.example", "/accounts.google.com/signin/v2/identifier"]);
  assert.doesNotMatch(html, /GlifWebSignIn/);
});

test("a long host is wrapped, never cut, and there is no empty line without a path", () => {
  const host = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example`;
  const { lines, html } = address(`https://user@${host}/`);
  assert.deepEqual(lines, [host]);
  assert.match(html, /^<div role="group" aria-label="Where the link goes" class="[^"]*\bbreak-all\b/);
  assert.doesNotMatch(html, /truncate|line-clamp/);
});

test("what a program wrote is drawn as text, never as markup", () => {
  const { html } = address("https://user@example.com/?q=<b>&amp;'");
  assert.doesNotMatch(html, /<b>/);
});
