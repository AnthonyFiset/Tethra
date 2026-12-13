/**
 * Where rows are missing in a terminal, and which: worked out from the rows it
 * has, the places where tmux passed some over, and the rows that tmux has kept.
 *
 * The rows between two such places are in what tmux has kept, one directly
 * after the other. So every such piece is looked for there, and what stands
 * between two of them is what is missing between them. A piece that is not
 * there, or that could be at more than one place, says nothing: the rows around
 * it are left as they are.
 *
 * Pure: rows of text in, rows to copy out.
 */

/** A place where rows can be missing, as rows of the terminal. The rows from
 * `from` up to `to` are there but were not drawn to their end, or not at all.
 * The missing ones are below them, in front of row `to`. */
export interface Gap {
  from: number;
  to: number;
  /** The rows on its two sides never stood one above the other in tmux: a line
   * of the app's own is there, for instance. Nothing is put in. */
  cut?: boolean;
}

export interface Shown {
  /** The text of the rows, down to the bottom of the screen. */
  rows: readonly string[];
  /** From the top, none inside another. */
  gaps: readonly Gap[];
  /** How many rows the screen has. */
  screen: number;
  /** The most rows the terminal holds. What is above them is dropped. */
  most: number;
  /** Rows that something other than their text is tied to, such as the start
   * of a command. */
  tied?: ReadonlySet<number>;
  /** Row `row` of the terminal came no earlier than row `place` of what was
   * kept: what is further up there is none of the rows from it on. */
  since?: { row: number; place: number };
  /** The rows above `row` were there before the output began that gap `gap`
   * and those below it are in. */
  before?: { row: number; gap: number };
  /** The rows at which commands begin, with their prompts. */
  begins?: ReadonlySet<number>;
  /** The history was emptied, here and at tmux. What came in the moment between
   * the two is at the top here, and tmux has none of it. */
  wiped?: boolean;
}

export interface Kept {
  rows: readonly string[];
  /** There was nothing above the first one. */
  whole: boolean;
  /** The terminal has no room for what is above the first one. */
  enough?: boolean;
  /** tmux has dropped what was above the first one. */
  dropped?: boolean;
}

/** Rows of what was kept that belong into a gap: they take the place of those
 * that are in it, and the rest goes below them. */
export interface Fill {
  gap: number;
  from: number;
  to: number;
  /** All of it goes in front of the row below the gap, and the terminal is full
   * then: everything above leaves at the top. */
  over?: boolean;
}

export interface Plan {
  /** The two do not show the same screen: one of them is ahead. */
  moved: boolean;
  fills: Fill[];
  /** The gaps that nothing is missing in, or that are filled now. */
  closed: number[];
  /** More rows from further up could tell about the first gap that is no cut. */
  more: boolean;
}

/** So many different texts have to agree, where the same rows could stand
 * further up than what was kept goes, or where the two differ further up. That
 * is enough only of rows that the output has not printed itself: a program that
 * prints the same 1,000 rows six times has all of them at six places. */
const PROOF = 4;

/** The line of a command is within so many rows of where its prompt begins. */
const PROMPT_ROWS = 8;

/** Whether there are enough of them in `rows`. */
function proves(rows: Int32Array): boolean {
  const texts = new Set<number>();
  for (let i = 0; i < rows.length && texts.size < PROOF; i++) if (rows[i] !== 0) texts.add(rows[i]);
  return texts.size >= PROOF;
}

/**
 * A row as it is compared. tmux and the terminal disagree about the width of
 * some signs that are put together from several: where a program prints one,
 * its row gets a space more than where tmux draws the whole row, or the sign
 * loses its last part. Such rows are the same when their text is.
 */
export function plainRow(row: string): string {
  const text = row.trimEnd();
  if (!/\p{Extended_Pictographic}/u.test(text)) return text;
  return text.replace(/[ ‍︎️\u{1f3fb}-\u{1f3ff}]/gu, "");
}

/** The number of each text: rows are the same when theirs are. 0: empty. */
function numbers(): (rows: readonly string[]) => Int32Array {
  const known = new Map<string, number>([["", 0]]);
  return (rows) =>
    Int32Array.from(rows, (row) => {
      const text = plainRow(row);
      let number = known.get(text);
      if (number === undefined) known.set(text, (number = known.size));
      return number;
    });
}

