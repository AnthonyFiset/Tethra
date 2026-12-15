import assert from "node:assert/strict";
import { test } from "node:test";

import { vaultStateLine } from "../LeftRail";

const unlocked = { unlocked: true };
const locked = { unlocked: false };

test("the rail names the sync state and nothing else", () => {
  assert.equal(vaultStateLine(locked, null).text, "locked");
  assert.equal(vaultStateLine(unlocked, null).text, "unlocked");
  assert.equal(
    vaultStateLine(unlocked, {
      configured: true,
      lastError: null,
      lastSyncedAt: null,
    }).text,
    "waiting to sync",
  );
  assert.equal(
    vaultStateLine(unlocked, {
      configured: true,
      lastError: null,
      lastSyncedAt: "2026-12-14T00:00:00Z",
    }).text,
    "synced",
  );
  assert.equal(
    vaultStateLine(
      unlocked,
      { configured: true, lastError: "no", lastSyncedAt: "2026-12-14T00:00:00Z" },
      true,
    ).text,
    "syncing",
  );
  assert.equal(
    vaultStateLine(unlocked, {
      configured: true,
      lastError: "refused",
      lastSyncedAt: "2026-12-14T00:00:00Z",
    }).text,
    "sync error",
  );
  assert.equal(
    vaultStateLine(unlocked, {
      configured: true,
      lastError: null,
      lastSyncedAt: "2026-12-14T00:00:00Z",
      deviceSync: false,
    }).text,
    "sync off",
  );
});
