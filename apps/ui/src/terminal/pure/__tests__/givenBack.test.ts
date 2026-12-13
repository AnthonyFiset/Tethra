// What a full-screen program leaves behind in a terminal that shows what tmux
// draws, and which rows of tmux belong in its place.
import assert from "node:assert/strict";
import { test } from "node:test";

import { planGivenBack, type Change, type Drawn } from "../givenBack";

const numbered = (name: string, from: number, until: number): string[] =>
  Array.from({ length: until - from }, (_, i) => `${name} ${from + i}`);

/** A session: what tmux has in the end, what the terminal showed of it when the
 * program came, and what it has gone through since. */
interface Session {
  all: readonly string[];
  /** The first row of `all` that the terminal has. */
  top?: number;
  /** So many rows of it were above the screen when the program came. */
  place: number;
  drawn: readonly string[];
  /** Rows of the screen in the end. */
  screen: number;
  /** tmux tells so many rows above the screen. */
  asked?: number;
  /** null: it was not asked in time. Another number than `place`: it was when
   * something else was there. */
  counted?: number | null;
  lost?: boolean;
  /** What the terminal has above the rows of `all`, and tmux has not. */
  own?: readonly string[];
  /** Rows of `all` that Ctrl+L took off the screen of the terminal. */
  cleared?: readonly number[];
}

function play({
  all,
  top = 0,
  place,
  drawn,
  screen,
  asked = Infinity,
  counted = place,
  lost = false,
  own = [],
  cleared = [],
}: Session): {
  plan: Omit<Change, "away"> | string;
  rows: string[];
  away?: number;
} {
  const history = all.length - screen;
  const more = Math.max(0, history - asked);
  const before = lost ? [] : all.slice(top, place).filter((_, i) => !cleared.includes(top + i));
  const rows = [...own, ...before, ...drawn, ...all.slice(history)];
  const first = lost ? 0 : own.length + before.length;
  const terminal: Drawn = {
    rows,
    first,
    since: own.length,
    lost,
    screen,
    place: counted,
    exact: counted === place,
    cleared: cleared.map((row, i) => ({ above: own.length + row - top - i, rows: [all[row]] })),
  };
  const kept = all.slice(more);
  const plan = planGivenBack(terminal, { rows: kept, more, whole: more === 0 });
  if (typeof plan === "string") return { plan, rows };
  assert.ok(plan.from <= plan.to && plan.put.from <= plan.put.to && plan.to <= rows.length - screen);
  if (plan.above !== null) assert.equal(plan.above, history - place, "the program began there");
  const put = kept.slice(plan.put.from, plan.put.to);
  const left = [...rows.slice(0, plan.from), ...put, ...rows.slice(plan.to)];
  const { away, ...change } = plan;
  // What is still away can be forgotten, and nothing that is there is taken for it.
  const back = left.filter((text) => text === "$").length;
  if (cleared.length > 0) assert.ok(away <= cleared.length - back, `${away} away, and ${back} back`);
  return { plan: change, rows: left, away };
}

const PAGES = numbered("page", 0, 70);

test("the pages of a pager go, and the rows that were on the screen come back", () => {
  const all = numbered("row", 0, 100);
  const { plan, rows } = play({ all, place: 75, drawn: PAGES, screen: 24 });
  assert.deepEqual(plan, { from: 75, to: 145, put: { from: 75, to: 76 }, above: 1 });
  assert.deepEqual(rows, all);
  assert.deepEqual(play({ all, place: 75, drawn: PAGES, screen: 24, asked: 50 }).rows, all, "of some of the rows");
  // 400 rows were printed behind the program, while its command went on.
  assert.deepEqual(play({ all: numbered("row", 0, 500), place: 75, drawn: PAGES, screen: 24 }).rows.length, 500);
});

test("what is as tmux has it stays", () => {
  const all = numbered("row", 0, 100);
  assert.deepEqual(play({ all, place: 76, drawn: [], screen: 24 }).plan, {
    from: 76,
    to: 76,
    put: { from: 76, to: 76 },
    above: 0,
  });
  const drawn = ["row 60", "row 61", "page 1", "row 75"];
  const { plan, rows } = play({ all, place: 60, drawn, screen: 24 });
  assert.deepEqual(plan, { from: 62, to: 63, put: { from: 62, to: 75 }, above: 16 });
  assert.deepEqual(rows, all);
});

test("a window that is taller now shows no row twice", () => {
  const all = numbered("row", 0, 100);
  // Six rows that were above the screen are on it.
  const { plan, rows } = play({ all, place: 76, drawn: PAGES, screen: 30 });
  assert.deepEqual(plan, { from: 70, to: 146, put: { from: 70, to: 70 }, above: -6 });
  assert.deepEqual(rows, all);
  // The terminal has none of those but two.
  assert.deepEqual(play({ all, top: 74, place: 76, drawn: PAGES, screen: 30 }).rows, all.slice(70));
});

