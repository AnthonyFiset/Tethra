// The rows that belong into a gap, where they are certain. The truth is known
// here: rows are taken out of it at random, and whatever is put in has to be
// what stood there.
import assert from "node:assert/strict";
import { test } from "node:test";

import { planFill, plainRow, type Gap, type Kept, type Plan, type Shown } from "../missingRows";

const named = (prefix: string, from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

/** The terminal's rows once the plan is carried out. */
function filled(rows: readonly string[], gaps: readonly Gap[], kept: Kept, plan: Plan): string[] {
  const all = [...rows];
  for (const { gap, from, to, over } of [...plan.fills].reverse()) {
    const start = over ? gaps[gap].to : gaps[gap].from;
    all.splice(start, gaps[gap].to - start, ...kept.rows.slice(from, to));
  }
  return all;
}

test("what stood between two pieces is put there, and a row that came in part is written to its end", () => {
  const kept: Kept = { rows: named("row ", 1, 60), whole: true };
  const rows = [...named("row ", 1, 9), "ro", "", ...named("row ", 51, 60)];
  const gaps = [{ from: 9, to: 11 }];
  const plan = planFill({ rows, gaps, screen: 10, most: 100 }, kept);
  assert.deepEqual(plan, { moved: false, fills: [{ gap: 0, from: 9, to: 50 }], closed: [0], more: false });
  assert.deepEqual(filled(rows, gaps, kept, plan), kept.rows);
});

test("a place where nothing is missing is closed, and nothing is put in", () => {
  const kept: Kept = { rows: named("row ", 1, 20), whole: true };
  const plan = planFill({ rows: kept.rows, gaps: [{ from: 10, to: 10 }], screen: 10, most: 100 }, kept);
  assert.deepEqual(plan, { moved: false, fills: [], closed: [0], more: false });
});

test("nothing is said while the two show another screen", () => {
  const kept: Kept = { rows: [...named("row ", 1, 59), "$ ls"], whole: true };
  const rows = [...named("row ", 1, 9), ...named("row ", 51, 60)];
  const plan = planFill({ rows, gaps: [{ from: 9, to: 9 }], screen: 10, most: 100 }, kept);
  assert.deepEqual(plan, { moved: true, fills: [], closed: [], more: false });
});

test("a piece that stands at two places takes no mark of a command with it", () => {
  const block = [...named("a", 1, 4), "same", ...named("b", 1, 4), "same", ...named("c", 1, 14)];
  const rows = [...named("a", 1, 4), "same", ...named("c", 5, 14)];
  const gaps = [{ from: 4, to: 4 }, { from: 5, to: 5 }];
  const kept: Kept = { rows: block, whole: true };
  const plain = planFill({ rows, gaps, screen: 10, most: 100 }, kept);
  assert.deepEqual(filled(rows, gaps, kept, plain), block);
  // Where a command started on that row, it is not known which of them it is.
  const tied = planFill({ rows, gaps, screen: 10, most: 100, tied: new Set([4]) }, kept);
  assert.deepEqual([tied.fills, tied.closed], [[], []]);
});

test("nothing is put into a place where the two sides never stood together", () => {
  const kept: Kept = { rows: named("row ", 1, 60), whole: true };
  const rows = [...named("row ", 1, 9), ...named("row ", 51, 60)];
  const plan = planFill({ rows, gaps: [{ from: 9, to: 9, cut: true }], screen: 10, most: 100 }, kept);
  assert.deepEqual([plan.fills, plan.closed], [[], []]);
});

test("more is asked for while the rows above the first place are further up", () => {
  const all = named("row ", 1, 600);
  const rows = [...named("row ", 1, 9), ...named("row ", 591, 600)];
  const shown = { rows, gaps: [{ from: 9, to: 9 }], screen: 10, most: 1000 };
  const part = planFill(shown, { rows: all.slice(-100), whole: false });
  assert.deepEqual([part.fills, part.more], [[], true]);
  const whole = planFill(shown, { rows: all, whole: true });
  assert.deepEqual([whole.fills, whole.more], [[{ gap: 0, from: 9, to: 590 }], false]);
});

test("more is asked for also where a connection was lost above the first place", () => {
  const all = named("row ", 1, 600);
  const cuts = [{ from: 400, to: 400, cut: true }, { from: 401, to: 401, cut: true }];
  const rows = [...named("row ", 1, 400), "Reconnected", ...named("row ", 450, 500), ...named("row ", 591, 600)];
  const shown = { rows, gaps: [...cuts, { from: 452, to: 452 }], screen: 10, most: 1000 };
  const part = planFill(shown, { rows: all.slice(-200), whole: false });
  assert.deepEqual([part.fills, part.more], [[], true]);
  const whole = planFill(shown, { rows: all, whole: true });
  assert.deepEqual([whole.fills, whole.closed, whole.more], [[{ gap: 2, from: 500, to: 590 }], [2], false]);
  // What is missing at the place itself nobody can tell.
  const calm = { ...shown, rows: [...rows.slice(0, 401), ...named("row ", 450, 600)], gaps: cuts };
  assert.equal(planFill(calm, { rows: all.slice(-200), whole: false }).more, false);
});

test("the same output twice is told apart by what is known to be older", () => {
  const run = ["$ cat file", ...named("row ", 1, 40)];
  const kept: Kept = { rows: [...run, ...run, "$ "], whole: true };
  const rows = ["$ cat file", "row 1", ...named("row ", 31, 40), "$ "];
  const gaps = [{ from: 2, to: 2 }];
  const shown = { rows, gaps, screen: 11, most: 100 };
  assert.deepEqual(planFill(shown, kept).fills, []);
  // The terminal was cleared after the first one.
  const plan = planFill({ ...shown, since: { row: 0, place: 35 } }, kept);
  assert.deepEqual(filled(rows, gaps, kept, plan), [...run, "$ "]);
});

test("where tmux has lost its history, what it has came after the rows above", () => {
  const rows = [...named("old ", 1, 80), "", ...named("row ", 31, 40)];
  const gaps = [{ from: 80, to: 81 }];
  const kept: Kept = { rows: named("row ", 1, 40), whole: true };
  const plan = planFill({ rows, gaps, screen: 10, most: 1000 }, kept);
  assert.deepEqual(filled(rows, gaps, kept, plan), [...named("old ", 1, 80), ...kept.rows]);
  // Not where any of those rows is there.
  const other = { rows: ["old 80", ...kept.rows], whole: true };
  const none = planFill({ rows: [...rows.slice(0, 79), "old 80", "x", ...rows.slice(81)], gaps, screen: 10, most: 1000 }, other);
  assert.deepEqual(none.fills, []);
});

test("where both were emptied, what came in between is here only, and all that came after it is put in", () => {
  // Rows 1 to 4 came before tmux had done it, and it has drawn none of 5 to 20.
  const kept: Kept = { rows: named("row ", 5, 60), whole: true };
  const rows = [...named("row ", 1, 4), ...named("row ", 21, 60)];
  const gaps = [{ from: 4, to: 4 }];
  const shown: Shown = { rows, gaps, screen: 10, most: 100 };
  assert.deepEqual(planFill(shown, kept).closed, [], "they could be from anywhere");
  const plan = planFill({ ...shown, wiped: true }, kept);
  assert.deepEqual(plan.closed, [0]);
  assert.deepEqual(filled(rows, gaps, kept, plan), named("row ", 1, 60));

  // Two such places, and one that has nothing to do with it.
  const more = [...named("row ", 1, 2), ...named("row ", 4, 4), ...named("row ", 5, 20), ...named("row ", 31, 60)];
  const places = [{ from: 2, to: 2 }, { from: 3, to: 3 }, { from: 19, to: 19 }];
  const all = planFill({ rows: more, gaps: places, screen: 10, most: 100, wiped: true }, kept);
  assert.deepEqual(all.closed, [0, 1, 2]);
  assert.deepEqual(filled(more, places, kept, all), [...named("row ", 1, 2), ...named("row ", 4, 60)]);
});

test("the widths that the two give a sign make no other row of it", () => {
  assert.equal(plainRow("❤️  heart"), plainRow("❤ heart  "));
  assert.notEqual(plainRow("a  b"), plainRow("a b"));
});

test("output that repeats itself is not taken for its own end", () => {
  // 50 rows, six times. The terminal has the first 80 and the screen, and what
  // was kept begins in the last time of them.
  const old = ["$ ls", "a", "b", "c", "$ cat it it it it it it"];
  const output = Array.from({ length: 300 }, (_, i) => `row ${i % 50}`);
  const truth = [...old, ...output];
  const rows = [...truth.slice(0, 85), ...truth.slice(-6)];
  const shown = { rows, gaps: [{ from: 85, to: 85 }], screen: 6, most: 1000, before: { row: 5, gap: 0 } };
  const some = planFill(shown, { rows: truth.slice(-40), whole: false });
  assert.deepEqual([some.fills, some.closed, some.more], [[], [], true]);
  // Where tmux has no more than that, the place stays open.
  const last = planFill(shown, { rows: truth.slice(-40), whole: false, dropped: true });
  assert.deepEqual([last.fills, last.closed], [[], []]);
  for (const kept of [
    { rows: truth, whole: true },
    // The rows that were there before are among them.
    { rows: ["x", ...truth], whole: false },
  ]) {
    const plan = planFill(shown, kept);
    assert.deepEqual(filled(rows, shown.gaps, kept, plan), truth);
  }
  // There is no room for more than was kept.
  const full = planFill({ ...shown, most: 40 }, { rows: truth.slice(-40), whole: false, enough: true });
  assert.deepEqual(full.closed, [0]);
});

/** A word for each row, `_` for an empty one. */
const words = (text: string): string[] => text.split(" ").map((word) => (word === "_" ? "" : word));

test("what stood further up counts as gone only where no place stays open", () => {
  // Two texts only: the first two rows fit in front of what was kept by chance.
  const rows = words("b b _ b b b a _ _ _ a b b _ a a");
  const gaps = [
    { from: 2, to: 2 },
    { from: 3, to: 3 },
    { from: 8, to: 10 },
  ];
  const kept = { rows: words("b a _ a b b b a a a a b b _ a a"), whole: false, enough: true };
  const plan = planFill({ rows, gaps, screen: 3, most: 16 }, kept);
  assert.deepEqual(filled(rows, gaps, kept, plan).slice(-16), kept.rows);
});

/** The same nine rows five times, of which the terminal has some pieces. */
const ONCE = words("_ k c d e _ g _ i");
const AGAIN = {
  rows: words("e _ d e _ g _ i _ k c d e _ d e _ k c d e _ g _ i"),
  gaps: [
    { from: 1, to: 2 },
    { from: 8, to: 8 },
    { from: 13, to: 13 },
    { from: 14, to: 14 },
    { from: 17, to: 17 },
  ],
  screen: 3,
};
const FIVE_TIMES = Array.from({ length: 5 }, () => ONCE).flat();

test("rows that the output has printed twice do not say which time they are from", () => {
  // tmux has dropped the first ones, and kept not quite three times of them.
  const kept = { rows: FIVE_TIMES.slice(-25), whole: false, dropped: true };
  const plan = planFill({ ...AGAIN, most: 1000 }, kept);
  assert.deepEqual([plan.fills, plan.closed], [[], []]);
});

test("output that is longer than the terminal fills it, wherever its rows were", () => {
  const kept = { rows: FIVE_TIMES.slice(-30), whole: false, enough: true };
  const run = [...named("old ", 1, 8), "$ cat it it it it it"];
  const rows = [...run, ...AGAIN.rows];
  const gaps = AGAIN.gaps.map(({ from, to }) => ({ from: from + 9, to: to + 9 }));
  const shown = { rows, gaps, screen: 3, most: 30, begins: new Set([8]) };
  const full = planFill(shown, kept);
  assert.deepEqual(filled(rows, gaps, kept, full).slice(-30), kept.rows);
  assert.deepEqual([full.closed, full.more], [[0, 1, 2, 3, 4], false]);
  // A shell that says nothing: what came last before the output is known.
  const silent = { ...shown, begins: undefined, before: { row: 9, gap: 0 } };
  assert.deepEqual(planFill(silent, kept), full);
  // The prompt has two rows, and the first one is in the output, too.
  const twoRows = { ...shown, rows: rows.map((row, i) => (i === 7 ? "k" : row)), begins: new Set([7]) };
  assert.deepEqual(planFill(twoRows, kept), full);
  // The row of the command has left the terminal, so that is full.
  const only = { ...AGAIN, most: 25 };
  const some = { ...kept, rows: kept.rows.slice(-25) };
  assert.deepEqual(filled(AGAIN.rows, AGAIN.gaps, some, planFill(only, some)).slice(-25), some.rows);

  const left = (now: Partial<Shown>, has: Partial<Kept> = {}): number[][] => {
    const { fills, closed } = planFill({ ...shown, ...now }, { ...kept, ...has });
    return [fills.map(({ gap }) => gap), closed];
  };
  const open = [[], []];
  // It is not longer: the command is in what tmux has kept, or what the shell
  // has made of its row.
  assert.deepEqual(left({}, { rows: ["$ cat it it it it it", ...kept.rows.slice(1)] }), open);
  assert.deepEqual(left({}, { rows: ["$ cat it", ...kept.rows.slice(1)] }), open);
  // Another command begins between the pieces.
  assert.deepEqual(left({ begins: new Set([8, rows.length - 12]) }), open);
  // Nobody knows where the output began.
  assert.deepEqual(left({ begins: undefined, most: 1000 }), open);
  // A line of the app's own is in between.
  assert.deepEqual(left({ gaps: gaps.map((gap, i) => (i === 1 ? { ...gap, cut: true } : gap)) }), open);
  // tmux could have more.
  assert.deepEqual(left({}, { enough: false }), open);
});

test("whatever is left out, only what stood there is put in", () => {
  // A small generator of its own, so that a failure comes again.
  let state = 20_260;
  const random = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const screen = 6;
  let complete = 0;
  let filledGaps = 0;
  let open = 0;
  const runs = 20_000;
  for (let run = 0; run < runs; run++) {
    // Few texts: the same rows stand at many places. Many: hardly any.
    const texts = [1, 2, 3, 8, 1000][random(5)];
    const word = (): string => (random(6) === 0 ? "" : `t${random(texts)} and more`);
    let truth = Array.from({ length: 30 + random(120) }, word);
    // Output that prints the same rows over and over, behind rows of before.
    const old = random(4) === 0 ? 5 + random(10) : 0;
    if (old > 0) {
      const again = truth.slice(0, 10 + random(40));
      truth = [...named("old ", 1, old), ...Array.from({ length: 2 + random(4) }, () => again).flat()];
    }
    const rows: string[] = [];
    /** The row of the truth that each row of the terminal is. */
    const is: number[] = [];
    const gaps: Gap[] = [];
    let at = 0;
    const top = random(3) === 0 ? random(10) : 0;
    at = top;
    while (at < truth.length) {
      const count = 1 + random(25);
      for (let i = 0; i < count && at < truth.length; i++, at++) {
        rows.push(truth[at]);
        is.push(at);
      }
      const missing = random(4) === 0 ? 0 : 1 + random(20);
      // What is on the screen is whole.
      if (at + missing > truth.length - screen) {
        for (; at < truth.length; at++) {
          rows.push(truth[at]);
          is.push(at);
        }
        break;
      }
      const part = Math.min(missing, random(3));
      const from = rows.length;
      for (let i = 0; i < part; i++) {
        rows.push(truth[at + i].slice(0, random(3)));
        is.push(at + i);
      }
      gaps.push({ from, to: rows.length });
      at += missing;
    }
    if (rows.length < screen || gaps.length === 0) continue;
    const dropped = random(3) === 0 ? random(truth.length - screen) : 0;
    const most = random(3) === 0 ? rows.length + random(30) : 1000;
    const kept: Kept = { rows: truth.slice(dropped), whole: dropped === 0, enough: truth.length - dropped >= most };
    const before = old > 0 ? { row: is.filter((at) => at < old).length, gap: 0 } : undefined;
    // The last of the old rows is the command.
    const begins = before && before.row > 0 && random(2) === 0 ? new Set([before.row - 1]) : undefined;
    // Some row is known to have come after some other.
    const row = random(rows.length);
    const place = Math.max(0, is[row] - random(40)) - dropped;
    const since = random(2) === 0 && place >= 0 ? { row, place } : undefined;
    const plan = planFill({ rows, gaps, screen, most, since, before, begins }, kept);
    const label = `run ${run}`;
    assert.equal(plan.moved, false, label);

    const over = plan.fills.find((fill) => fill.over);
    /** How many rows leave at the top. What was in them is of no interest. */
    const leaving = filled(rows, gaps, kept, plan).length - most;
    // Nothing is open and the terminal is full: what it shows are the last rows
    // of the truth. Whether a row is that one, or the same one of an earlier
    // time, nobody can see.
    if (leaving >= 0 && plan.closed.length === gaps.length) {
      const all = filled(rows, gaps, kept, plan);
      assert.deepEqual(all.slice(leaving), truth.slice(-most), label);
      filledGaps += gaps.length;
      complete += 1;
      continue;
    }
    const added = (before: number): number =>
      plan.fills.reduce((sum, { gap, from, to }) => {
        return gap < before ? sum + to - from - (gaps[gap].to - gaps[gap].from) : sum;
      }, 0);
    const start = over ? over.gap : 0;
    if (over) {
      const { to } = gaps[over.gap];
      assert.deepEqual(kept.rows.slice(over.from, over.to), truth.slice(is[to] - (over.to - over.from), is[to]), label);
    }
    // The same rows go on further up than anybody will see: those that are put
    // in below an open place can be of another time, and that place says so.
    if (old > 0 && kept.enough && !plan.closed.includes(0)) continue;
    // Closed places one after the other: from the piece above the first of them
    // to the piece below the last one the text is the truth.
    for (let gap = start + (over ? 1 : 0); gap < gaps.length; gap++) {
      if (!plan.closed.includes(gap)) {
        open += 1;
        continue;
      }
      let last = gap;
      while (last + 1 < gaps.length && plan.closed.includes(last + 1)) last += 1;
      const some = plan.fills.filter((fill) => !fill.over && fill.gap >= gap && fill.gap <= last);
      const pieceStart = gap === 0 ? 0 : gaps[gap - 1].to;
      const pieceEnd = last + 1 < gaps.length ? gaps[last + 1].from : rows.length;
      const all = filled(rows, gaps, kept, { ...plan, fills: some });
      const text = all.slice(pieceStart, all.length - (rows.length - pieceEnd));
      const end = pieceEnd === rows.length ? truth.length : is[pieceEnd - 1] + 1;
      const left = Math.max(0, leaving - pieceStart - added(gap));
      const seen = text.slice(left);
      if (left === 0) assert.equal(seen.length, end - is[pieceStart], label);
      assert.deepEqual(seen, truth.slice(end - seen.length, end), label);
      filledGaps += last - gap + 1;
      gap = last;
    }
    if (plan.closed.length === gaps.length) complete += 1;
  }
  assert.ok(complete > runs * 0.4, `${complete} of ${runs} were completed`);
  assert.ok(filledGaps > open, `${filledGaps} places filled, ${open} left open`);
});

test("what differs further up has no say in the rows that came since the host was asked last", () => {
  // Below the line of a lost connection Ctrl+L took a prompt away that tmux has kept.
  const all = [...named("old ", 1, 40), "$ ", ...named("more ", 1, 20), "$ print", ...named("row ", 1, 60)];
  const rows = [...all.slice(0, 30), "Reconnected", ...all.slice(35, 40), ...all.slice(41, 62)];
  const cuts = [{ from: 30, to: 30, cut: true }, { from: 31, to: 31, cut: true }];
  const gaps = [...cuts, { from: rows.length + 9, to: rows.length + 10 }];
  rows.push(...named("row ", 1, 9), "", ...named("row ", 51, 60));
  const kept: Kept = { rows: all, whole: true };
  const shown = { rows, gaps, screen: 10, most: 1000 };
  assert.deepEqual(planFill(shown, kept).closed, []);
  // The host was asked when "more 11" was the first row of the screen.
  const plan = planFill({ ...shown, since: { row: 46, place: 51 } }, kept);
  assert.deepEqual([plan.fills, plan.closed, plan.more], [[{ gap: 2, from: 71, to: 112 }], [2], false]);
  // Nothing more has to be asked for, as it has its rows.
  const part: Kept = { rows: all.slice(45), whole: false };
  const told = planFill({ ...shown, since: { row: 46, place: 6 } }, part);
  assert.deepEqual([told.fills, told.closed, told.more], [[{ gap: 2, from: 26, to: 67 }], [2], false]);
  // A terminal that is full keeps the rows above, and the commands in them.
  const full = planFill({ ...shown, most: rows.length, since: { row: 46, place: 51 } }, { ...kept, enough: true });
  assert.deepEqual([full.fills, full.closed], [[{ gap: 2, from: 71, to: 112 }], [2]]);
});

test("whatever was left out further up, what came since the host was asked last gets its own rows", () => {
  let state = 77;
  const random = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const screen = 6;
  let [closed, open] = [0, 0];
  for (let run = 0; run < 20_000; run++) {
    const empty = random(3) === 0 ? 2 : 6;
    // Only empty rows stand at more than one place, so that all others can be
    // told from one another below.
    const truth = Array.from({ length: 60 + random(90) }, (_, i) => (random(empty) === 0 ? "" : `row ${i}`));
    /** The first row of the screen when the host was asked last. */
    const asked = 5 + random(truth.length - 20);
    const rows: string[] = [];
    const gaps: Gap[] = [];
    let since = { row: 0, place: 0 };
    for (let at = 0, piece = 1 + random(25); at < truth.length; at++) {
      if (at === asked) since = { row: rows.length, place: asked };
      // Rows that went here alone, and one of the app's own.
      if (at < asked && random(12) === 0) continue;
      if (at < asked && random(30) === 0) rows.push("Reconnected");
      // Also below it, once in a while, and nobody has noted that.
      if (at > asked && run % 4 === 0 && random(40) === 0) continue;
      rows.push(truth[at]);
      if (--piece > 0) continue;
      piece = 1 + random(25);
      const missing = 1 + random(20);
      if (at < asked && at + missing >= asked) continue;
      if (at + 1 + missing > truth.length - screen) piece = Infinity;
      else {
        gaps.push({ from: rows.length, to: rows.length });
        at += missing;
      }
    }
    if (rows.length < screen || gaps.length === 0) continue;
    const kept: Kept = { rows: truth, whole: true };
    const plan = planFill({ rows, gaps, screen, most: 10_000, since }, kept);
    if (plan.moved) continue;
    const all = filled(rows, gaps, kept, plan);
    for (const [gap, { from, to }] of gaps.entries()) {
      if (from > since.row) plan.closed.includes(gap) ? closed++ : open++;
      if (!plan.closed.includes(gap)) continue;
      // From the row with text above the place to the one below it.
      let [up, down] = [from - 1, to];
      while (rows[up] === "") up -= 1;
      while (rows[down] === "") down += 1;
      if (up < 0 || down >= rows.length) continue;
      if (gaps.some((other, i) => !plan.closed.includes(i) && other.to > up && other.to <= down)) continue;
      const text = all.slice(all.lastIndexOf(rows[up], all.indexOf(rows[down])), all.indexOf(rows[down]) + 1);
      const right = truth.slice(truth.indexOf(rows[up]), truth.indexOf(rows[down]) + 1);
      assert.deepEqual(text, right, `run ${run}, gap ${gap}`);
    }
  }
  assert.ok(closed > 4 * open, `${closed} places closed, ${open} left open`);
});

test("whatever comes before and after both were emptied, only what stood there is put in", () => {
  let state = 1_812;
  const random = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const screen = 6;
  let [emptied, closed, open] = [0, 0, 0];
  for (let run = 0; run < 20_000; run++) {
    const texts = [2, 3, 1000, 1000][random(4)];
    const truth = Array.from({ length: 30 + random(90) }, () => (random(6) === 0 ? "" : `t${random(texts)} and more`));
    /** tmux has nothing of what came before this one. */
    const start = random(Math.min(20, truth.length - screen));
    const rows: string[] = [];
    const is: number[] = [];
    const gaps: Gap[] = [];
    for (let at = 0; at < truth.length; ) {
      for (let count = 1 + random(25); count > 0 && at < truth.length; count--, at++) {
        rows.push(truth[at]);
        is.push(at);
      }
      const missing = random(3) === 0 ? 0 : random(12);
      if (at + missing > truth.length - screen) {
        for (; at < truth.length; at++) {
          rows.push(truth[at]);
          is.push(at);
        }
        break;
      }
      gaps.push({ from: rows.length, to: rows.length });
      at += missing;
    }
    if (rows.length < screen || gaps.length === 0) continue;
    const kept: Kept = { rows: truth.slice(start), whole: true };
    const plan = planFill({ rows, gaps, screen, most: 1000, wiped: true }, kept);
    assert.equal(plan.moved, false);
    assert.equal(new Set(plan.closed).size, plan.closed.length);
    // Between two places that stay open, the text from the first row that was
    // put in is one that tmux has had, in one piece.
    const text = (some: readonly string[]): string => some.map((row) => `${row}\n`).join("");
    const told = `\n${text(kept.rows)}`;
    let piece: string[] = [];
    let isPut = false;
    let from = 0;
    const ends = (): void => {
      if (isPut) assert.ok(told.includes(`\n${text(piece)}`), `run ${run}`);
      [piece, isPut] = [[], false];
    };
    for (const [gap, { to }] of [...gaps, { from: rows.length, to: rows.length }].entries()) {
      if (isPut) piece.push(...rows.slice(from, to));
      from = to;
      if (gap === gaps.length || !plan.closed.includes(gap)) {
        ends();
        open += gap === gaps.length ? 0 : 1;
        continue;
      }
      closed += 1;
      const fill = plan.fills.find((one) => one.gap === gap);
      if (fill) piece.push(...kept.rows.slice(fill.from, fill.to));
      isPut ||= fill !== undefined;
      if (is[to - 1] < start && is[to] >= start) emptied += 1;
    }
    if (plan.closed.length < gaps.length) continue;
    assert.deepEqual(filled(rows, gaps, kept, plan).slice(-kept.rows.length), kept.rows, `run ${run}`);
  }
  assert.ok(emptied > 1_000 && closed > 25_000, JSON.stringify({ emptied, closed, open }));
});
