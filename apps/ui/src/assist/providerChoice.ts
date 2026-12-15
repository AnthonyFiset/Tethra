/**
 * Which Assist path a request takes.
 *
 * Built-in is the default once the sync server says it is available. A saved
 * key is the fallback when built-in is off or unreachable, and the override
 * when the user turns on "Use my own provider". A rate limit never falls
 * through to that key.
 */

export type BuiltinAssistKind =
  | "available"
  | "unconfigured"
  | "offline"
  | "locked"
  | "no_sync"
  | "rate_limited";

export interface BuiltinAssistStatus {
  kind: BuiltinAssistKind;
  retryAfterSecs?: number;
}

export type AssistRoute =
  | { kind: "builtin"; needsNotice: boolean }
  | { kind: "byok"; note?: string }
  | { kind: "unavailable"; message: string }
  | { kind: "rate_limited"; message: string };

const UNCONFIGURED = "Built-in Assist is not turned on for this sync server.";
const OFFLINE = "Built-in Assist can't reach the sync server.";
const LOCKED = "Unlock the vault to use built-in Assist.";
const NO_SYNC = "Assist is off until a provider is set up.";

export function chooseAssistProvider(input: {
  ownProvider: boolean;
  noticeSeen: boolean;
  status: BuiltinAssistStatus;
  hasByok: boolean;
}): AssistRoute {
  if (input.status.kind === "rate_limited" && !input.ownProvider) {
    return {
      kind: "rate_limited",
      message: rateLimitedMessage(input.status.retryAfterSecs),
    };
  }
  if (input.ownProvider) {
    if (input.hasByok) return { kind: "byok" };
    return {
      kind: "unavailable",
      message:
        "Use my own provider is on, and no provider is saved. Turn that off to use Tethra Assist, or add one in Advanced.",
    };
  }
  if (input.status.kind === "available") {
    return { kind: "builtin", needsNotice: !input.noticeSeen };
  }
  const fallback = fallbackCopy(input.status.kind);
  if (input.hasByok && input.status.kind !== "no_sync") {
    return { kind: "byok", note: `Using your own provider. ${fallback}` };
  }
  if (input.hasByok && input.status.kind === "no_sync") {
    return { kind: "byok" };
  }
  return { kind: "unavailable", message: fallback };
}

function fallbackCopy(kind: BuiltinAssistKind): string {
  switch (kind) {
    case "unconfigured":
      return UNCONFIGURED;
    case "offline":
      return OFFLINE;
    case "locked":
      return LOCKED;
    case "no_sync":
      return NO_SYNC;
    case "available":
      return UNCONFIGURED;
    case "rate_limited":
      return rateLimitedMessage(undefined);
  }
}

export function rateLimitedMessage(retryAfterSecs: number | undefined): string {
  const seconds = retryAfterSecs && retryAfterSecs > 0 ? retryAfterSecs : 1;
  return `Assist is busy for this device. Try again in ${seconds} seconds.`;
}

export function readBuiltinFailure(
  message: string,
): { kind: string; retryAfterSecs?: number } | null {
  const match = message.match(
    /builtin:(unauthorized|unconfigured|offline|upstream|empty|rate_limited)(?::(\d+))?/,
  );
  if (!match) return null;
  const retry = match[2] ? Number(match[2]) : undefined;
  return {
    kind: match[1],
    retryAfterSecs: retry !== undefined && Number.isFinite(retry) ? retry : undefined,
  };
}

export function builtinFailureMessage(failure: {
  kind: string;
  retryAfterSecs?: number;
}): string {
  switch (failure.kind) {
    case "rate_limited":
      return rateLimitedMessage(failure.retryAfterSecs);
    case "unconfigured":
      return UNCONFIGURED;
    case "offline":
      return OFFLINE;
    case "unauthorized":
      return LOCKED;
    default:
      return "Built-in Assist didn't get a reply. Try again.";
  }
}
