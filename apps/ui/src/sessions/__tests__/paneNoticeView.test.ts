import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { PaneNoticeView } from "../PaneNoticeView";
import { paneNotice } from "../paneStatus";

const notice = paneNotice(
  { kind: "terminal", hostId: "h", everConnected: true, status: { s: "detached" } },
  "Pi cluster",
  0,
);

for (const shape of ["strip", "page"] as const) {
  test(`${shape}: the buttons of a pane that is not seen are out of the keyboard's reach`, () => {
    assert.ok(notice);
    const html = (inert: boolean): string =>
      renderToStaticMarkup(
        createElement(PaneNoticeView, { notice, shape, inert, onAction: () => undefined }),
      );
    assert.match(html(true), /^<div[^>]* inert=""/);
    assert.doesNotMatch(html(false), /inert/);
    assert.match(html(false), /Reattach/);
  });
}
