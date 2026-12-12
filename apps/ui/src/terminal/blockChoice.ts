/**
 * Which blocks are chosen: one, or several that follow each other.
 *
 * A choice names blocks by their number and not by where they are, so that it
 * stays on them when rows move: the user scrolls, the window gets another
 * width, tmux draws the screen again. Blocks are numbered in the order they
 * came and kept in that order, so a place in the list is found by halving it:
 * a step, and a drawing, cost the same however long the list is.
 *
 * Pure: the list is blocks.ts's, and so is what ends a choice.
 */

/** A choice goes from `anchor`, where it began, to `focus`, where it was taken
 * last. The keyboard is at `focus`. */
export interface Choice {
  readonly anchor: number;
  readonly focus: number;
}

/** The blocks of a session, oldest first. */
export interface BlockList {
  readonly length: number;
  /** The number of the block at that place. */
  numberAt(index: number): number;
  /** Whether there is something to choose at that place: a prompt that was left
   * empty is nothing, and neither is a block whose rows are gone. */
  stands(index: number): boolean;
}

/** Where a step goes. */
export type ChoiceStep = "previous" | "next" | "oldest" | "newest";

const PREFIX = "block-";

export const blockId = (number: number): string => `${PREFIX}${number}`;

/** The number in a block's id. NaN for the prompt being typed at. */
export const blockNumber = (id: string): number =>
  id.startsWith(PREFIX) ? Number(id.slice(PREFIX.length)) : Number.NaN;

/** The place of the first block with that number or a higher one. */
export function placeOf(list: BlockList, number: number): number {
  let from = 0;
  for (let to = list.length; from < to; ) {
    const middle = (from + to) >> 1;
    if (list.numberAt(middle) < number) from = middle + 1;
    else to = middle;
  }
  return from;
}

/** The first and the last number in a choice. */
export function boundsOf(choice: Choice): { first: number; last: number } {
  const { anchor, focus } = choice;
  return anchor <= focus ? { first: anchor, last: focus } : { first: focus, last: anchor };
}

/** The places of a choice in the list. `to` is the last one. */
export function rangeOf(list: BlockList, choice: Choice): { from: number; to: number } {
  const { first, last } = boundsOf(choice);
  return { from: placeOf(list, first), to: placeOf(list, last + 1) - 1 };
}

/**
 * What is left of a choice. The scrollback drops blocks at its one end and
 * `clear` at the other: an end that is gone moves to the next block that is
 * there. null: none of it is.
 */
export function leftOf(list: BlockList, choice: Choice): Choice | null {
  let { from, to } = rangeOf(list, choice);
  while (from <= to && !list.stands(from)) from += 1;
  while (from <= to && !list.stands(to)) to -= 1;
  if (from > to) return null;
  const { first, last } = boundsOf(choice);
  const low = list.numberAt(from);
  const high = list.numberAt(to);
  if (low === first && high === last) return choice;
  return choice.anchor <= choice.focus ? { anchor: low, focus: high } : { anchor: high, focus: low };
}

/**
 * The choice after a step from `choice`, or from none: then the newest block is
 * the nearest to the prompt. `extend` keeps what is chosen and adds to it, or
 * gives back what was added last. "end": there is nothing newer, and the step
 * leaves the list for the prompt below it. null: there is nowhere to go.
 */
export function stepFrom(
  list: BlockList,
  choice: Choice | null,
  step: ChoiceStep,
  extend: boolean,
): Choice | "end" | null {
  if (!choice && step === "next") return null;
  const back = step === "previous" || step === "newest";
  let at: number;
  if (step === "oldest") at = 0;
  else if (step === "newest" || !choice) at = list.length - 1;
  else if (step === "previous") at = placeOf(list, choice.focus) - 1;
  else at = placeOf(list, choice.focus + 1);
  while (at >= 0 && at < list.length && !list.stands(at)) at += back ? -1 : 1;
  if (at < 0 || at >= list.length) return step === "next" && !extend ? "end" : null;
  const focus = list.numberAt(at);
  return { anchor: extend && choice ? choice.anchor : focus, focus };
}

/** The places in the choice that hold a block to choose, oldest first. */
export function chosenPlaces(list: BlockList, choice: Choice): number[] {
  const { from, to } = rangeOf(list, choice);
  const places: number[] = [];
  for (let at = from; at <= to; at += 1) if (list.stands(at)) places.push(at);
  return places;
}