/** For every place in `all`, how many of the rows above it are the last rows
 * of `part`, one by one. (The Z function, on both from their ends.) */
function agreeAbove(part: Int32Array, all: Int32Array): Int32Array {
  const n = part.length;
  const size = n + 1 + all.length;
  const at = (i: number): number => (i < n ? part[n - 1 - i] : i === n ? -1 : all[all.length - (i - n)]);
  const z = new Int32Array(size);
  for (let i = 1, left = 0, right = 0; i < size; i++) {
    if (i < right) z[i] = Math.min(right - i, z[i - left]);
    while (i + z[i] < size && at(z[i]) === at(i + z[i])) z[i] += 1;
    if (i + z[i] > right) [left, right] = [i, i + z[i]];
  }
  const agree = new Int32Array(all.length + 1);
  for (let place = 1; place <= all.length; place++) agree[place] = z[n + 1 + all.length - place];
  return agree;
}

/**
 * Where the rows above the first gap end in what was kept. They go up to the
 * top of the terminal, and it can be that the two have nothing in common from
 * some row on: the terminal was cleared, or tmux was, or a program has drawn
 * there. `seen`: there are such rows, but not at one place only. `starts`: what
 * was kept has to begin within them. `old`: so many of the rows were there
 * before the output that the gap is in. `wiped`: some can be from before what
 * was kept, and then it takes more than one to know the others by.
 */
function placeOfFirst(
  part: Int32Array,
  kept: Int32Array,
  whole: boolean,
  fills: boolean,
  fits: (place: number) => boolean,
  starts: boolean,
  old: number,
  wiped: boolean,
): { top: number | null; seen: boolean } {
  const { length } = part;
  if (length === 0) return { top: null, seen: false };
  /** How many of the last rows have text in them. */
  const texts = new Int32Array(length + 1);
  for (let up = 1; up <= length; up++) texts[up] = texts[up - 1] + (part[length - up] === 0 ? 0 : 1);
  const agree = agreeAbove(part, kept);
  let best = 0;
  let top: number | null = null;
  let places = 0;
  /** The places where what was kept begins before the two differ. */
  let cutOff = 0;
  for (let place = kept.length; place > 0; place--) {
    if (texts[agree[place]] === 0 || !fits(place)) continue;
    if (starts && agree[place] !== place) continue;
    if (agree[place] === place && place < length) cutOff += 1;
    if (agree[place] < best) continue;
    places = agree[place] === best ? places + 1 : 1;
    [best, top] = [agree[place], place];
  }
  const seen = proves(part.subarray(length - best));
  const agreed = length - best;
  // What ends where the kept rows begin fills the terminal with them.
  const fillsIt = fills && (best === top || (best === length && seen && old > 0));
  const certain = (whole && (seen || !wiped)) || fillsIt || proves(part.subarray(agreed, Math.max(agreed, old)));
  if (top === null || places > 1 || !certain) return { top: null, seen };
  if (best === length) return { top, seen };
  // It ends there for no other reason only where nothing was left out.
  if (best === top) return { top: cutOff === 1 ? top : null, seen };
  return { top: seen && cutOff === 0 ? top : null, seen };
}

/** Whether the last row with text of `part` is anywhere in `all`. */
function agreesAnywhere(part: Int32Array, all: Int32Array): boolean {
  let last = part.length - 1;
  while (last >= 0 && part[last] === 0) last -= 1;
  return last >= 0 && all.includes(part[last]);
}

