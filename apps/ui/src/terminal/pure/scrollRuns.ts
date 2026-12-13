/**
 * Where tmux may have passed over rows in what it sends.
 *
 * tmux draws once for all that it has read from a pane, and scrolls its client
 * before that by as many line feeds as rows left its screen. What came and left
 * within that one read is never drawn. So rows can be missing only where the
 * terminal is scrolled by more than one line at a time. This finds those places
 * in the bytes; what stood on the screen says whether a row was lost there
 * (`rowsPassedOver`).
 *
 * The other such place is where tmux draws the whole screen again. It does that
 * after it has thrown output away because its client was too slow to take it.
 */

/** Something to look at once the terminal has parsed the bytes before `at`. */
export type Stop =
  /** The cursor is where tmux left it after the drawing before. */
  | { kind: "rest"; at: number }
  /** The terminal got `lines` line feeds in a row. `from` is the row of the
   * screen where the first one found the cursor; null: where `rest` was. */
  | { kind: "scrolled"; at: number; lines: number; from: number | null }
  /** The whole screen is about to be drawn. */
  | { kind: "redraw"; at: number };

export interface ScrollRuns {
  /** The stops in `bytes`, in their order. `redraws`: those are asked for, too. */
  read(bytes: Uint8Array, redraws: boolean): Stop[];
}

const LF = 0x0a;
const CR = 0x0d;
const ESC = 0x1b;
const NOTHING = new Uint8Array(0);
/** `CSI ? 25 l` and `CSI H`, which a drawing of the whole screen begins with.
 * Between the two is the look of its first character, if it has one. */
const HIDE = [ESC, 0x5b, 0x3f, 0x32, 0x35, 0x6c];
const HOME = [ESC, 0x5b, 0x48];
/** The finals of what tmux sends between the end of a drawing and a scroll:
 * cursor to a row or a place, margins, modes, colours, the rest of a line. */
const BEFORE = new Set([..."dHrhlmK"].map((char) => char.charCodeAt(0)));
/** Looked through for it, at the most. */
const BEFORE_MAX = 128;

/** What stands directly before `end` and draws nothing: where it starts, and
 * the row that the last of it sends the cursor to. */
function lead(bytes: Uint8Array, end: number): { start: number; row: number | null } {
  let start = end;
  let row: number | null = null;
  while (start > 0 && end - start < BEFORE_MAX) {
    const last = bytes[start - 1];
    if (last === CR) {
      start -= 1;
      continue;
    }
    if (!BEFORE.has(last)) break;
    let at = start - 2;
    while (at > 1 && bytes[at] >= 0x30 && bytes[at] <= 0x3f) at -= 1;
    if (at < 1 || bytes[at] !== 0x5b || bytes[at - 1] !== ESC) break;
    const final = String.fromCharCode(last);
    if (row === null && (final === "d" || final === "H" || final === "r")) {
      const first = final === "r" ? 1 : Number.parseInt(String.fromCharCode(...bytes.subarray(at + 1, start - 1)), 10);
      row = Math.max(1, first || 1) - 1;
    }
    start = at - 1;
  }
  return { start, row };
}

/** Where a sequence starts that the end of `bytes` cuts in two. */
function cutSequence(bytes: Uint8Array): number {
  const { length } = bytes;
  for (let at = length - 1; at >= 0 && length - at <= 16; at--) {
    if (bytes[at] === ESC) return at + 1 === length || bytes[at + 1] === 0x5b ? at : length;
    const within = (bytes[at] >= 0x30 && bytes[at] <= 0x3f) || bytes[at] === 0x5b;
    if (!within) break;
  }
  return length;
}

