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
}

/** "moved": the two do not show the same screen. "more": rows from further up
 * could tell the place. "unsure": nothing can. */
export function planGivenBack(drawn: Drawn, kept: KeptRows): Change | "moved" | "more" | "unsure" {
  const { rows, first, since, screen } = drawn;
  const here = (row: number): string => plainRow(rows.at(row) ?? "");
  const there = (row: number): string => plainRow(kept.rows.at(row) ?? "");
  const last = rows.length - screen;
  const end = kept.rows.length - screen;
  if (last < first || end < 0) return "moved";
  for (let row = 0; row < screen; row++) if (here(last + row) !== there(end + row)) return "moved";
  const found = placeOf(drawn, kept, here, there);
  if (typeof found === "string") return found;
  const { place } = found;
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
  return change;
}

/** Where the first row that the program may have drawn on is in what tmux has
 * told. Not `sure`: what is above it reads the same, and that can be so in more
 * than one place. */
function placeOf(
  { first, since, lost, screen, place: counted, exact }: Drawn,
  { rows, more, whole }: KeptRows,
  here: (row: number) => string,
  there: (row: number) => string,
): { place: number; sure: boolean } | "more" | "unsure" {
  // Nothing is left of what was before, and all of it comes from tmux.
  if (lost) return { place: 0, sure: false };
  const place = counted === null ? null : counted - more;
  const count = Math.min(first - since, LOOKS_AT);
  const above = Array.from({ length: count }, (_, row) => here(first - count + row));
  const fits = (at: number): boolean =>
    at >= count && at <= rows.length && above.every((text, row) => there(at - count + row) === text);
  if (exact && place !== null && fits(place)) return { place, sure: true };
  // Further away than a screen, what reads the same is something else.
  const lowest = place === null ? 0 : place - screen;
  const highest = place === null ? rows.length : Math.min(rows.length, place + screen);
  // Those are all that the terminal has there, and both begin with them.
  if (whole && count === first && count >= lowest && count <= highest && fits(count)) {
    return { place: count, sure: false };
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
  return found === null ? "unsure" : { place: found, sure: true };
}
