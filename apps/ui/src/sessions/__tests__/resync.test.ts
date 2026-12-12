// What becomes of an old screen when the new one is there (../resync.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type ResyncInput,
  type Screen,
  dividerText,
  filledRows,
  missedLines,
  planResync,
  scrolledBy,
} from "../resync";

/** A screen of `height` rows with these, and the cursor behind the last one. */
function screen(rows: string[], height = 8): Screen {
  const all = [...rows, ...Array<string>(height - rows.length).fill("")];
  return { rows: all, cursor: { row: rows.length - 1, col: rows[rows.length - 1].length } };
}

const lines = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

function plan(input: Partial<ResyncInput> & Pick<ResyncInput, "before" | "now">) {
  return planResync({
    was: "running",
    is: "running",
    newShell: false,
    resized: false,
    mark: null,
    ...input,
  });
}

test("a screen is the old one moved up only where every row of it says so", () => {
  const before = screen([...lines(1, 7), ""]);
  assert.equal(scrolledBy(before, before), 0);
  assert.equal(scrolledBy(before, screen([...lines(4, 10), ""])), 3);
  assert.equal(scrolledBy(before, screen([...lines(30, 36), ""])), null);
  const changed = screen([...lines(4, 10), ""]);
  assert.equal(scrolledBy(before, { ...changed, rows: ["line 4", "other", ...changed.rows.slice(2)] }), null);
  // Two rows are left of the old screen: that can be a coincidence.
  assert.equal(scrolledBy(before, screen([...lines(6, 12), ""])), null);
  assert.equal(scrolledBy(before, screen([...lines(4, 10), ""], 9)), null, "another height");
});

test("the same command over and over can have moved by any number of rows", () => {
  const again = ["% make", "ok", "% make", "ok", "% make", "ok", "% "];
  const now = ["% make", "ok", "% make", "ok", "% make", "failed", "% "];
  assert.equal(scrolledBy(screen(again), screen(now)), null);
  // Told apart by what comes before: the rows of one place are there once.
  const once = ["a", "b", "c", "% make", "ok", "% make", "ok", "% "];
  assert.equal(scrolledBy(screen(once), screen(["b", "c", "% make", "ok", "% make", "ok", "% x", "y"])), 1);
});

test("a short screen goes on from its prompt", () => {
  assert.equal(scrolledBy(screen(["% "]), screen(["% ls", "a", "% "])), 0);
  assert.equal(scrolledBy(screen(["% "]), screen(["$ ls", "a", "$ "])), null);
});

test("in doubt the old screen goes to the scrollback as a whole", () => {
  const before = screen([...lines(1, 4), ""]);
  const doubtful = plan({ before, now: screen(lines(50, 57)) });
  assert.deepEqual(doubtful, { scroll: 4, divider: "missed", end: null, next: null });
  assert.equal(filledRows(before), 4);
  assert.equal(filledRows(screen(["a", "% "])), 2);
  assert.equal(plan({ before, now: before, resized: true }).divider, "missed");
  assert.equal(plan({ before, now: screen(lines(1, 5)), is: "tui" }).divider, "missed");
});

test("a screen that looks just the same is the same one", () => {
  const same = { divider: null, scroll: 0, end: null, next: null };
  // Right below its command, and nothing printed yet.
  const silent = screen(["% sleep 60", ""]);
  assert.deepEqual(plan({ before: silent, now: silent }), same);
  // A program that nobody knew to be a full-screen one.
  const picture = screen([...lines(1, 7), ":"]);
  assert.deepEqual(plan({ before: picture, now: picture, is: "tui" }), same);
  const moved = { ...picture, cursor: { row: 2, col: 0 } };
  assert.equal(plan({ before: picture, now: moved, is: "tui" }).divider, "missed");
});

test("a command that prints one row over and over may have printed more of it", () => {
  const full = screen([...Array<string>(7).fill("retrying"), ""]);
  assert.equal(plan({ before: full, now: full }).divider, "missed");
  // As long as it has not filled the screen, nothing can have left it.
  const part = screen(["retrying", "retrying", "retrying", ""]);
  assert.equal(plan({ before: part, now: part }).divider, null);
  // A shell that waits prints nothing.
  const prompts = screen(Array<string>(8).fill("% "));
  assert.equal(plan({ before: prompts, now: prompts, was: "prompt", is: "prompt" }).divider, null);
});

test("a sign that tmux draws in another width than it printed it is the same one", () => {
  // As tmux 3.7 sends them: first while a program prints, then for a new client.
  const printed = ["% check", "\u26a0\ufe0f  two warnings \u2764\ufe0f  end", "\u{1f44d} skin"];
  const drawn = ["% check", "\u26a0\ufe0f two warnings \u2764\ufe0f end", "\u{1f44d}\u{1f3fd} skin"];
  const before = screen([...printed, "% "]);
  assert.equal(plan({ before, now: screen([...drawn, "% "]) }).divider, null);
  assert.equal(plan({ before, now: screen([...drawn.slice(1), "a", "% "]) }).divider, "missed");
  const other = [drawn[0], drawn[1].replace("two", "ten"), drawn[2]];
  assert.equal(plan({ before, now: screen([...other, "% "]) }).divider, "missed");
  const kept = [...drawn, ...lines(1, 20), "% "];
  assert.deepEqual(missedLines(kept, before, screen([...lines(14, 20), "% "])), {
    lines: lines(1, 13),
    whole: true,
  });
});

