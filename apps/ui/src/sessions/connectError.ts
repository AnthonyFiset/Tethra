/**
 * What the backend says when a session cannot be opened.
 *
 * It may put a code in front (`E_AUTH: authentication failed`). Where there is
 * none, the sentences of `redacted_error` in the backend decide.
 */

/** Trying the same again gives the same answer, or does harm, as with a password that is wrong. */
const NOT_BY_ITSELF: readonly RegExp[] = [
  /^E_(AUTH|HOSTKEY|LOCKED|CONFIG|GONE)\b/,
  /authentication failed/i,
  /credentials not available/i,
  /host key/i,
  /vault is locked/i,
  /invalid private key/i,
  /^host not found/i,
  /^invalid /i,
  /denied by approval/i,
  /is missing from the vault/i,
];

function words(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).trim();
}

/** The reason in plain words, without a code. Another machine may have written it: show it through displaySafe. */
export function connectErrorText(reason: unknown): string {
  return words(reason)
    .replace(/^Error:\s*/, "")
    .replace(/^E_[A-Z]+:\s*/, "");
}

/** True when the host answers and does not have the session any more. */
export function sessionIsGone(reason: unknown): boolean {
  return /^(Error:\s*)?E_GONE\b/.test(words(reason));
}

/** True when the vault was locked, and so nobody has asked the host. */
export function refusedByLock(reason: unknown): boolean {
  return /^(Error:\s*)?(E_LOCKED\b|vault is locked$)/i.test(words(reason));
}

/** True when only the user can do something about it, so nothing is tried again by itself. */
export function connectErrorIsPermanent(reason: unknown): boolean {
  const text = words(reason).replace(/^Error:\s*/, "");
  return NOT_BY_ITSELF.some((pattern) => pattern.test(text));
}