export function planFill(shown: Shown, kept: Kept): Plan {
  const plan = planAll(shown, kept);
  const { rows, gaps, since, before } = shown;
  const next = since && !plan.moved ? gaps.findIndex(({ from }) => from > since.row) : -1;
  if (!since || next < 0) return plan;
  // What came since the host was asked last can be as it is there, and something
  // further up not: a prompt that was cleared here, and that tmux has kept. So
  // the rows since then are looked for by themselves. What that says of the
  // places above them is left out: the rows there are fewer now to know them by.
  const { row } = since;
  if (row <= (gaps[next - 1]?.to ?? 0)) return plan;
  // In a terminal that is full everything above such a place leaves, and what is
  // tied to those rows with it. Not where that place can be filled alone.
  const full = plan.fills.find(({ over }) => over);
  if (full ? full.gap < next || gaps.slice(0, next).some(({ cut }) => !cut) : plan.closed.includes(next)) return plan;
  if (!proves(numbers()(rows.slice(row, gaps[next].from)))) return plan;
  const apart = planAll(
    {
      ...shown,
      gaps: [...gaps.slice(0, next), { from: row, to: row, cut: true }, ...gaps.slice(next)],
      before: before && before.gap >= next ? { ...before, gap: before.gap + 1 } : before,
    },
    kept,
  );
  const closed = apart.closed.filter((gap) => gap > next).map((gap) => gap - 1);
  const most = full ? gaps.length - next - 1 : plan.closed.filter((gap) => gap > next).length;
  if (closed.length <= most || apart.fills.some(({ over }) => over)) return plan;
  const fills = apart.fills.filter(({ gap }) => gap > next).map((fill) => ({ ...fill, gap: fill.gap - 1 }));
  const isAbove = (gap: number): boolean => !full && gap < next;
  return {
    moved: false,
    fills: [...plan.fills.filter(({ gap }) => isAbove(gap)), ...fills],
    closed: [...plan.closed.filter(isAbove), ...closed],
    more: plan.more && !closed.includes(gaps.findIndex(({ cut }) => !cut)),
  };
}

function planAll(shown: Shown, kept: Kept): Plan {
  const plan = planWith(shown, kept, kept.enough === true);
  // With every gap closed, the terminal is full with what was kept, and it does
  // not matter what stood further up. With one left open the rows above it stay.
  if (!kept.enough || plan.moved || plan.closed.length === shown.gaps.length) return plan;
  return planWith(shown, kept, false);
}