test("a command whose end nobody saw ends where the screens meet, or at the new prompt", () => {
  const before = screen([...lines(1, 7), ""]);
  const moved = screen([...lines(3, 9), "% "]);
  assert.deepEqual(plan({ before, now: moved, is: "prompt" }), {
    scroll: 2,
    divider: null,
    end: { at: "cursor" },
    next: "prompt",
  });
  assert.deepEqual(plan({ before, now: screen([...lines(90, 96), "% "]), is: "prompt" }), {
    scroll: 7,
    divider: "missed",
    end: { at: "above" },
    next: "prompt",
  });
  // The shell says it itself, later.
  assert.equal(plan({ before, now: moved, is: "prompt", mark: "commandEnd" }).end, null);
  // Nobody knows: the command goes on.
  assert.equal(plan({ before, now: moved, is: "unknown" }).end, null);
});

test("a prompt that is not the one at the cursor any more is over on its row", () => {
  const before = screen(["a", "b", "c", "% "]);
  const now = screen(["a", "b", "c", "% make", "ok", "% "]);
  const prompt = { was: "prompt", is: "prompt" } as const;
  assert.deepEqual(plan({ before, now, ...prompt }), {
    scroll: 0,
    divider: null,
    end: { at: "row", row: 4 },
    next: "prompt",
  });
  assert.deepEqual(plan({ before, now: before, ...prompt }).end, null);
  const runs = plan({ before, now: screen(["a", "b", "c", "% make", ""]), was: "prompt" });
  assert.deepEqual([runs.end, runs.next], [{ at: "row", row: 4 }, "running"]);
});

test("a full-screen program draws over its own screen", () => {
  const before = screen(["~", "~", "[No Name]"]);
  const tui = { was: "tui", is: "tui", before, now: screen(lines(1, 8)) } as const;
  assert.deepEqual(plan(tui), { scroll: 0, divider: null, end: null, next: null });
  const short = plan({ ...tui, is: "prompt", now: screen(["% vi", "% "]) });
  assert.deepEqual([short.divider, short.end, short.next], [null, { at: "cursor" }, "prompt"]);
  assert.equal(plan({ ...tui, is: "prompt" }).divider, "missed", "what was above is not there");
});

test("another shell begins below the old screen, whatever it shows", () => {
  const same = screen(["% "]);
  const anew = plan({ before: same, now: same, was: "prompt", is: "prompt", newShell: true });
  assert.deepEqual(anew, { scroll: 1, divider: "newShell", end: { at: "above" }, next: null });
});

test("a shell that nobody draws a screen for begins below the rows that were there", () => {
  const plain = (rows: string[]) => {
    const before = screen(rows);
    return plan({ before, now: screen(["% "]), was: "prompt", is: "unknown", newShell: true, undrawn: true });
  };
  const short = { scroll: 0, divider: "noTmux", row: 4, end: { at: "row", row: 4 }, next: null };
  assert.deepEqual(plain(["% make", "ok", "% ls", "a"]), short);
  // The line and the prompt below it need two rows of the eight.
  for (const [filled, scroll, row] of [[6, 0, 6], [7, 1, 6], [8, 2, 6]]) {
    assert.deepEqual(plain(lines(1, filled)), { ...short, scroll, row, end: { at: "row", row } });
  }
  const tiny = { rows: ["% "], cursor: { row: 0, col: 2 } };
  const one = plan({ before: tiny, now: tiny, newShell: true, undrawn: true });
  assert.ok(one.row === 0 && one.scroll >= 1, "a terminal of one row");
});

test("the line between two screens takes one row, however narrow it is", () => {
  const at = new Date(2026, 0, 2, 14, 2);
  for (const kind of ["missed", "newShell", "noTmux"] as const) {
    for (let cols = 2; cols < 120; cols++) {
      const text = dividerText(kind, { cols, at });
      assert.ok(text.length < cols && text.length > 0, `${kind} in ${cols} columns: ${text}`);
    }
  }
  assert.match(dividerText("missed", { cols: 80, at }), /^Reconnected .*2.* Output may be missing here\.$/);
  assert.match(dividerText("newShell", { cols: 100, at }), /gone from the host\. This is a new shell\.$/);
  assert.match(dividerText("noTmux", { cols: 100, at }), /^Reconnected .* new shell: without tmux the host keeps no session\.$/);
});

test("what was missed is what the host has kept between the two screens", () => {
  const before = screen([...lines(1, 7), ""]);
  const now = screen([...lines(50, 56), "% "]);
  const kept = [...lines(-5, 56), "% "];
  assert.deepEqual(missedLines(kept, before, now), { lines: lines(8, 49), whole: true });
  // The user has gone on meanwhile.
  assert.deepEqual(missedLines([...kept, "ls", "a", "% "], before, now).lines, lines(8, 49));
  // The old screen has left the history.
  const late = missedLines([...lines(20, 56), "% "], before, now);
  assert.deepEqual(late, { lines: lines(20, 49), whole: false });
  // Nothing came in between.
  const next = screen([...lines(8, 14), "% "]);
  assert.deepEqual(missedLines([...lines(1, 14), "% "], before, next), { lines: [], whole: true });
});
