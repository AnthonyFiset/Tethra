/**
 * What becomes of the screen of a terminal that has lost its connection, once
 * the pane has its tmux session back.
 *
 * tmux draws the whole screen for the new client, and it draws over the old
 * one: rows that have scrolled away meanwhile would be gone, also from the
 * scrollback. So the two screens are compared first. Where the new one shows
 * the old one moved up, the terminal is scrolled by as many rows and nothing
 * is missing. Where that is not certain, the old screen goes to the scrollback
 * as it is, and one line says that output may be missing there.
 *
 * Pure: it works on rows of text and says what to do. The native engine goes by
 * the same rule, in `crates/terminal-metal/src/resync.rs`: the two have to agree,
 * so what is changed here is changed there as well, with its tests.
 */

/** A screen as text, without the spaces at the end of its rows. */
export interface Screen {
  rows: readonly string[];
  cursor: { row: number; col: number };
}

/** What the pane was doing when its connection was lost, or is doing now. */
export type PaneActivity = "prompt" | "running" | "tui" | "unknown";

export interface ResyncInput {
  before: Screen;
  now: Screen;
  /** What the shell's marks said last. "tui": a full-screen program. */
  was: PaneActivity;
  /** What the host says. */
  is: PaneActivity;
  /** Another shell answers: the session that the pane had is gone. */
  newShell: boolean;
  /** Its host has no tmux. Nobody draws a screen: it writes from the cursor on. */
  undrawn?: boolean;
  /** The terminal has another size than the one that `now` is drawn for. */
  resized: boolean;
  /** The first mark of the shell that came with the new screen. */
  mark: "promptStart" | "commandStart" | "outputStart" | "commandEnd" | null;
}

export interface ResyncPlan {
  /** Rows that leave the top of the screen before the new one is drawn. */
  scroll: number;
  /** The line that stands between the two screens. */
  divider: "missed" | "newShell" | "noTmux" | null;
  /**
   * The row of that line, where the old screen stays in view above it. Without
   * one the line leaves with the old screen, because a whole one is drawn next.
   */
  row?: number;
  /**
   * The old prompt or command is over, and nobody has seen its end. Where the
   * blocks are told: `above` the new screen, on a `row` of it that comes
   * before everything new, or once it is drawn, at the `cursor`.
   */
  end: { at: "above" } | { at: "row"; row: number } | { at: "cursor" } | null;
  /** What came after that, and nobody has seen begin. */
  next: "prompt" | "running" | null;
}

/**
 * A row as it is compared. tmux and the terminal disagree about the width of
 * some signs that are put together from several: where a program prints one,
 * its row gets a space more than where tmux draws the whole row, or the sign
 * loses its last part. Such rows are the same when their text is.
 */
function plain(row: string): string {
  if (!/\p{Extended_Pictographic}/u.test(row)) return row;
  return row.replace(/[ \u200d\ufe0e\ufe0f\u{1f3fb}-\u{1f3ff}]/gu, "");
}

const comparable = (screen: Screen): Screen => ({ ...screen, rows: screen.rows.map(plain) });

const isText = (row: string | undefined): row is string => row !== undefined && row !== "";

/** The rows a screen fills, from the top. */
export function filledRows({ rows, cursor }: Screen): number {
  let end = rows.length;
  while (end > 0 && !isText(rows[end - 1])) end -= 1;
  return Math.max(end, isText(rows[cursor.row]) ? cursor.row + 1 : 0);
}

/** The row with the cursor may be a line that is still being typed or drawn:
 * it is the same one when it goes on from what stood there. */
function goesOn(before: Screen, now: Screen, row: number): boolean {
  const start = (before.rows[before.cursor.row] ?? "").slice(0, before.cursor.col).trimEnd();
  return start !== "" && (now.rows[row] ?? "").startsWith(start);
}

/**
 * How many rows the screen has moved up, when the new one shows the old one
 * and what came after it. null when it does not, and also when that is not
 * certain: the rows above the cursor have to be there one by one, and one of
 * them has to be a row that neither screen shows twice. The same command run
 * over and over looks the same at more than one place.
 */
export function scrolledBy(before: Screen, now: Screen): number | null {
  if (before.rows.length !== now.rows.length) return null;
  const end = before.cursor.row;
  const matches = (by: number): number[] | null => {
    const rows: number[] = [];
    for (let row = by; row < end; row++) {
      if (before.rows[row] !== now.rows[row - by]) return null;
      if (isText(before.rows[row])) rows.push(row);
    }
    return rows;
  };
  const still = matches(0);
  if (still && (still.length > 1 || goesOn(before, now, end))) return 0;

  const times = (rows: readonly string[], text: string): number =>
    rows.reduce((count, row) => count + (row === text ? 1 : 0), 0);
  for (let by = 1; by < end; by++) {
    const rows = matches(by);
    if (!rows || rows.length < 3) continue;
    const proof = rows.some((row) => {
      const text = before.rows[row];
      return times(before.rows, text) === 1 && times(now.rows, text) === 1;
    });
    // It stands at one place of each screen, so no other distance fits.
    if (proof) return by;
  }
  return null;
}

/**
 * Whether the two look the same, cursor and all. A screen of nothing but the
 * same row looks so however much of it a command has printed meanwhile.
 */
function sameScreen(before: Screen, now: Screen, was: PaneActivity): boolean {
  const { rows, cursor } = before;
  if (cursor.row !== now.cursor.row || cursor.col !== now.cursor.col) return false;
  if (rows.length !== now.rows.length || rows.some((row, i) => row !== now.rows[i])) return false;
  return !looksAlike(before, was);
}

