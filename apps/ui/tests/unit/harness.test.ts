// The contract of the unit-test harness itself: scripts/ui-test.mjs, the
// stubs in tests/stubs/ and the types in tests/types/. Every other test relies
// on what is pinned here. If one of these fails, fix the harness, not the test.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import "@xterm/xterm/css/xterm.css";
import * as overlay from "@ui/terminal/blockOverlay";
import dot from "@tests/fixtures/dot.svg";
import { overlayCalls, resetOverlayCalls } from "@tests/stubs/blockOverlay";

test("browser globals that exist: window, self, storage, navigator", () => {
  assert.equal(window, globalThis);
  assert.equal(self, globalThis);
  assert.equal(typeof window.setTimeout, "function");

  assert.equal(localStorage.length, 0, "storage starts empty in every test file");
  localStorage.setItem("tethra.test", "1");
  assert.equal(window.localStorage.getItem("tethra.test"), "1");
  assert.equal(localStorage.key(0), "tethra.test");
  localStorage.removeItem("tethra.test");
  assert.equal(localStorage.getItem("tethra.test"), null);
  assert.notEqual(sessionStorage, localStorage);

  assert.equal(navigator.platform, "MacIntel", "the same platform on every machine");
  assert.equal(navigator.language, "en-US");
  assert.match(navigator.userAgent, /AppleWebKit/);
  assert.doesNotMatch(navigator.userAgent, /Chrome|Chromium/);
});

test("browser globals that are deliberately missing: there is no DOM", () => {
  for (const name of ["document", "matchMedia", "getComputedStyle", "ResizeObserver", "MutationObserver"]) {
    assert.equal(name in globalThis, false, `${name} must stay undefined`);
  }
  assert.equal("clipboard" in navigator, false);
  assert.equal("addEventListener" in window, false);
});

test("requestAnimationFrame runs callbacks later, in request order, and can be cancelled", async () => {
  const order: string[] = [];
  const done = new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      order.push("first");
      requestAnimationFrame((time) => {
        order.push("nested");
        assert.equal(typeof time, "number");
        resolve();
      });
    });
    const cancelled = requestAnimationFrame(() => order.push("cancelled"));
    requestAnimationFrame(() => order.push("second"));
    cancelAnimationFrame(cancelled);
  });
  assert.deepEqual(order, [], "nothing runs synchronously");
  await done;
  assert.deepEqual(order, ["first", "second", "nested"]);
});

test("node:test mock timers drive timeouts, Date and animation frames", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let frames = 0;
  let fired = false;
  requestAnimationFrame(() => frames++);
  window.setTimeout(() => (fired = true), 250);
  assert.equal(Date.now(), 1_000);

  t.mock.timers.tick(1);
  assert.equal(frames, 1);
  assert.equal(fired, false);

  t.mock.timers.tick(249);
  assert.equal(fired, true);
  assert.equal(Date.now(), 1_250);
});

test("timers are typed as in the browser, so application modules type-check here too", () => {
  // Type-level: these two lines fail `tsc -b` if tests/types/dom-timers.d.ts
  // stops taking effect. (At run time Node's timer is an object; application
  // code only ever hands it back to clearTimeout.)
  const timeout: number = setTimeout(() => {}, 0);
  const interval: number = setInterval(() => {}, 1_000);
  clearTimeout(timeout);
  clearInterval(interval);
});

test("import.meta.env is a development test build with no VITE_ variables", () => {
  assert.equal(import.meta.env.DEV, true);
  assert.equal(import.meta.env.PROD, false);
  assert.equal(import.meta.env.MODE, "test");
  assert.equal(import.meta.env.VITE_TETHRA_MOCK, undefined);
});

test("time zone and locale are the same on every machine", () => {
  assert.equal(new Date(0).getTimezoneOffset(), 0);
  assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC");
  assert.equal(new Intl.NumberFormat().resolvedOptions().locale, "en-US");
  assert.equal((1234.5).toLocaleString(), "1,234.5");
});

test("the working directory is the repository root", () => {
  assert.equal(existsSync("apps/ui/tests/unit/harness.test.ts"), true);
});

test("a stylesheet import has no effect, and an asset import is a string", () => {
  // The stylesheet imported at the top of this file was dropped: there is no
  // document for it to style. An asset is a URL under Vite and a data URL here.
  assert.match(dot, /^data:image\/svg\+xml/);
});

test("src/terminal/blockOverlay.ts is replaced by the recording stub", () => {
  resetOverlayCalls();
  overlay.scheduleBlockOverlaySync("session-1");
  overlay.disposeBlockOverlay("session-1");
  assert.deepEqual(overlayCalls, [
    { fn: "scheduleBlockOverlaySync", sessionId: "session-1" },
    { fn: "disposeBlockOverlay", sessionId: "session-1" },
  ]);
});
