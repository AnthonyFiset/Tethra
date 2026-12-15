import assert from "node:assert/strict";
import test from "node:test";
import {
  builtinFailureMessage,
  chooseAssistProvider,
  readBuiltinFailure,
  type BuiltinAssistStatus,
} from "../providerChoice";

function status(kind: BuiltinAssistStatus["kind"], retryAfterSecs?: number): BuiltinAssistStatus {
  return { kind, retryAfterSecs };
}

test("a signed-in server with Assist is the default and needs the notice once", () => {
  const first = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: false,
    status: status("available"),
    hasByok: false,
  });
  assert.deepEqual(first, { kind: "builtin", needsNotice: true });
  const again = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: true,
    status: status("available"),
    hasByok: true,
  });
  assert.deepEqual(again, { kind: "builtin", needsNotice: false });
});

test("an advanced override uses the saved provider", () => {
  const route = chooseAssistProvider({
    ownProvider: true,
    noticeSeen: true,
    status: status("available"),
    hasByok: true,
  });
  assert.deepEqual(route, { kind: "byok" });
});

test("an unconfigured or offline server falls back to a saved provider", () => {
  const unconfigured = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: true,
    status: status("unconfigured"),
    hasByok: true,
  });
  assert.equal(unconfigured.kind, "byok");
  if (unconfigured.kind === "byok") {
    assert.match(unconfigured.note ?? "", /not turned on/);
  }
  const offline = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: true,
    status: status("offline"),
    hasByok: true,
  });
  assert.equal(offline.kind, "byok");
  if (offline.kind === "byok") {
    assert.match(offline.note ?? "", /can't reach/);
  }
});

test("without a saved provider the same cases stay unavailable", () => {
  const unconfigured = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: false,
    status: status("unconfigured"),
    hasByok: false,
  });
  assert.equal(unconfigured.kind, "unavailable");
  if (unconfigured.kind === "unavailable") {
    assert.match(unconfigured.message, /not turned on/);
  }
  const offline = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: false,
    status: status("offline"),
    hasByok: false,
  });
  assert.equal(offline.kind, "unavailable");
  if (offline.kind === "unavailable") {
    assert.match(offline.message, /can't reach/);
  }
  const signedOut = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: false,
    status: status("no_sync"),
    hasByok: false,
  });
  assert.equal(signedOut.kind, "unavailable");
});

test("a rate limit does not fall through to a saved provider", () => {
  const route = chooseAssistProvider({
    ownProvider: false,
    noticeSeen: true,
    status: status("rate_limited", 17),
    hasByok: true,
  });
  assert.deepEqual(route, {
    kind: "rate_limited",
    message: "Assist is busy for this device. Try again in 17 seconds.",
  });
});

test("failure text from the desktop round-trips into the same messages", () => {
  const limited = readBuiltinFailure("builtin:rate_limited:9");
  assert.deepEqual(limited, { kind: "rate_limited", retryAfterSecs: 9 });
  assert.ok(limited);
  assert.match(builtinFailureMessage(limited), /9 seconds/);
  assert.equal(readBuiltinFailure("something else"), null);
  const unconfigured = readBuiltinFailure("Error: builtin:unconfigured");
  assert.ok(unconfigured);
  assert.match(builtinFailureMessage(unconfigured), /not turned on/);
  const offline = readBuiltinFailure("builtin:offline");
  assert.ok(offline);
  assert.match(builtinFailureMessage(offline), /can't reach/);
});
