// Which blocks are chosen (../blockChoice.ts), with real numbers of blocks and
// without a terminal.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  blockNumber,
  chosenPlaces,
  leftOf,
  placeOf,
  stepFrom,
  type BlockList,
  type Choice,
  type ChoiceStep,
} from "../blockChoice";

/** Blocks with these numbers; a negative one is nothing to choose. */
function listOf(...numbers: number[]): BlockList & { asked: number } {
  return {
    asked: 0,
    length: numbers.length,
    numberAt(index) {
      this.asked += 1;
      return Math.abs(numbers[index]);
    },
    stands: (index) => numbers[index] > 0,
  };
}

/** The choice after each of the steps; "+" in front extends it. */
function walk(list: BlockList, ...steps: string[]): (Choice | "end" | null)[] {
  let choice: Choice | null = null;
  return steps.map((step) => {
    const extend = step.startsWith("+");
    const next = stepFrom(list, choice, step.replace("+", "") as ChoiceStep, extend);
    if (next === "end") choice = null;
    else if (next) choice = next;
    return next;
  });
}

const one = (number: number): Choice => ({ anchor: number, focus: number });

test("from the prompt the newest block comes first, and below it is the prompt again", () => {
  // 4 is a prompt that was left empty, 7 one whose rows are gone.
  const list = listOf(2, 3, -4, 6, -7);
  assert.deepEqual(
    walk(list, "next", "previous", "previous", "previous", "previous", "next", "newest", "next", "next"),
    [null, one(6), one(3), one(2), null, one(3), one(6), "end", null],
  );
  assert.deepEqual(walk(list, "oldest", "newest"), [one(2), one(6)]);
  assert.deepEqual(walk(listOf(), "previous", "oldest", "newest"), [null, null, null]);
  assert.deepEqual(walk(listOf(-1, -2), "previous"), [null]);
});

test("a choice is extended from where it began, and given back the same way", () => {
  const list = listOf(1, 2, -3, 4, 5);
  assert.deepEqual(
    walk(list, "previous", "+previous", "+previous", "+next", "+next", "+next", "previous"),
    [one(5), { anchor: 5, focus: 4 }, { anchor: 5, focus: 2 }, { anchor: 5, focus: 4 }, one(5), null, one(4)],
  );
  assert.deepEqual(chosenPlaces(list, { anchor: 5, focus: 2 }), [1, 3, 4]);
  assert.deepEqual(walk(list, "previous", "+oldest", "next"), [one(5), { anchor: 5, focus: 1 }, one(2)]);
});

test("what is left of a choice when blocks go at either end", () => {
  const choice = { anchor: 2, focus: 5 };
  assert.equal(leftOf(listOf(1, 2, 3, 5, 6), choice), choice);
  // The scrollback dropped 1 to 3, and 4 is an empty prompt.
  assert.deepEqual(leftOf(listOf(-4, 5, 6), choice), one(5));
  assert.deepEqual(leftOf(listOf(3, 4, 5), { anchor: 5, focus: 2 }), { anchor: 5, focus: 3 });
  // `clear` took what was on the screen.
  assert.deepEqual(leftOf(listOf(1, 2, 3), choice), { anchor: 2, focus: 3 });
  assert.equal(leftOf(listOf(6, 7), choice), null);
  assert.equal(leftOf(listOf(), choice), null);
});

test("a step looks at as few blocks in a long list as in a short one", () => {
  const cost = (length: number): number => {
    const list = listOf(...Array.from({ length }, (_, at) => at * 2 + 1));
    for (const step of ["previous", "next"] as const) stepFrom(list, one(length), step, false);
    leftOf(list, one(length % 2 ? length : length + 1));
    return list.asked;
  };
  assert.ok(cost(2000) <= cost(60) + 4 * 6, `${cost(60)} and ${cost(2000)}`);
});

test("a block is found by the number in its id", () => {
  assert.equal(blockNumber("block-12"), 12);
  assert.ok(Number.isNaN(blockNumber("active")));
  assert.equal(placeOf(listOf(2, 4, 9), 5), 2);
});
