/**
 * What a full-screen program leaves behind in a terminal that shows what tmux
 * draws.
 *
 * tmux keeps the other screen of a pager or an editor to itself, and the
 * terminal hears nothing of it: the program draws over the rows that are there,
 * and the pages it goes through leave the screen upwards like output. When it
 * ends tmux draws the screen of before again. Those pages stay above it, in the
 * place of the rows that were on the screen when the program came.
 *
 * tmux has none of them among its rows. Once it is known where the first row of
 * that screen is there, all that went up since can be changed for what it has.
 *
 * Pure: rows of text in, a change out.
 */

import { plainRow } from "./missingRows";

/** So many rows above that screen are looked at to find it again. */
export const LOOKS_AT = 40;
/** With so many texts among them: empty rows are everywhere. */
const PROOF = 4;

/** Rows of text, such as an array of them. */
export interface Rows {
  readonly length: number;
  at(row: number): string | undefined;
}

export interface Drawn {
  /** Every row of the terminal, down to the last one of the screen. */
  rows: Rows;
  /** The first one that the program may have drawn on. */
  first: number;
  /** From this one on they are those of tmux. Above it is a line of the app's
   * own, where the connection was lost. */
  since: number;
  /** There were some above it, and they have all left the scrollback since. */
  lost: boolean;
  /** How many rows the screen has. */
  screen: number;
  /** How many of the rows of tmux were above that first one. null: it was not
   * asked in time. */
  place: number | null;
  /** That was counted for this very program. */
  exact: boolean;
  /** What was cleared from the screen here, from the top. tmux has kept it. */
  cleared?: readonly Cleared[];
}

/** Rows that stood in front of row `above` of the terminal. */
export interface Cleared {
  above: number;
  rows: readonly string[];
}

export interface KeptRows {
  /** The newest ones, the screen at the end. */
  rows: Rows;
  /** tmux has so many more above them. */
  more: number;
  /** Nothing is above those that it has told, not even something it dropped. */
  whole: boolean;
}

/** Rows `from` up to `to` of the terminal go, and the rows of tmux from
 * `put.from` up to `put.to` come in their place. */
export interface Change {
  from: number;
  to: number;
  put: { from: number; to: number };
  /** What was the first row that the program may have drawn on is so many rows
   * above the screen then; below zero: it is on the screen. null: what comes is
   * right, and that row can be another. */
  above: number | null;
  /** So many of the pieces that were cleared are still away then, from the top. */
  away: number;
}

/** "moved": the two do not show the same screen. "more": rows from further up
 * could tell the place. "unsure": nothing can. */
type Untold = "moved" | "more" | "unsure";

/** `counted`: tmux itself has said how many rows were above. "none": no place
 * has the rows of the terminal above it. */
type Found<T> = (T & { counted: boolean }) | Untold | "none";

export function planGivenBack(drawn: Drawn, kept: KeptRows): Change | Untold {
  const { rows, first, since, cleared = [] } = drawn;
  const told = (plan: ReturnType<typeof planAs>): Change | Untold => {
    if (plan === "none") return "unsure";
    if (typeof plan === "string") return plan;
    const { change, counted } = plan;
    const right = Math.min(first, change.from);
    // Counted, what comes begins with the first row of the program. Else it can
    // begin with what was cleared directly above that one.
    const isBehind = counted && change.above !== null && change.above >= 0;
    const isNext = cleared.some(({ above }) => above === first);
    const isAway = (above: number): boolean => above < right || (isBehind && above === first);
    return {
      ...change,
      above: isNext && !counted ? null : change.above,
      away: cleared.filter(({ above }) => isAway(above)).length,
    };
  };
  const plain = planAs(drawn, kept);
  const pieces = cleared.filter(({ above }) => above >= since && above <= first);
  if (pieces.length === 0) return told(plain);

  // The rows above the first one are those that tmux has only together with what
  // was cleared here. Without that another place can read the same.
  const find = (row: number): { own: number; text: string | undefined } => {
    let own = row;
    for (const { above, rows: gone } of pieces) {
      if (own < above) break;
      if (own < above + gone.length) return { own: above, text: gone[own - above] };
      own -= gone.length;
    }
    return { own, text: rows.at(own) };
  };
  const count = pieces.reduce((sum, { rows: gone }) => sum + gone.length, 0);
  const all: Rows = { length: rows.length + count, at: (row) => find(row).text };
  const plan = planAs({ ...drawn, rows: all, first: first + count }, kept);
  const isPlain = typeof plain !== "string" && plain.counted;
  if (typeof plan !== "string" && (plan.counted || !isPlain)) {
    const { from, to } = plan.change;
    let away = cleared.findIndex((piece) => piece === pieces[0]);
    let end = 0;
    for (const { above, rows: gone } of pieces) if (above + (end += gone.length) <= from) away += 1;
    return { ...plan.change, from: find(from).own, to: find(to).own, away };
  }
  // tmux has not kept it, or the rows up to it tell the place by themselves.
  if (isPlain || plan === "none" || pieces.every(({ above }) => above === first)) return told(plain);
  return plain === "more" ? plain : told(plan);
}

