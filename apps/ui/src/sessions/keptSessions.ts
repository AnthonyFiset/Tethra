/**
 * The tmux sessions this app has started on hosts and has not seen the end of.
 *
 * A host is asked for its sessions only when the user looks. Until then this
 * list says that there are some: where they run and what tmux calls them, and
 * nothing of what runs in them. Any of them may have ended since.
 */
const KEY = "tethra.sessions.known.v1";
/** The oldest are forgotten first. Asking their host still finds them. */
const LIMIT = 200;
const NAME = /^tethra-[A-Za-z0-9._-]{1,57}$/;

export interface KnownSession {
  readonly hostId: string;
  readonly name: string;
}

function raw(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function parseKnown(text: string): KnownSession[] {
  try {
    const list: unknown = JSON.parse(text || "[]");
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: Partial<KnownSession> | null) =>
      typeof entry?.hostId === "string" && typeof entry.name === "string" && NAME.test(entry.name)
        ? [{ hostId: entry.hostId, name: entry.name }]
        : [],
    );
  } catch {
    return [];
  }
}

const listeners = new Set<() => void>();

function change(update: (known: KnownSession[]) => KnownSession[]): void {
  const before = raw();
  const after = JSON.stringify(update(parseKnown(before)).slice(-LIMIT));
  if (after === (before || "[]")) return;
  try {
    localStorage.setItem(KEY, after);
  } catch {
    // Without it the hosts still say what they have when they are asked.
  }
  for (const listener of [...listeners]) listener();
}

/** Hosts that have said that they have no tmux. A shell there ends with its tab. */
const withoutTmux = new Set<string>();

export const lacksTmux = (hostId: string): boolean => withoutTmux.has(hostId);

/** The host has said whether it has tmux. */
export function noteTmux(hostId: string, has: boolean): void {
  if (has === !withoutTmux.has(hostId)) return;
  if (has) withoutTmux.delete(hostId);
  else withoutTmux.add(hostId);
  if (!has) replaceKnown(hostId, []);
  for (const listener of [...listeners]) listener();
}

/** A tab is connected to the session. */
export function noteKnown(hostId: string, name: string): void {
  if (withoutTmux.has(hostId)) return;
  change((known) =>
    known.some((entry) => entry.name === name) ? known : [...known, { hostId, name }],
  );
}

/** The session has ended. */
export function forgetKnown(name: string): void {
  change((known) => known.filter((entry) => entry.name !== name));
}

/** The host has said which sessions it has, or `[]` when it is in the vault no more. */
export function replaceKnown(hostId: string, names: readonly string[]): void {
  change((known) => [
    ...known.filter((entry) => entry.hostId !== hostId),
    ...names.map((name) => ({ hostId, name })),
  ]);
}

/** For useSyncExternalStore: the list as it is stored. */
export const knownSnapshot = raw;

export function subscribeKnown(listener: () => void): () => void {
  listeners.add(listener);
  // Another window has changed it.
  const stored = (event: StorageEvent): void => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", stored);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", stored);
  };
}

/** How many sessions each host goes on with that no tab of this window shows. */
export function countKnown(
  known: readonly KnownSession[],
  shown: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { hostId, name } of known) {
    if (!shown.has(name)) counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
  }
  return counts;
}
