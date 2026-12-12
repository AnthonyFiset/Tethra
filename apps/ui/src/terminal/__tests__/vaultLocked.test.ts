// Whether the vault is locked, as the parts of the terminal know it that act
// without a click: from the start of a window, and through every change.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as ipc from "../../lib/ipc";
import { followVault } from "../vaultLocked";

/** Let what has been asked of the backend be answered. */
const answered = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a window that opens takes the vault for locked until it has heard, and follows every change", async () => {
  const isLocked = followVault(ipc);
  assert.equal(isLocked(), true);
  await answered();
  assert.equal(isLocked(), false);

  await ipc.vaultLock();
  assert.equal(isLocked(), true);
  await ipc.vaultUnlock("");
  assert.equal(isLocked(), false);
});

test("a window can open on a locked vault", async (t) => {
  t.after(() => ipc.vaultUnlock(""));
  await ipc.vaultLock();
  const isLocked = followVault(ipc);
  await answered();
  assert.equal(isLocked(), true);
  await ipc.vaultUnlock("");
  assert.equal(isLocked(), false);
});

test("an answer from before a change is not believed after it, and no answer leaves the vault locked", async () => {
  const open = { exists: true, unlocked: true, recoveryAvailable: true };
  let answer: (status: typeof open) => void = () => undefined;
  let lock: () => void = () => undefined;
  const late = followVault({
    onVaultStatus: () => Promise.resolve(() => undefined),
    onVaultLocked: (handler) => {
      lock = handler;
      return Promise.resolve(() => undefined);
    },
    vaultStatus: () => new Promise((resolve) => (answer = resolve)),
  });
  await answered();
  lock();
  answer(open);
  await answered();
  assert.equal(late(), true);

  let report: (status: typeof open) => void = () => undefined;
  const silent = followVault({
    onVaultStatus: (handler) => {
      report = handler;
      return Promise.resolve(() => undefined);
    },
    onVaultLocked: () => Promise.resolve(() => undefined),
    vaultStatus: () => Promise.reject(new Error("no answer")),
  });
  await answered();
  assert.equal(silent(), true);
  report(open);
  assert.equal(silent(), false);
});