/** `fills`: what was kept fills the terminal, and the rows above it leave. */
function planWith(shown: Shown, kept: Kept, fills: boolean): Plan {
  const { rows, gaps, screen } = shown;
  const nothing: Plan = { moved: true, fills: [], closed: [], more: false };
  if (kept.rows.length < screen || rows.length < screen) return nothing;
  const number = numbers();
  const x = number(rows);
  const h = number(kept.rows);
  for (let up = 1; up <= screen; up++) {
    if (x[x.length - up] !== h[h.length - up]) return nothing;
  }
  const plan: Plan = { moved: false, fills: [], closed: [], more: false };
  const count = gaps.length;
  if (count === 0) return plan;

  /** The rows between the gaps: piece `i` is above gap `i`. */
  const pieces = Array.from({ length: count + 1 }, (_, i) => ({
    from: i === 0 ? 0 : gaps[i - 1].to,
    to: i === count ? rows.length : gaps[i].from,
  }));
  const length = (i: number): number => pieces[i].to - pieces[i].from;
  const needed = (gap: number): number => gaps[gap].to - gaps[gap].from;

  /** Whether the rows in a gap can be the beginnings of those from `at` on. */
  const begins = (gap: number, at: number): boolean => {
    const { from, to } = gaps[gap];
    if (gaps[gap].cut) return true;
    for (let row = from; row < to; row++) {
      const other = h[at + row - from];
      if (other === undefined) return false;
      if (x[row] === 0 || x[row] === other) continue;
      if (!plainRow(kept.rows[at + row - from]).startsWith(plainRow(rows[row]))) return false;
    }
    return true;
  };
  const stands = (i: number, at: number): boolean => {
    const { from } = pieces[i];
    for (let row = length(i) - 1; row >= 0; row--) if (x[from + row] !== h[at + row]) return false;
    return i === count || begins(i, at + length(i));
  };
  const room = (gap: number): number => (gaps[gap].cut ? 0 : needed(gap));

  /** Output that repeats itself has the same rows at several places. */
  const isOnce = (i: number): boolean => {
    let places = 0;
    for (let at = h.length - length(i); at >= 0 && places < 2; at--) if (stands(i, at)) places += 1;
    return places === 1;
  };

  /** No row of the terminal can stand further up than this. */
  const earliest = (row: number): number => {
    const { since } = shown;
    return since && row >= since.row ? since.place + row - since.row : -1;
  };

  /** Whether what was kept goes as far up as this row. */
  const isBelow = (row: number): boolean => shown.since !== undefined && row >= shown.since.row;
  /** How many of the first rows of piece `i` are older than the output. */
  const older = (i: number): number => {
    const { before } = shown;
    return before && i >= before.gap ? Math.min(before.row, pieces[i].to) - pieces[i].from : 0;
  };

  // The lowest place of every piece, from the last one up. That one ends where
  // what is kept ends.
  const low = new Array<number | null>(count + 1).fill(null);
  let below = h.length - length(count);
  if (below >= 0 && stands(count, below)) low[count] = below;
  else below = h.length - screen;
  for (let i = count - 1; i > 0; i--) {
    for (let at = below - room(i) - length(i); at >= Math.max(0, earliest(pieces[i].from)); at--) {
      if (!stands(i, at)) continue;
      low[i] = below = at;
      break;
    }
  }

  const placeAbove = (i: number, starts: boolean): ReturnType<typeof placeOfFirst> => {
    const { from, to } = pieces[i];
    const fits = (place: number): boolean => {
      if (i > 0 && place >= to - from) return false;
      if (place <= earliest(to - 1)) return false;
      return place <= below - room(i) && begins(i, place);
    };
    // As below: what is above piece 0 stays open in any case.
    const old = i > 0 && kept.dropped ? to - from : older(i);
    const whole = kept.whole || isBelow(from);
    return placeOfFirst(x.subarray(from, to), h, whole, fills, fits, starts, old, shown.wiped === true);
  };
  /** The piece at the top, or the one that what was kept begins in. */
  let first = low.findIndex((at) => at !== null) - 1;
  let { top, seen } = first > 0 ? placeAbove(first, true) : { top: null, seen: false };
  if (top === null) {
    first = 0;
    ({ top, seen } = placeAbove(0, false));
  }
  // tmux has fewer rows than the terminal, and none of those up there: they
  // were cleared from its history. All it has came after them.
  const wiped = kept.whole && h.length < length(0) && !seen && top === null;
  if (wiped && !agreesAnywhere(x.subarray(pieces[0].from, pieces[0].to), h) && begins(0, 0)) top = 0;
  if (shown.wiped && kept.whole) {
    const has = new Set(h);
    const texts = (i: number): number[] => [...x.subarray(pieces[i].from, pieces[i].to)].filter((text) => text !== 0);
    let last = -1;
    for (let i = 0; i < count && !texts(i).some((text) => has.has(text)); i++) if (texts(i).length > 0) last = i;
    if (last >= 0) {
      [first, top] = [last, 0];
      for (let gap = 0; gap < last; gap++) plan.closed.push(gap);
    }
  }

  // The highest place of every piece, from the first one down. Where it is the
  // lowest, too, the piece can be nowhere else.
  const high = new Array<number | null>(count + 1).fill(null);
  let above = top ?? 0;
  let free = top === null ? 0 : room(first);
  let anchored = top !== null;
  for (let i = first + 1; i <= count; i++) {
    const last = low[i];
    if (last === null) continue;
    // It could be further up than what was kept goes.
    if (!anchored && !isBelow(pieces[i].from)) {
      // More of it is asked for first. Where tmux has no more, there is nothing
      // else to go by: the places above it stay open, and say so.
      if (!kept.whole && !kept.dropped && !kept.enough) continue;
      if (!proves(x.subarray(pieces[i].from, pieces[i].to)) || !isOnce(i)) continue;
    }
    anchored = true;
    for (let at = Math.max(above + free, earliest(pieces[i].from)); at <= last; at++) {
      if (!stands(i, at)) continue;
      high[i] = at;
      above = at + length(i);
      free = i < count ? room(i) : 0;
      break;
    }
  }
  if (low[count] !== null) high[count] = low[count];
  // What is on the screen is where it is there.
  const onScreen = (row: number): boolean => row > rows.length - screen;
  for (let i = 1; i < count; i++) {
    const at = low[i];
    if (at !== null && onScreen(pieces[i].to) && rows.length - pieces[i].to === h.length - at - length(i)) {
      high[i] = at;
    }
  }

  const start = (i: number): number | null => low[i];
  const end = (i: number): number | null => {
    if (i === first) return top;
    const at = low[i];
    return at === null ? null : at + length(i);
  };
  const sure = (i: number): boolean => (i === first ? top !== null : low[i] !== null && low[i] === high[i]);
  const fill = (gap: number): void => {
    const from = end(gap);
    const to = start(gap + 1);
    if (gaps[gap].cut || from === null || to === null || to - from < needed(gap)) return;
    // Both show the same screen: nothing can be missing in it.
    if (onScreen(gaps[gap].to) && to - from !== needed(gap)) return;
    if (to > from) plan.fills.push({ gap, from, to });
    plan.closed.push(gap);
  };
  // From one piece that is certain down to the next one. Between them the text
  // is what was kept between them, wherever a piece of it stands. Only what is
  // tied to a row of such a piece would be at a wrong one of two equal places.
  for (let i = first; i < count; ) {
    let next = i + 1;
    while (next <= count && !sure(next)) next += 1;
    const isOpen = (j: number): boolean => {
      if (low[j] === null || gaps[j - 1].cut || gaps[j]?.cut) return true;
      for (let row = pieces[j].from; row < pieces[j].to; row++) if (shown.tied?.has(row)) return true;
      return false;
    };
    let clear = sure(i) && next <= count;
    for (let j = i + 1; clear && j < next; j++) if (isOpen(j)) clear = false;
    if (clear) for (let gap = i; gap < next; gap++) fill(gap);
    i = next;
  }

  // What is above the highest piece that was found is further up than what was
  // kept goes. Where the terminal is full with the rows that are certain, what
  // stood directly above that piece takes all the room there is.
  const added = plan.fills.reduce((all, { gap, from, to }) => all + to - from - needed(gap), 0);
  let highest = first + 1;
  while (highest <= count && !sure(highest)) highest += 1;
  const at = low[highest] ?? null;
  const gap = highest - 1;
  const foundAbove = gap === first ? seen : low[gap] !== null;
  const isFull = rows.length + added >= shown.most;

  /** The output is longer than what was kept, and that fills the terminal. Then
   * it does not matter where in it the pieces above that place were. */
  const isLonger = (place: number): boolean => {
    if (!kept.enough) return false;
    let begin = gaps[gap].to - 1;
    while (begin >= 0 && !shown.begins?.has(begin)) begin -= 1;
    if (gaps.some(({ cut, to }, i) => cut && i < gap && to > begin)) return false;
    // All of the terminal is this output.
    if (begin < 0 && isFull) return true;
    const texts = kept.rows.slice(0, place).map(plainRow);
    // tmux dropped the row, so what it has came after it. A shell can have
    // written to the row or taken something away, and tmux not have told.
    const isGone = (row: number): boolean => {
      const old = plainRow(rows[row]);
      return old !== "" && !texts.some((text) => text !== "" && (text.startsWith(old) || old.startsWith(text)));
    };
    const until = Math.min(begin + PROMPT_ROWS, gaps.find(({ from }) => from > begin)?.from ?? 0);
    for (let row = begin; row >= 0 && row < until; row++) if (isGone(row)) return true;
    let last = (shown.before?.row ?? 0) - 1;
    while (last > begin && x[last] === 0) last -= 1;
    return last > begin && isGone(last);
  };
  if (at !== null && !gaps[gap].cut && !plan.closed.includes(gap)) {
    const fillsAll = isLonger(at);
    const free = shown.most - (rows.length - gaps[gap].to) - added;
    if ((isFull && free <= 0) || ((fillsAll || (isFull && !foundAbove)) && free <= at)) {
      if (free > 0) plan.fills.unshift({ gap, from: at - free, to: at, over: true });
      for (let i = gap; i >= 0; i--) plan.closed.unshift(i);
    }
  }
  // With that one found, the place of what is below it is known as well.
  const uncut = gaps.findIndex(({ cut }) => !cut);
  plan.more = !kept.whole && uncut >= 0 && !plan.closed.includes(uncut);
  return plan;
}