test("without rows above it, all of it comes from tmux", () => {
  const all = numbered("row", 0, 40);
  assert.deepEqual(play({ all, place: 0, drawn: PAGES, screen: 24 }).rows, all);
  assert.deepEqual(play({ all, place: 0, drawn: PAGES, screen: 24, counted: null }).rows, all);
  // A tab that came to a session with rows that it does not have.
  assert.deepEqual(play({ all, top: 12, place: 12, drawn: PAGES, screen: 24 }).rows, all.slice(12));
  // The pager went through more than the scrollback holds.
  const long = numbered("row", 0, 300);
  assert.deepEqual(play({ all: long, place: 200, drawn: PAGES, screen: 24, lost: true }).rows, long);
  assert.deepEqual(play({ all: long, place: 200, drawn: PAGES, screen: 24, lost: true, asked: 90 }).rows, long.slice(186));
});

test("where the place is not sure, nothing is changed", () => {
  const all = numbered("row", 0, 600);
  const base = { all, place: 500, drawn: PAGES, screen: 24 };
  assert.equal(play({ ...base, asked: 100 }).plan, "more", "40 rows above it are needed");
  assert.equal(play({ ...base, counted: null, asked: 300 }).plan, "more");
  assert.deepEqual(play({ ...base, counted: null }).rows, all);
  // Counted at another height: the rows tell.
  assert.deepEqual(play({ ...base, counted: 494 }).rows, all);
  assert.equal(play({ ...base, counted: 470 }).plan, "unsure");
  // The right place could be where the rows above it are not told.
  assert.equal(play({ ...base, counted: 494, asked: 145 }).plan, "more");
  assert.deepEqual(play({ ...base, counted: 494, asked: 146 }).rows, all);
  const same = [...Array.from({ length: 560 }, (_, i) => `y ${i % 3}`), ...numbered("row", 0, 40)];
  assert.equal(play({ ...base, all: same, counted: 494 }).plan, "unsure");
  assert.deepEqual(play({ ...base, all: same }).rows, same, "counted for this very program");
  const twice = [...numbered("row", 0, 50), ...numbered("row", 0, 50), ...numbered("end", 0, 30)];
  assert.equal(play({ all: twice, top: 5, place: 100, drawn: PAGES, screen: 24, counted: null }).plan, "unsure");
  assert.deepEqual(play({ all: twice, top: 5, place: 100, drawn: PAGES, screen: 24 }).rows, twice.slice(5));
});

test("only the rows since the connection was lost are compared", () => {
  const all = numbered("row", 0, 100);
  const own = [...numbered("row", 0, 40), "Reconnected. Output may be missing here."];
  const base = { all, drawn: PAGES, screen: 24, own };
  for (const top of [50, 72, 75]) {
    const right = [...own, ...all.slice(top)];
    assert.deepEqual(play({ ...base, top, place: 75 }).rows, right, `${75 - top} rows since`);
  }
  // Counted for something else, the rows have to tell, and some few cannot.
  assert.deepEqual(play({ ...base, top: 50, place: 75, counted: 70 }).rows, [...own, ...all.slice(50)]);
  assert.equal(play({ ...base, top: 73, place: 75, counted: 70 }).plan, "unsure");
  assert.equal(play({ ...base, top: 75, place: 75, counted: null }).plan, "unsure");
  // Of the rows that the screen shows again now, those since then go.
  const { plan, rows } = play({ ...base, top: 73, place: 76, screen: 30 });
  assert.deepEqual(plan, { from: own.length, to: own.length + 73, put: { from: 70, to: 70 }, above: -6 });
  assert.deepEqual(rows, [...own, ...all.slice(70)]);
});

test("rows that are everywhere prove no place, also where they fit only once", () => {
  const screen = numbered("end", 0, 24);
  for (const above of [Array<string>(40).fill(""), Array.from({ length: 40 }, (_, i) => `~ ${i % 3}`)]) {
    const rows = [...numbered("gone", 0, 5), ...above, ...PAGES, ...screen];
    const drawn = { rows, first: 45, lost: false, since: 0, screen: 24, place: null, exact: false };
    // Those of before the program have left tmux. These were printed later.
    const kept = [...numbered("row", 0, 50), ...above, ...numbered("later", 0, 30), ...screen];
    assert.equal(planGivenBack(drawn, { rows: kept, more: 0, whole: true }), "unsure");
  }
});

