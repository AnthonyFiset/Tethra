// What a pane tells the user about its connection (../paneStatus.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { type PaneNotice, paneDot, paneNotice } from "../paneStatus";
import type { PaneKind, PaneStatus } from "../tabState";

const RLO = "\u202e";

function notice(
  status: PaneStatus,
  { kind = "terminal", everConnected = true }: { kind?: PaneKind; everConnected?: boolean } = {},
): PaneNotice | null {
  return paneNotice({ kind, status, everConnected, hostId: "h" }, "web-1", 10_000);
}
const actions = (shown: PaneNotice | null): string[] => shown?.actions.map((action) => action.id) ?? [];

test("a pane that works, or connects for the first time, has nothing to say here", () => {
  assert.equal(notice({ s: "connected", since: 0, attempts: 0 }), null);
  assert.equal(notice({ s: "connecting", attempt: 0 }, { everConnected: false }), null);
  assert.equal(notice({ s: "connecting", attempt: 0 }, { kind: "local" }), null);
});

test("a wait says how long it still is, and never less than a second", () => {
  const at = (retryAt: number): string | undefined =>
    notice({ s: "waiting", attempt: 2, retryAt, why: "" })?.detail;
  assert.equal(at(14_200), "Trying again in 5 s, attempt 2 of 6.");
  assert.equal(at(9_000), "Trying again in 1 s, attempt 2 of 6.");
  assert.deepEqual(actions(notice({ s: "waiting", attempt: 1, retryAt: 0, why: "" })), ["retry", "close"]);
});

test("a pane that only says that it connects does connect", () => {
  // Nothing but an attempt under way is called one: a pane whose connection
  // is gone for good says so.
  for (const status of [
    { s: "waiting", attempt: 1, retryAt: 20_000, why: "" },
    { s: "detached" },
    { s: "ended", status: null, signal: null },
    { s: "failed", what: "lost", error: "", permanent: true, attempts: 0 },
  ] as const) {
    assert.doesNotMatch(notice(status)?.title ?? "", /connecting/i, status.s);
  }
  assert.match(notice({ s: "connecting", attempt: 3 })?.title ?? "", /^Connecting to web-1/);
});

test("an exit status is named when it is known and not made up when it is not", () => {
  assert.equal(notice({ s: "ended", status: 3, signal: null })?.title, "Session ended (exit 3)");
  assert.equal(notice({ s: "ended", status: null, signal: null })?.title, "Session ended");
  assert.equal(notice({ s: "ended", status: null, signal: "TERM" })?.title, "Session ended (signal TERM)");
});

test("the name of a signal and an error are the server's words and cannot disguise themselves", () => {
  const signal = notice({ s: "ended", status: null, signal: `X${RLO}\u001b[31m\n${"y".repeat(400)}` })?.title ?? "";
  assert.doesNotMatch(signal, /[\u0000-\u001f\u202e]/);
  assert.ok([...signal].length < 60, signal);
  const error = `kex ${RLO}failed\r\n\u0007${"z".repeat(900)}`;
  for (const status of [
    { s: "failed", what: "connect", error, permanent: false, attempts: 0 },
    { s: "failed", what: "lost", error, permanent: false, attempts: 6 },
    { s: "waiting", attempt: 1, retryAt: 20_000, why: error },
  ] as const) {
    const detail = notice(status)?.detail ?? "";
    assert.match(detail, /^kex /);
    assert.doesNotMatch(detail, /[\u0000-\u001f\u202e]/);
    assert.ok([...detail].length < 320, `${[...detail].length}`);
  }
});

test("an error says what helps, and leads to the host's settings when the answer is there", () => {
  const failed = (error: string): PaneNotice | null =>
    notice({ s: "failed", what: "connect", error, permanent: true, attempts: 0 }, { everConnected: false });
  const login = failed("authentication failed");
  assert.equal(login?.title, "Couldn’t connect to web-1");
  assert.match(login?.detail ?? "", /password or key/);
  assert.deepEqual(actions(login), ["retry", "editHost", "close"]);
  assert.match(failed("I/O error: Connection refused (os error 61)")?.detail ?? "", /port/);
  assert.doesNotMatch(failed("I/O error: Connection refused (os error 61)")?.detail ?? "", /os error/);
  // A host that is not there any more has no settings.
  assert.deepEqual(actions(failed("host not found: 1234")), ["retry", "close"]);
  // Another key than last time is not put right in a form.
  assert.deepEqual(actions(failed("host key changed; connection refused")), ["retry", "close"]);
  assert.match(failed("host key changed; connection refused")?.detail ?? "", /right machine/);
});

test("a connection that was lost for good leads there only when that is why", () => {
  const lost = (error: string, permanent: boolean): string[] =>
    actions(notice({ s: "failed", what: "lost", error, permanent, attempts: 3 }));
  // It worked a moment ago: the host is down, not set up wrongly.
  assert.deepEqual(lost("connection refused", false), ["retry", "close"]);
  assert.deepEqual(lost("authentication failed", true), ["retry", "editHost", "close"]);
  assert.deepEqual(lost("", false), ["retry", "close"]);
});

test("a detached session can be gone back to, ended, or left", () => {
  const shown = notice({ s: "detached" });
  assert.deepEqual(actions(shown), ["reattach", "endSession", "close"]);
  assert.match(shown?.detail ?? "", /goes on at web-1/);
});

test("a local shell has no host to speak of", () => {
  const failed = notice(
    { s: "failed", what: "connect", error: "no such file", permanent: false, attempts: 0 },
    { kind: "local", everConnected: false },
  );
  assert.equal(failed?.title, "The shell could not be started");
  assert.deepEqual(actions(failed), ["retry", "close"]);
  const start = notice(
    { s: "failed", what: "start", error: "exit 1", permanent: true, attempts: 0 },
    { kind: "local" },
  );
  assert.equal(start?.title, "The session ended as soon as it started (exit 1)");
  assert.doesNotMatch(JSON.stringify([failed, start]), /web-1/);
});

test("only a pane with a connection has the dot of a session that runs", () => {
  const connected = { status: { s: "connected", since: 0, attempts: 0 } } as const;
  assert.equal(paneDot(connected, undefined), undefined);
  assert.equal(paneDot(connected, "done"), "done");
  for (const status of [
    { s: "connecting", attempt: 0 },
    { s: "waiting", attempt: 1, retryAt: 0, why: "" },
    { s: "detached" },
    { s: "ended", status: 0, signal: null },
  ] as const) {
    assert.equal(paneDot({ status }, "running"), "waiting", status.s);
  }
  const failed = { s: "failed", what: "lost", error: "", permanent: false, attempts: 6 } as const;
  assert.equal(paneDot({ status: failed }, "done"), "failed");
});

test("a pane that waits for the unlock says so, and asks for nothing", () => {
  const shown = notice({ s: "paused" });
  assert.match(shown?.title ?? "", /locked/);
  assert.match(shown?.detail ?? "", /web-1/);
  assert.deepEqual(actions(shown), ["close"]);
  assert.equal(paneDot({ status: { s: "paused" } }, "running"), "waiting");
});