/** A command fills the whole screen, and not one row of it stands there only once. */
function looksAlike({ rows, cursor }: Screen, was: PaneActivity): boolean {
  if (was !== "running" || cursor.row < rows.length - 1) return false;
  const text = rows.filter(isText);
  return text.every((row) => text.indexOf(row) !== text.lastIndexOf(row));
}

export function planResync(input: ResyncInput): ResyncPlan {
  const { was, is, newShell, resized, mark } = input;
  const before = comparable(input.before);
  const now = comparable(input.now);
  const divided = (divider: "missed" | "newShell", plan: Partial<ResyncPlan> = {}): ResyncPlan => ({
    scroll: filledRows(before),
    divider,
    end: null,
    next: null,
    ...plan,
  });
  if (newShell && input.undrawn) {
    // What was on the screen can stay there. The line takes the first free row,
    // and the shell needs one below it.
    const filled = filledRows(before);
    const scroll = Math.max(0, filled - (before.rows.length - 2));
    const row = Math.max(0, filled - scroll);
    return { scroll, divider: "noTmux", row, end: { at: "row", row }, next: null };
  }
  if (newShell) return divided("newShell", { end: { at: "above" } });

  if (was === "tui" && is === "tui") {
    // A program redraws its own screen. Whether another one was started in
    // between, with output before it, nobody can tell from here.
    return { scroll: 0, divider: null, end: null, next: null };
  }
  // What the shell says itself goes before what its host says, which was asked
  // later. The end of a prompt is repeated whenever the prompt is drawn.
  const atPrompt = mark === "commandStart" || (mark === null && is === "prompt");
  const runs = mark === null && (is === "running" || is === "tui");
  if (was === "tui" && is === "prompt") {
    // Its picture goes, as it does when it ends before the user's eyes, and
    // the shell's screen comes back. Until that is full nothing has left it.
    const full = now.cursor.row === now.rows.length - 1 || resized;
    const divider = full ? "missed" : null;
    if (!atPrompt) return { scroll: 0, divider, end: null, next: null };
    return { scroll: 0, divider, end: { at: "cursor" }, next: "prompt" };
  }

  const moved = (): number | null => {
    if (resized) return null;
    if (sameScreen(before, now, was)) return 0;
    if (is === "tui") return null;
    const rows = scrolledBy(before, now);
    return rows === 0 && looksAlike(before, was) ? null : rows;
  };
  const by = moved();
  const line = by === null ? null : before.cursor.row - by;
  // The prompt that was there is not the one that is there now.
  const left =
    was === "prompt" &&
    (mark === "commandEnd" ||
      mark === "promptStart" ||
      runs ||
      (mark !== "outputStart" &&
        (line === null ? !goesOn(before, now, now.cursor.row) : now.cursor.row !== line)));
  const ended = was === "running" && atPrompt;
  const next = !left && !ended ? null : atPrompt ? "prompt" : runs ? "running" : null;
  if (by === null || line === null) {
    return divided("missed", { end: left || ended ? { at: "above" } : null, next });
  }
  const row = Math.min(line + 1, now.rows.length - 1);
  const end = left ? ({ at: "row", row } as const) : ended ? ({ at: "cursor" } as const) : null;
  return { scroll: by, divider: null, end, next };
}

/** The one line between the old screen and the new one, for `cols` columns. */
export function dividerText(
  kind: NonNullable<ResyncPlan["divider"]>,
  { cols, at }: { cols: number; at: Date },
): string {
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const lines = {
    missed: [`Reconnected ${time}. Output may be missing here.`, "Output may be missing here."],
    newShell: [
      `Reconnected ${time}. The session was gone from the host. This is a new shell.`,
      "The session was gone. This is a new shell.",
      "This is a new shell.",
    ],
    noTmux: [
      `Reconnected ${time}. This is a new shell: without tmux the host keeps no session.`,
      "This is a new shell: the host has no tmux.",
      "This is a new shell.",
    ],
  }[kind];
  // The last column stays free: a line that fills the row would wrap.
  const text = lines.find((line) => line.length < cols) ?? lines[lines.length - 1];
  return text.slice(0, Math.max(0, cols - 1));
}

/** The last place above `until` where `part` stands in `lines`, row by row. */
function lastPlaceOf(part: readonly string[], lines: readonly string[], until: number): number | null {
  if (part.filter(isText).length < 2) return null;
  for (let at = until - part.length; at >= 0; at--) {
    if (part.every((row, index) => lines[at + index] === row)) return at;
  }
  return null;
}

/**
 * The output between two screens, out of what the host has kept (`kept`, its
 * newest lines, down to the bottom of the screen it shows now). `whole` is
 * false where the older screen is not among them: what is returned may start
 * after the gap did, or before it.
 */
export function missedLines(
  kept: readonly string[],
  before: Screen,
  now: Screen,
): { lines: string[]; whole: boolean } {
  const head = (screen: Screen): readonly string[] => {
    const rows = screen.rows.slice(0, screen.cursor.row);
    while (rows.length > 0 && !isText(rows[rows.length - 1])) rows.pop();
    return rows;
  };
  let filled = kept.length;
  while (filled > 0 && !isText(kept[filled - 1])) filled -= 1;
  const rows = kept.map(plain);
  const end = lastPlaceOf(head(comparable(now)), rows, filled) ?? filled;
  const old = head(comparable(before));
  const start = lastPlaceOf(old, rows, end);
  if (start === null) return { lines: kept.slice(0, end), whole: false };
  let from = start + old.length;
  // The line that the cursor was in stands in the old screen already.
  if (kept[from] === before.rows[before.cursor.row]) from += 1;
  return { lines: kept.slice(Math.min(from, end), end), whole: true };
}