test("a prompt that Ctrl+L took away a few rows above the program is no reason to leave its pages", () => {
  const all = [...numbered("row", 0, 70), "$", "$", "$ echo one", "one", "$ less", ...numbered("more", 0, 30)];
  const session: Session = { all, place: 75, drawn: PAGES, screen: 24, cleared: [70, 71] };
  const left = all.filter((text) => text !== "$");
  assert.deepEqual(play(session).rows, left);
  assert.equal(play(session).away, 2, "tmux has more there than the terminal, also from now on");
  // Counted for another program, or not in time.
  assert.deepEqual(play({ ...session, counted: 70 }).rows, left);
  assert.deepEqual(play({ ...session, counted: null }).rows, left);
  // tmux tells some of its rows only: with more of them it is certain.
  assert.equal(play({ ...session, counted: null, asked: 20 }).plan, "more");
  // Directly above it, and what was cleared does not come back.
  assert.deepEqual(play({ ...session, place: 72 }).rows, left);
  assert.equal(play({ ...session, place: 72 }).away, 2);
  assert.deepEqual(play({ ...session, place: 72, counted: null }).rows, left);
  // It is cleared at the host, too.
  assert.equal(play({ ...session, all: left, place: 73, cleared: [] }).rows.length, left.length);
});

test("two that do not show the same screen are not compared", () => {
  const rows = [...numbered("row", 0, 50), ...PAGES, ...numbered("row", 50, 74)];
  const drawn = { rows, first: 50, since: 0, lost: false, screen: 24, place: 50, exact: true };
  const kept = (all: string[]) => ({ rows: all, more: 0, whole: true });
  assert.equal(planGivenBack(drawn, kept(numbered("row", 0, 75))), "moved");
  assert.equal(planGivenBack(drawn, kept(numbered("row", 60, 74))), "moved");
  // It is above the first row that the program has drawn on.
  assert.equal(planGivenBack({ ...drawn, first: 121 }, kept(numbered("row", 0, 74))), "moved");
});

/** Numbers from 0 to 1, the same ones every time. */
function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test("whatever was printed and drawn, the terminal has the rows of tmux one below the other, or is left alone", () => {
  const cases = Number(process.env.CASES ?? 60_000);
  let sure = 0;
  let withCleared = 0;
  for (let seed = 1; seed <= cases; seed++) {
    const random = numbersFrom(seed);
    const upTo = (max: number): number => Math.floor(random() * (max + 1));
    const texts = [2, 5, 12, 1000][upTo(3)];
    const row = (): string => (random() < 0.2 ? "" : `${upTo(texts)}`);
    const some = (count: number): string[] => Array.from({ length: count }, row);
    const screen = 1 + upTo(12);
    const all = some(screen + upTo(120));
    const history = all.length - screen;
    // A screen that has grown since shows some of what was above it.
    const place = Math.min(all.length, upTo(history + (random() < 0.3 ? screen : 0)));
    const top = random() < 0.5 ? 0 : upTo(place);
    const lost = place > 0 && random() < 0.1;
    // Prompts that Ctrl+L took off the screen here. They all read the same.
    const clears = place > top && !lost && random() < 0.4 ? [0, 1, 2].slice(upTo(2)) : [];
    const cleared = [...new Set(clears.map(() => top + upTo(place - top - 1)))].sort((a, b) => a - b);
    for (const row of cleared) all[row] = "$";
    const since = all.slice(place, history);
    // What went up can have rows of the output among it, and the same texts.
    const drawn = [...some(upTo(60)), ...(random() < 0.3 ? since.slice(upTo(since.length)) : [])];
    if (random() < 0.2) drawn.unshift(...since.slice(0, upTo(since.length)));
    // Counted for another program of the same command, with rows in between.
    const off = random() < 0.3 ? upTo(2 * screen) - screen : 0;
    const { plan, rows } = play({
      all,
      top: lost ? 0 : top,
      place,
      drawn,
      screen,
      lost,
      asked: random() < 0.5 ? Infinity : upTo(history),
      counted: random() < 0.3 ? null : place + off,
      cleared,
    });
    if (typeof plan === "string") {
      assert.notEqual(plan, "moved", `seed ${seed}`);
      continue;
    }
    sure += 1;
    if (cleared.length > 0) withCleared += 1;
    // From the last row up. Only what was cleared can be missing.
    let at = all.length;
    for (const text of [...rows].reverse()) {
      at -= 1;
      while (text !== "$" && all[at] === "$") at -= 1;
      assert.equal(text, all[at], `seed ${seed}`);
    }
    if (!lost) assert.ok(rows.length >= all.length - top - cleared.length, `seed ${seed}: rows are gone`);
  }
  assert.ok(sure > cases / 4, `sure of ${sure} in ${cases}`);
  assert.ok(withCleared > cases / 12, `sure of ${withCleared} with a prompt that was cleared`);
});
