// The session list: what a row says of the program that runs in its session.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createElement } from "react";
// The build of the renderer that needs no Node built-in, as in the app.
import { renderToString } from "react-dom/server.browser";

import {
  createTerminal,
  disposeTerminal,
  scheduleFlushBlockPhases,
  writeTerminal,
} from "../../terminal/registry";
import { LeftRail, type RailRunningItem } from "../LeftRail";
import { TooltipProvider } from "../ui/Tooltip";

function rail(item: Partial<RailRunningItem>): string {
  const list = createElement(LeftRail, {
    variant: "sessions",
    collapsed: false,
    vaultStatus: { unlocked: true } as Parameters<typeof LeftRail>[0]["vaultStatus"],
    hostCount: 0,
    activeTunnelCount: 0,
    runningItems: [{ key: "one", label: "Build box", hostId: "host", openSessionId: "tab", ...item }],
    hosts: [],
    activeNav: null,
    onNav: () => undefined,
    onGoHome: () => undefined,
    onOpenVault: () => undefined,
    onSettings: () => undefined,
    onOpenRunning: () => undefined,
  });
  return renderToString(createElement(TooltipProvider, null, list));
}

test("sessions of one name are told apart by the directory they are in", () => {
  const html = rail({ label: "Local", directory: "~/src/app" });
  assert.match(html, /aria-label="Local, in app"/);
  assert.ok(html.indexOf(">Local<") < html.indexOf(">app<"));
  assert.match(rail({ label: "Local", directory: "~" }), /aria-label="Local, in ~"/);
  // A project's directory has the project's name as a rule.
  assert.match(rail({ label: "app · Build box", directory: "/srv/app" }), /aria-label="app · Build box"/);
  // What a shell reports is drawn as text that hides nothing.
  assert.match(rail({ directory: "/srv/a\u202eb" }), /in a\ufffdb"/);
});

test("a row names the session first, then its program, until the session has ended", async (t) => {
  const id = "left-rail-1";
  createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(id));
  scheduleFlushBlockPhases(id, { phase: "outputStart" });
  writeTerminal(id, new TextEncoder().encode("\u001b]2;notes.md - editor\u0007"));
  // A title is told once it has stood for a moment.
  let live = "";
  for (let i = 0; i < 200 && !live.includes("notes.md"); i += 1) {
    await new Promise((done) => setTimeout(done, 50));
    live = rail({ titleSessionId: id });
  }
  assert.match(live, /aria-label="Build box, running notes\.md - editor"/);
  assert.ok(live.indexOf(">Build box<") < live.indexOf(">notes.md - editor<"));

  // The connection broke while the editor ran: no prompt follows, and the
  // terminal stays so that its last screen can be read.
  const ended = rail({ titleSessionId: id, offline: true });
  assert.match(ended, /aria-label="Build box"/);
  assert.doesNotMatch(ended, /notes\.md/);

  assert.match(rail({}), /aria-label="Build box"/);
});
