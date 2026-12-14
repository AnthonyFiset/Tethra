/**
 * Short messages shown over a session's terminal: something a program did
 * that the user should know about, or something Tethra refused.
 *
 * This is the store. It holds at most three rows per session, gives each its
 * lifetime, and knows nothing about how they are drawn: TerminalNotices.tsx
 * draws them and tells the store when a session's strip is on screen.
 *
 * A row's clock runs only while its session is shown and the pointer is not
 * over the row. A notice for a session that is not on screen waits there. One
 * that concerns more than its session is shown in the one on screen as well.
 */

import { displaySafe } from "./pure/displaySafe";

export type NoticeTone = "info" | "success" | "warning";

export interface NoticeInput {
  sessionId: string;
  /** A notice with the same key replaces the one on show. */
  key: string;
  tone: NoticeTone;
  text: string;
  /** At most one action, shown as a text button. */
  action?: { label: string; run(): void };
  /**
   * How long the notice stays, in milliseconds. Four seconds when absent,
   * eight when the notice offers an action.
   */
  ttlMs?: number;
  /** A repeat of the same key inside this window is not shown. */
  rateLimitMs?: number;
  /**
   * Work in progress. Such a notice has no lifetime: it stays until a notice
   * with the same key replaces it or it is dismissed.
   */
  progress?: { done: number; total: number };
  /**
   * The text for another session, given the name of this one: something that
   * the user has to know wherever they are, as with a changed clipboard.
   */
  elsewhere?: (name: string) => string;
}

/** A notice as the strip shows it. The object never changes. */
export interface Notice {
  /** Identifies the row on screen; a notice that replaces a row keeps it. */
  id: number;
  sessionId: string;
  key: string;
  tone: NoticeTone;
  /** Safe to draw: it has passed the display filter. */
  text: string;
  action?: { label: string; run(): void };
  progress?: { done: number; total: number };
}

const MAX_ROWS = 3;
const TTL_MS = 4000;
const TTL_WITH_ACTION_MS = 8000;
const TEXT_MAX = 200;
const ACTION_LABEL_MAX = 24;
/** A timer asked to wait longer than this fires at once instead. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

interface Row {
  notice: Notice;
  /** The whole lifetime; null for a row that stays. */
  ttlMs: number | null;
  /** What is left of it while the clock is stopped. */
  remainingMs: number | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** When the running clock was started. */
  startedAt: number;
  /** How many holders (the pointer, the keyboard) keep the row. */
  holds: number;
}

interface SessionRows {
  /** Oldest first. */
  rows: Row[];
  /** What readers are given: the same object until the rows change. */
  list: readonly Notice[];
  /** When a notice was last shown, by key. */
  shownAt: Map<string, number>;
}

const NONE: readonly Notice[] = Object.freeze([]);

const sessions = new Map<string, SessionRows>();
/** Sessions whose strip is on screen. */
const onScreen = new Set<string>();
/** What the user calls each session. */
const names = new Map<string, string>();
/** For the next strip on screen, by session and key: there was none. */
const unseen = new Map<string, NoticeInput>();
const listeners = new Set<() => void>();
let nextId = 0;

/** How long a notice stays; null when it stays until replaced or dismissed. */
function lifetime(input: NoticeInput): number | null {
  if (input.progress) return null;
  const asked = input.ttlMs;
  if (asked === undefined || Number.isNaN(asked) || asked < 0) {
    return input.action ? TTL_WITH_ACTION_MS : TTL_MS;
  }
  return Math.min(asked, LONGEST_TIMER_MS);
}

function changed(session: SessionRows): void {
  session.list =
    session.rows.length === 0
      ? NONE
      : Object.freeze(session.rows.map((row) => row.notice));
  for (const listener of [...listeners]) listener();
}

function stopClock(row: Row): void {
  if (row.timer === undefined) return;
  clearTimeout(row.timer);
  row.timer = undefined;
  if (row.remainingMs !== null) {
    row.remainingMs = Math.max(0, row.remainingMs - (Date.now() - row.startedAt));
  }
}

function startClock(sessionId: string, session: SessionRows, row: Row): void {
  if (row.timer !== undefined || row.remainingMs === null) return;
  if (row.holds > 0 || !onScreen.has(sessionId)) return;
  row.startedAt = Date.now();
  row.timer = setTimeout(() => {
    row.timer = undefined;
    remove(session, row);
  }, row.remainingMs);
}

function remove(session: SessionRows, row: Row): void {
  const index = session.rows.indexOf(row);
  if (index < 0) return;
  stopClock(row);
  session.rows.splice(index, 1);
  changed(session);
}

function removeAll(session: SessionRows): void {
  for (const row of session.rows) stopClock(row);
  if (session.rows.length === 0) return;
  session.rows = [];
  changed(session);
}

/**
 * Let a session have notices. They are removed, and later ones dropped, once
 * the session is disposed.
 */
export function installNotices(ctx: {
  sessionId: string;
  onDispose(d: { dispose(): void }): void;
}): void {
  const { sessionId } = ctx;
  const previous = sessions.get(sessionId);
  const session: SessionRows = { rows: [], list: NONE, shownAt: new Map() };
  sessions.set(sessionId, session);
  if (previous) removeAll(previous);
  ctx.onDispose({
    dispose: () => {
      if (sessions.get(sessionId) === session) {
        sessions.delete(sessionId);
        names.delete(sessionId);
      }
      removeAll(session);
    },
  });
}

/** Say what the user calls a session. */
export function setNoticesName(sessionId: string, name: string): void {
  names.set(sessionId, name);
}