export function createScrollRuns(): ScrollRuns {
  /** The end of what came before, as far as a scroll can begin in it. There
   * was a stop of the kind "rest" where it starts. */
  let tail: Uint8Array = NOTHING;

  return {
    read(arrived, redraws) {
      const known = tail.length;
      let bytes = arrived;
      if (known > 0) {
        bytes = new Uint8Array(known + arrived.length);
        bytes.set(tail);
        bytes.set(arrived, known);
      }
      const { length } = bytes;
      const stops: Stop[] = [];
      const stop = (found: Stop): void => {
        stops.push({ ...found, at: Math.max(0, found.at - known) });
      };
      const rest = (at: number): void => {
        if (known === 0 || at > 0) stop({ kind: "rest", at });
      };

      // From here on it may go on in what comes next.
      let end = cutSequence(bytes);
      while (end > 0 && bytes[end - 1] === LF) end -= 1;
      const open = lead(bytes, end).start;

      let redraw = redraws ? redrawIn(bytes, 0) : null;
      const redrawsBefore = (at: number): void => {
        while (redraw && redraw.at < at) {
          // Or it was found when the end of it came.
          if (redraw.end > known) stop({ kind: "redraw", at: redraw.at });
          redraw = redrawIn(bytes, redraw.end);
        }
      };

      for (let from = bytes.indexOf(LF); from >= 0 && from < length; ) {
        let to = from + 1;
        while (to < length && bytes[to] === LF) to += 1;
        if (to === length) break;
        if (to - from > 1) {
          const { start, row } = lead(bytes, from);
          redrawsBefore(start);
          rest(start);
          stop({ kind: "scrolled", at: to, lines: to - from, from: row });
        }
        from = bytes.indexOf(LF, to);
      }
      redrawsBefore(length);
      if (open < length) rest(open);
      tail = open < length ? bytes.slice(open) : NOTHING;
      return stops;
    },
  };
}

const isAt = (bytes: Uint8Array, part: readonly number[], at: number): boolean =>
  part.every((byte, index) => bytes[at + index] === byte);

/** The next beginning of a whole screen from `from` on. */
function redrawIn(bytes: Uint8Array, from: number): { at: number; end: number } | null {
  for (let at = bytes.indexOf(ESC, from); at >= 0; at = bytes.indexOf(ESC, at + 1)) {
    if (!isAt(bytes, HIDE, at)) continue;
    const look = endOfLook(bytes, at + HIDE.length);
    if (isAt(bytes, HOME, look)) return { at, end: look + HOME.length };
  }
  return null;
}

/** Where the colours, the character set and the link end that are set at `at`. */
function endOfLook(bytes: Uint8Array, at: number): number {
  for (;;) {
    let end = at;
    if (bytes[at] === 0x0e || bytes[at] === 0x0f) end = at + 1;
    else if (bytes[at] === ESC && bytes[at + 1] === 0x28) end = at + 3;
    else if (bytes[at] === ESC && bytes[at + 1] === 0x5b) {
      end = at + 2;
      while (bytes[end] >= 0x30 && bytes[end] <= 0x3b) end += 1;
      end = bytes[end] === 0x6d ? end + 1 : at;
    } else if (isAt(bytes, [ESC, 0x5d, 0x38, 0x3b], at)) {
      const last = bytes.indexOf(ESC, at + 1);
      end = last > 0 && bytes[last + 1] === 0x5c ? last + 2 : at;
    }
    if (end === at || end > bytes.length) return at;
    at = end;
  }
}

/** The screen when tmux scrolled it. Rows are counted from its top. */
export interface Scrolled {
  /** The row the cursor was on, when tmux had drawn what came before. */
  rest: number;
  /** The row the first line feed found it on. */
  from: number;
  lines: number;
  /** The margins. */
  top: number;
  bottom: number;
}

/**
 * How many of the rows that went up with this scroll were never drawn, or not
 * to their end: they are the last ones above the screen now. 0: every row that
 * went up was seen.
 *
 * What is above the cursor is complete. The row it was on may have got more
 * text before it went, and what was below it has got all of its text in the
 * read that tmux scrolled for.
 */
export function rowsPassedOver({ rest, from, lines, top, bottom }: Scrolled): number {
  // Between other margins nothing goes to the scrollback.
  if (top !== 0 || from > bottom || rest > bottom) return 0;
  const scrolled = lines - (bottom - from);
  return Math.max(0, scrolled - rest);
}
