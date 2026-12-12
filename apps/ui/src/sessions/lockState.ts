/**
 * Whether the vault is locked, for code that is no part of React and has
 * nobody to ask. The app component tells it, from what the backend says.
 */
let locked = false;
let lastLock = Number.NEGATIVE_INFINITY;

export function noteVaultLocked(isLocked: boolean, at = Date.now()): void {
  locked = isLocked;
  if (isLocked) lastLock = at;
}

/** Nobody sees the terminals now, and no program in them may reach past the lock screen. */
export function vaultIsLocked(): boolean {
  return locked;
}

/** Whether the vault has been locked at `at` or later, also if it is unlocked again. */
export function lockedSince(at: number): boolean {
  return locked || lastLock >= at;
}