function planAs(drawn: Drawn, kept: KeptRows): Found<{ change: Omit<Change, "away"> }> {
  const { rows, first, since, screen } = drawn;
  const here = (row: number): string => plainRow(rows.at(row) ?? "");
  const there = (row: number): string => plainRow(kept.rows.at(row) ?? "");
  const last = rows.length - screen;
  const end = kept.rows.length - screen;
  if (last < first || end < 0) return "moved";
  for (let row = 0; row < screen; row++) if (here(last + row) !== there(end + row)) return "moved";
  const found = placeOf(drawn, kept, here, there);
  if (typeof found === "string") return found;
  const { place, counted } = found;
  // A taller screen can show rows again that were above it. They are not to be
  // there twice.
  const up = Math.min(first - since, Math.max(0, place - end));
  const change = {
    from: first - up,
    to: last,
    put: { from: Math.min(place - up, end), to: end },
    above: found.sure ? end - place : null,
  };
  const { put } = change;
  // What is the same stays, with all that stands on it.
  while (change.from < change.to && put.from < put.to && here(change.from) === there(put.from)) {
    change.from += 1;
    put.from += 1;
  }
  while (change.to > change.from && put.to > put.from && here(change.to - 1) === there(put.to - 1)) {
    change.to -= 1;
    put.to -= 1;
  }
  return { change, counted };
}

/** Where the first row that the program may have drawn on is in what tmux has
 * told. Not `sure`: what is above it reads the same, and that can be so in more
 * than one place. */
function placeOf(
  { first, since, lost, screen, place: counted, exact }: Drawn,
  { rows, more, whole }: KeptRows,
  here: (row: number) => string,
  there: (row: number) => string,
): Found<{ place: number; sure: boolean }> {
  // Nothing is left of what was before, and all of it comes from tmux.
  if (lost) return { place: 0, sure: false, counted: false };
  const place = counted === null ? null : counted - more;
  const count = Math.min(first - since, LOOKS_AT);
  const above = Array.from({ length: count }, (_, row) => here(first - count + row));
  const fits = (at: number): boolean =>
    at >= count && at <= rows.length && above.every((text, row) => there(at - count + row) === text);
  if (exact && place !== null && fits(place)) return { place, sure: true, counted: true };
  // Further away than a screen, what reads the same is something else.
  const lowest = place === null ? 0 : place - screen;
  const highest = place === null ? rows.length : Math.min(rows.length, place + screen);
  // Those are all that the terminal has there, and both begin with them.
  if (whole && count === first && count >= lowest && count <= highest && fits(count)) {
    return { place: count, sure: false, counted: false };
  }
  // With all the rows told above each place that it can be, and not before,
  // the only one that fits is the one.
  if (!whole && lowest < count) return more > 0 ? "more" : "unsure";
  if (new Set(above).size < PROOF) return "unsure";
  let found: number | null = null;
  for (let at = Math.max(count, lowest); at <= highest; at++) {
    if (!fits(at)) continue;
    if (found !== null) return "unsure";
    found = at;
  }
  return found === null ? "none" : { place: found, sure: true, counted: false };
}