/** Show a notice of a session that is not on screen in the one that is. */
function showElsewhere({ elsewhere, ...input }: NoticeInput): void {
  const { sessionId, key } = input;
  if (!elsewhere || onScreen.has(sessionId)) return;
  const there = {
    ...input,
    key: `${key} ${sessionId}`,
    text: elsewhere(names.get(sessionId) || "another tab"),
  };
  const front = [...onScreen].at(-1);
  if (front !== undefined) pushNotice({ ...there, sessionId: front });
  else unseen.set(there.key, there);
}

/**
 * Show a notice. It is dropped when its session has no terminal, and when it
 * repeats a key inside the rate limit it names.
 */
export function pushNotice(input: NoticeInput): void {
  const { sessionId, key } = input;
  const session = sessions.get(sessionId);
  if (!session) return;

  const now = Date.now();
  const lastShown = session.shownAt.get(key);
  if (
    input.rateLimitMs !== undefined &&
    lastShown !== undefined &&
    now - lastShown < input.rateLimitMs
  ) {
    return;
  }
  session.shownAt.set(key, now);

  const existing = session.rows.find((row) => row.notice.key === key);
  const notice: Notice = {
    id: existing ? existing.notice.id : ++nextId,
    sessionId,
    key,
    tone: input.tone,
    text: displaySafe(input.text, TEXT_MAX),
  };
  // The row holds its own copies, frozen like the row itself: neither the
  // caller nor a reader can change what is on show.
  if (input.action) {
    notice.action = Object.freeze({
      label: displaySafe(input.action.label, ACTION_LABEL_MAX),
      run: input.action.run,
    });
  }
  if (input.progress) {
    notice.progress = Object.freeze({
      done: input.progress.done,
      total: input.progress.total,
    });
  }
  Object.freeze(notice);
  const ttlMs = lifetime(input);

  let row: Row;
  if (existing) {
    row = existing;
    stopClock(row);
    row.notice = notice;
  } else {
    row = { notice, ttlMs, remainingMs: ttlMs, timer: undefined, startedAt: 0, holds: 0 };
    session.rows.push(row);
    if (session.rows.length > MAX_ROWS) {
      // The oldest row leaves, but one that shows work in progress (it may be
      // the only way to cancel that work) only when every row does.
      const others = session.rows.slice(0, -1);
      const leaving = others.find((other) => other.ttlMs !== null) ?? others[0];
      stopClock(leaving);
      session.rows.splice(session.rows.indexOf(leaving), 1);
    }
  }
  row.ttlMs = ttlMs;
  row.remainingMs = ttlMs;
  startClock(sessionId, session, row);
  changed(session);
  showElsewhere(input);
}

/** Take a row away now. */
export function dismissNotice(sessionId: string, key: string): void {
  const session = sessions.get(sessionId);
  const row = session?.rows.find((candidate) => candidate.notice.key === key);
  if (session && row) remove(session, row);
}

/**
 * The rows of a session, oldest first. The list is frozen, and it is the
 * same object until the session's rows change.
 */
export function getNotices(sessionId: string): readonly Notice[] {
  return sessions.get(sessionId)?.list ?? NONE;
}

/** Call `listener` after every change to any session's rows. */
export function subscribeNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Say whether a session's strip is on screen. Clocks stop while it is not,
 * and every row gets its whole time again when the session is back: the user
 * was not there to read it.
 */
export function setNoticesShown(sessionId: string, shown: boolean): void {
  if (shown === onScreen.has(sessionId)) return;
  if (shown) onScreen.add(sessionId);
  else onScreen.delete(sessionId);
  const session = sessions.get(sessionId);
  if (!session) return;
  if (shown) {
    const waiting = [...unseen.values()];
    unseen.clear();
    // Its own are in its strip already.
    for (const notice of waiting) if (notice.sessionId !== sessionId) pushNotice({ ...notice, sessionId });
  }
  for (const row of session.rows) {
    if (shown) {
      startClock(sessionId, session, row);
    } else {
      stopClock(row);
      row.remainingMs = row.ttlMs;
    }
  }
}

/**
 * Keep a row, as the strip does while the pointer is over it and while the
 * keyboard is on its button. The returned function lets it go; once every
 * holder has, the row stays for what was left of its time.
 */
export function holdNotice(sessionId: string, key: string): () => void {
  const session = sessions.get(sessionId);
  const row = session?.rows.find((candidate) => candidate.notice.key === key);
  if (!session || !row) return () => undefined;
  row.holds += 1;
  stopClock(row);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    row.holds -= 1;
    if (session.rows.includes(row)) startClock(sessionId, session, row);
  };
}

/** A row as the strip draws it. */
export interface DrawnNotice {
  notice: Notice;
  /** No longer in the store: drawn only while it fades out. */
  leaving: boolean;
}

/**
 * What the strip draws after the rows changed: `live` is the session's rows
 * now, `previous` is what was drawn before. A row that has gone keeps its
 * place, marked as leaving, so the rows around it do not jump while it fades;
 * the caller drops it when the fade is over.
 */
export function drawnNotices(
  previous: readonly DrawnNotice[],
  live: readonly Notice[],
): DrawnNotice[] {
  const byId = new Map(live.map((notice) => [notice.id, notice]));
  const drawn: DrawnNotice[] = previous.map((row) => {
    const now = byId.get(row.notice.id);
    byId.delete(row.notice.id);
    return now ? { notice: now, leaving: false } : { notice: row.notice, leaving: true };
  });
  for (const notice of byId.values()) drawn.push({ notice, leaving: false });
  return drawn;
}

/** The share of the work that is done, from 0 to 1, for the progress bar. */
export function progressFraction(progress: { done: number; total: number }): number {
  const fraction = progress.done / progress.total;
  if (!Number.isFinite(fraction) || progress.total <= 0) return 0;
  return Math.min(1, Math.max(0, fraction));
}
