/**
 * Whether the vault is locked. Terminals live on behind the lock screen, so
 * whatever of theirs acts without a click on something in view, such as a
 * shortcut of the window, asks here first and does nothing while it is.
 */

import { onVaultLocked, onVaultStatus, vaultStatus } from "../lib/ipc";

type Backend = Pick<typeof import("../lib/ipc"), "onVaultLocked" | "onVaultStatus" | "vaultStatus">;

/** Follow the vault from now on. What is returned says whether it is locked. */
export function followVault(backend: Backend): () => boolean {
  // Until it has been heard otherwise: a window can open on a locked vault.
  let locked = true;
  // A change that was reported is newer than an answer still to come.
  let reported = false;
  const report = (now: boolean): void => {
    locked = now;
    reported = true;
  };
  const follow = async (): Promise<void> => {
    await Promise.all([
      backend.onVaultStatus(({ unlocked }) => report(!unlocked)),
      backend.onVaultLocked(() => report(true)),
    ]);
    const { unlocked } = await backend.vaultStatus();
    if (!reported) locked = !unlocked;
  };
  // Without an answer it stays locked until a change is reported.
  void follow().catch(() => undefined);
  return () => locked;
}

export const isVaultLocked = followVault({ onVaultLocked, onVaultStatus, vaultStatus });
