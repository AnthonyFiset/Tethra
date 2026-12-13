// Judges what scripts/replay/page.js saw.
//
// A check takes the scenario and the page's report and returns the reasons it
// failed (none: it passed). A check that had nothing to look at fails: no
// check passes by not looking.
//
// The reference for "where the prompts are" is `prompts` in each look: the
// buffer lines at which the page's own handler saw the shell's marks, so the
// overlay is compared with the recording, not with the block model's opinion.
//
// While a prompt waits the box shows its line, and the terminal shows nothing
// of it: all its rows are quiet, and the last row above them that says
// something stands next to the box. "place" asks that of every scenario.
//
// A prompt's region is the rows from its start mark to the row above its
// "command started" mark: the prompt and the command typed at it, however
// many rows they take. For the prompt being typed at, it ends at the cursor.
//
// Limit: a terminal multiplexer repaints rows in place, so a mark can be left
// on a row that now shows something else. A prompt whose first row a later
// prompt has taken is dropped; any other repaint needs "screen-text", which
// can also name every command header of a look with the rows it stands on.

import { RIG_HOME } from "./scrub.mjs";

const text = (value) => JSON.stringify(value);
// Bytes as a person reads them: as UTF-8 where they are that, else one by one.
const decode = (b64) => {
  const bytes = Buffer.from(b64 ?? "", "base64");
  const read = bytes.toString("utf8");
  return Buffer.from(read, "utf8").equals(bytes) ? read : bytes.toString("latin1");
};

const looks = (report, kinds) => report.snaps.filter((look) => kinds.includes(look.kind));
const lastLook = (report) => report.snaps[report.snaps.length - 1];

/**
 * Whether the recorded shell signed its marks. Any program can print a mark,
 * so one that is not signed proves nothing: the UI then puts nothing over the
 * rows it names and does not say which command ran there. It shows beside the
 * rows how each command ended. The checks on block chrome ask that of such a
 * recording; made again with hooks that sign, the same scenario is asked for
 * headers.
 */
const signed = (scenario) =>
  Boolean(scenario.markKey) && scenario.steps.some((step) => decode(step.out).includes(`;k=${scenario.markKey}`));

const visibleRow = (look, line) => {
  if (line === null || line === undefined) return null;
  const row = line - look.state.viewportY;
  return row >= 0 && row < look.state.rows ? row : null;
};

/**
 * The prompts of the recording that still have their place in the terminal,
 * oldest first. `order` is the prompt's place among the prompts that ran a
 * command (its index in "expect.commands"), `idle` marks the prompt that is
 * being typed at, `first` and `last` are the buffer lines of its region.
 */
function livePrompts(look) {
  const live = [];
  let order = 0;
  look.prompts.forEach((prompt, index) => {
    const mine = prompt.ran ? order++ : null;
    if (prompt.a === null) return;
    if (look.prompts.slice(index + 1).some((later) => later.a === prompt.a)) return;
    const idle = index === look.prompts.length - 1 && !prompt.ran;
    const promptEnd = prompt.b ?? prompt.a;
    let last = promptEnd;
    if (prompt.c !== null) last = Math.max(promptEnd, prompt.c - 1);
    else if (idle) last = Math.max(promptEnd, look.state.baseY + look.state.cursorY);
    live.push({ prompt, order: mine, idle, first: prompt.a, last });
  });
  return live;
}

/** The buffer lines from `first` to `last` that are on screen, as rows. */
function rowsOf(look, first, last) {
  const rows = [];
  for (let line = first; line <= last; line += 1) {
    const row = visibleRow(look, line);
    if (row !== null) rows.push(row);
  }
  return rows;
}

/** The rows on screen that the region of one live prompt occupies. */
const regionRows = (look, entry) => rowsOf(look, entry.first, entry.last);

/**
 * The line on which the prompt ends and the command begins. A prompt of two
 * rows has rows of its own above it (a directory, a branch): those stay
 * readable, and the block's header stands on the rows from here on.
 */
const typedLine = (entry) => Math.max(entry.first, entry.prompt.b ?? entry.first);

const typedRows = (look, entry) => rowsOf(look, typedLine(entry), entry.last);

const headRows = (look, entry) => rowsOf(look, entry.first, typedLine(entry) - 1);

const shownText = (look, row) => look.state.screen[row] ?? "";

const covers = (element, row) => element.shown && element.rows[0] <= row && row <= element.rows[1];

// What lets the terminal's own text through hides none of it. The box that
// groups one block's chrome is see-through and lies over the same rows.
const hides = (element, row) => covers(element, row) && element.alpha >= 0.95;

// An engine that saves power paints 30 times a second instead of 60. Headless
// Chrome on the CI Mac paints nearer 20, and a 300 ms slice of that rate falls
// under 6 frames often enough to fail a page that is being painted. The count
// is a full second. Eight frames in that second is a clock that is running. A
// hidden or starved page gets none or a few.
const MIN_FRAMES = 8;

function freshFrames(_scenario, report) {
  const env = report.env ?? {};
  const reasons = [];
  if (env.visibleAtStart !== "visible" || env.visibleAtEnd !== "visible") {
    reasons.push(`the page was not visible (start ${text(env.visibleAtStart)}, end ${text(env.visibleAtEnd)})`);
  }
  if (!(env.framesAtStart >= MIN_FRAMES) || !(env.framesAtEnd >= MIN_FRAMES)) {
    reasons.push(
      `the page was not being painted: ${env.framesAtStart} and ${env.framesAtEnd} frames in 1000 ms, at least ${MIN_FRAMES} needed`,
    );
  }
  return reasons;
}

function boxMirror(scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const record of report.steps) {
    const step = scenario.steps[record.step];
    if (!(step.key || step.paste) || typeof step.box !== "string") continue;
    judged += 1;
    if (record.noBox) reasons.push(`step ${record.step} (${step.label}): there was no input box to type into`);
    else if (!record.boxOk) {
      reasons.push(`step ${record.step} (${step.label}): the input box shows ${text(record.box)}, typed ${text(step.box)}`);
    }
  }
  // The box may show a key before the shell has answered it. At a named look it
  // has come to rest, and what it reads from the terminal says the same.
  for (const look of looks(report, ["snap"])) {
    const want = scenario.steps[look.step]?.box;
    if (typeof want !== "string" || look.state.alternate || !look.box.present) continue;
    if (look.box.value !== want) reasons.push(`${look.label}: the input box came to rest on ${text(look.box.value)}, typed ${text(want)}`);
    const { mirror } = look.state;
    // What may be a command of the app is in the box alone.
    if (typeof mirror === "string" && !scenario.steps[look.step].local && mirror !== want) reasons.push(`${look.label}: the line read from the terminal is ${text(mirror)}, typed ${text(want)}`);
  }
  if (judged === 0) reasons.push("no key step says what the input box must show");
  return reasons.slice(0, 4);
}

// What a terminal tells a program without a key: the answers to its questions
// (attributes, status, cursor place, modes, settings, version, size, colours)
// and changes of focus. An answer that hands over the clipboard is not one.
const TERMINAL_REPORT = /^(?:\x1b\[[?>=]?[\d;]*\$?[cnRtyIO]|\x1bP[^\x1b]*\x1b\\|\x1b\](?:4|1\d);[^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** What the UI did to the session by itself: what it sent to the shell while no
 * key was pressed, and what it wrote into the terminal. */
function unaskedInput(report) {
  return [
    ...[...new Set(report.stray)]
      .filter((sent) => !TERMINAL_REPORT.test(sent))
      .map((sent) => `the UI sent ${text(sent)} to the shell with no key pressed`),
    ...[...new Set(report.drawn)].map((drawn) => `the UI wrote ${text(drawn)} into the terminal, which the shell did not print`),
  ];
}

function keysSent(scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const record of report.steps) {
    const step = scenario.steps[record.step];
    if (!(step.key || step.paste) || step.local || record.noBox) continue;
    judged += 1;
    if (record.sent !== step.sent) {
      reasons.push(
        `step ${record.step} (${step.label}): the UI sent ${text(decode(record.sent))} to the shell, the recording was made with ${text(decode(step.sent))}`,
      );
    }
  }
  if (judged === 0) reasons.push("no key step reached the input box");
  return [...reasons, ...unaskedInput(report)].slice(0, 4);
}

function pasteAsks(scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const record of report.steps) {
    const step = scenario.steps[record.step];
    if (!step.paste) continue;
    judged += 1;
    const where = `step ${record.step} (${step.label})`;
    if (Boolean(record.asked) !== step.asks) {
      reasons.push(`${where}: the app ${record.asked ? `asked ${text(record.question)}` : "did not ask"} before it pasted, it ${step.asks ? "has to" : "need not"}`);
    } else if (record.asked) {
      if (record.sentUnasked !== "") reasons.push(`${where}: ${text(decode(record.sentUnasked))} went to the shell before the question was answered`);
      for (const line of step.paste.split("\n").filter((each) => each.trim() !== "")) {
        if (!record.question.includes(line.trim())) reasons.push(`${where}: the question does not show the line ${text(line)}`);
      }
    }
  }
  if (judged === 0) reasons.push("the scenario pastes nothing");
  return reasons.slice(0, 4);
}

// The longest a key may take from the moment it is pressed until it is sent,
// while a program prints as fast as the page can take it. Above a quarter of a
// second a person notices.
const ANSWER_MS = 250;

function answersKeys(scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const record of report.steps) {
    const step = scenario.steps[record.step];
    if (!step.flood) continue;
    const answers = record.answers ?? [];
    judged += answers.length;
    const slowest = Math.max(0, ...answers.map((answer) => answer.ms));
    if (slowest > ANSWER_MS) reasons.push(`step ${record.step} (${step.label}): a key took ${slowest} ms to reach the shell, ${ANSWER_MS} ms is the limit`);
    const lost = answers.filter((answer) => decode(answer.sent) !== "\x03");
    if (lost.length > 0) reasons.push(`step ${record.step} (${step.label}): ${lost.length} of ${answers.length} presses of Ctrl+C sent ${text(decode(lost[0].sent))}`);
  }
  if (judged === 0) reasons.push("no key was pressed during a flood of output");
  return reasons;
}

function slashCommands(scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const record of report.steps) {
    const step = scenario.steps[record.step];
    if (!step.local) continue;
    judged += 1;
    if (record.noBox) reasons.push(`step ${record.step} (${step.label}): there was no input box to type into`);
    else if (record.sent !== "") {
      reasons.push(`step ${record.step} (${step.label}): ${text(decode(record.sent))} went to the shell, nothing may`);
    }
  }
  if (judged === 0) reasons.push("the scenario types nothing that must stay in the input box");
  return [...reasons, ...unaskedInput(report)].slice(0, 4);
}

/** The rule for every row of a session whose marks are not signed. */
function nothingReplaced(report) {
  const reasons = [];
  let judged = 0;
  for (const look of report.snaps) {
    if (look.state.alternate) continue;
    judged += 1;
    for (const element of [...look.headers, ...look.blanks, ...look.groups]) {
      if (element.shown) reasons.push(`${look.label}: rows ${element.rows.join("-")} are replaced on the word of marks that are not signed`);
    }
  }
  if (judged === 0) reasons.push("no look was taken at the normal screen");
  return [...new Set(reasons)].slice(0, 4);
}

function noRawPrompt(scenario, report) {
  if (!signed(scenario)) return nothingReplaced(report);
  const reasons = [];
  let judged = 0;
  for (const look of report.snaps) {
    if (look.state.alternate) continue;
    const elements = [...look.headers, ...look.blanks, ...look.groups];
    for (const entry of livePrompts(look)) {
      if (!entry.prompt.ended && !entry.idle) continue;
      for (const row of typedRows(look, entry)) {
        const shown = shownText(look, row);
        if (shown.trim() === "") continue;
        judged += 1;
        if (!elements.some((element) => hides(element, row))) {
          const thin = elements.some((element) => covers(element, row)) ? " by anything opaque" : "";
          reasons.push(`${look.label}: prompt row ${row} is not covered${thin}: ${text(shown)}`);
        }
      }
    }
  }
  if (judged === 0) reasons.push("no prompt row was on screen at any look");
  return [...new Set(reasons)].slice(0, 4);
}

function noOutputCover(scenario, report) {
  if (!signed(scenario)) return nothingReplaced(report);
  const reasons = [];
  let judged = 0;
  for (const look of report.snaps) {
    if (look.state.alternate) continue;
    const allowed = new Set(
      livePrompts(look).flatMap((entry) => (entry.idle ? regionRows(look, entry) : typedRows(look, entry))),
    );
    const heads = new Set(livePrompts(look).flatMap((entry) => headRows(look, entry)));
    for (const element of [...look.headers, ...look.blanks]) {
      if (!element.shown || element.alpha < 0.5) continue;
      for (let row = Math.max(0, element.rows[0]); row <= Math.min(look.state.rows - 1, element.rows[1]); row += 1) {
        judged += 1;
        const shown = shownText(look, row);
        if (allowed.has(row) || shown.trim() === "") continue;
        const what = heads.has(row) ? "belongs to the prompt, above its command," : "is not a prompt row";
        reasons.push(`${look.label}: row ${row} ${what} but is covered: ${text(shown)}`);
      }
    }
  }
  if (judged === 0) reasons.push("no opaque cover was on screen at any look");
  return [...new Set(reasons)].slice(0, 4);
}

function cursorRow(scenario, report) {
  if (!signed(scenario)) return nothingReplaced(report);
  const reasons = [];
  let judged = 0;
  for (const look of report.snaps) {
    if (look.state.alternate) continue;
    const idle = livePrompts(look).find((entry) => entry.idle);
    if (!idle) continue;
    const rows = regionRows(look, idle);
    if (rows.length === 0) continue;
    judged += 1;
    for (const header of look.headers) {
      if (!header.shown || !rows.some((row) => covers(header, row))) continue;
      reasons.push(`${look.label}: a header (${text(header.label)}) is on the rows being typed on`);
    }
    const typed = rows[rows.length - 1];
    if (!look.blanks.some((blank) => hides(blank, typed))) {
      reasons.push(`${look.label}: the row being typed on (row ${typed}) is on show, and the box shows it as well`);
    }
  }
  if (judged === 0) reasons.push("no look was taken while a prompt was being typed at");
  return [...new Set(reasons)].slice(0, 4);
}

/** Padding of the terminal, below its last row. */
const PADDING = 8;

/**
 * Where the rows stand while a prompt waits and nothing is scrolled back: the
 * last row that says something is right above the box, however few there are.
 * Below a header that stays at the top they begin right under it, and the part
 * of a row that is left over is at the box. The terminal's own state cannot
 * show it, because the rows stay the same.
 */
function rowsPlace(scenario, report) {
  if (!signed(scenario)) return [];
  const reasons = [];
  for (const look of report.snaps) {
    const { state, place, cell } = look;
    if (state.alternate || state.viewportY !== state.baseY || !look.box.shown) continue;
    const idle = livePrompts(look).find((entry) => entry.idle);
    if (!idle || !look.blanks.some((blank) => hides(blank, visibleRow(look, idle.last)))) continue;
    let used = state.rows - 1;
    while (used >= 0 && (shownText(look, used).trim() === "" || look.blanks.some((blank) => hides(blank, used)))) used -= 1;
    if (used < 0) continue;
    const gap = place.below + (state.rows - 1 - used) * cell;
    const spare = place.pinned ? cell : 0;
    if (gap < PADDING - 1.5 || gap > PADDING + 1.5 + spare) {
      reasons.push(`${look.label}: the last row that says something (row ${used}) ends ${Math.round(gap)} px above the box, not ${PADDING}`);
    }
  }
  return [...new Set(reasons)].slice(0, 4);
}

function expectedBlocks(scenario) {
  return scenario.expect.blocks ?? scenario.expect.commands;
}

/**
 * Whether a header's label is the command's own. The whole text is; so is the
 * start of a long one that ends in an ellipsis, which is how the app shows a
 * text that does not fit (apps/ui/src/terminal/pure/displaySafe.ts). A label
 * that was cut although it is shorter than LABEL_ROOM is not.
 */
const LABEL_ROOM = 100;
// apps/ui/src/terminal/blockModel.ts
const NARROW_COLS = 40;
// Cells that a directory, a duration and the time may need beside a command.
const PLACE_COLS = 40;
const labels = (label, command) =>
  label === command || (label.endsWith("\u2026") && [...label].length >= LABEL_ROOM && command.startsWith(label.slice(0, -1)));

/**
 * Where each command of the recording ran, in the order they ran: the last
 * directory and branch the shell had reported by then. `null` for a directory
 * it did not report.
 */
function placesOf(scenario) {
  const places = [];
  let cwd = null;
  let branch = null;
  for (const { event } of scenario.events ?? []) {
    if (event.kind === "cwd") cwd = event.path;
    else if (event.kind === "branch") branch = event.name;
    else if (event.phase === "outputStart") places.push({ cwd, branch });
  }
  return places;
}

/** The directory as a header shows it: the recorded account's home as a tilde,
 * anybody else's written out, and of a long path the end. */
function showsPath(meta, cwd) {
  const shown = cwd === RIG_HOME || cwd.startsWith(`${RIG_HOME}/`) ? `~${cwd.slice(RIG_HOME.length)}` : cwd;
  if ([...shown].length <= 32) return meta.split(" ").includes(shown);
  return meta.includes("\u2026") && meta.includes(shown.slice(shown.lastIndexOf("/")));
}

function headersMatch(scenario, report) {
  const reasons = [];
  const look = lastLook(report);
  const places = placesOf(scenario);
  // A block whose rows were erased (clear) keeps no line; it is not counted.
  const kept = look.state.blocks
    .filter((block) => block.kind !== "active" && block.promptLine >= 0 && !block.startGone)
    .map((block) => block.commandText);
  const named = signed(scenario);
  const want = named ? expectedBlocks(scenario) : expectedBlocks(scenario).map(() => "");
  if (text(kept) !== text(want)) {
    reasons.push(`finished blocks with rows in the terminal are ${text(kept)}, expected ${text(want)}`);
  }

  const ran = look.prompts.filter((prompt) => prompt.ran);
  if (ran.length !== scenario.expect.commands.length) {
    reasons.push(`the scenario lists ${scenario.expect.commands.length} commands, the recording ran ${ran.length}`);
    return reasons;
  }
  if (!named) {
    const again = look.state.blocks.filter((block) => block.kind !== "active" && block.rerun);
    if (again.length > 0) reasons.push(`${again.length} commands can be run again, on the word of marks that are not signed`);
    return [...reasons, ...railsMatch(scenario, report)].slice(0, 4);
  }
  // The finished commands whose rows are on screen, top to bottom.
  const expected = [];
  for (const entry of livePrompts(look)) {
    if (!entry.prompt.ended) continue;
    const rows = regionRows(look, entry);
    if (rows.length === 0 || rows.every((row) => shownText(look, row).trim() === "")) continue;
    expected.push({
      rows,
      whole: visibleRow(look, entry.first) !== null && visibleRow(look, entry.last) !== null,
      // Where the prompt ends, when the shell says so (older hooks send that
      // mark before the prompt is drawn, on the prompt's first cell).
      commandRow: entry.prompt.b !== null && (entry.prompt.b > entry.prompt.a || entry.prompt.col > 0) ? visibleRow(look, entry.prompt.b) : null,
      label: scenario.expect.commands[entry.order],
      place: places[entry.order],
      // Whether the prompt says above the command where it ran, and can be read.
      headed: headRows(look, entry).some((row) => shownText(look, row).trim() !== ""),
      startless: entry.prompt.startless,
      state: entry.prompt.exit ? "failed" : "ok",
    });
  }
  const headers = look.headers
    .filter((header) => header.shown && (header.state === "ok" || header.state === "failed"))
    .sort((a, b) => a.rows[0] - b.rows[0]);
  const got = headers.map((header) => (header.label ?? "").trim());
  const wantLabels = expected.map((item) => item.label);
  if (got.length !== wantLabels.length || !got.every((label, index) => labels(label, wantLabels[index]))) {
    reasons.push(`headers on screen are ${text(got)}, the commands on screen are ${text(wantLabels)}`);
  } else {
    expected.forEach((item, index) => {
      const header = headers[index];
      const first = item.rows[0];
      const last = item.rows[item.rows.length - 1];
      if (item.whole && (header.rows[0] < first || header.rows[1] > last)) {
        reasons.push(`the header of ${text(item.label)} is on rows ${header.rows.join("-")}, its prompt and command are on rows ${first}-${last}`);
      } else if (item.commandRow !== null && !covers(header, item.commandRow)) {
        reasons.push(`the header of ${text(item.label)} is on rows ${header.rows.join("-")}, its command starts on row ${item.commandRow}`);
      }
      if (header.state !== item.state) {
        reasons.push(`the header of ${text(item.label)} shows ${header.state}, the command ${item.state === "failed" ? "failed" : "succeeded"}`);
      }
      // A terminal of few columns has no room for the place beside a command,
      // and a command that fills its row leaves none: then it is left out whole.
      const meta = header.meta ?? "";
      if (look.state.cols < NARROW_COLS) return;
      const free = look.state.cols - [...item.label.split("\n")[0]].length;
      if (free < PLACE_COLS && !/[~/]/.test(meta)) return;
      if (item.headed) {
        if (item.place?.cwd && showsPath(meta, item.place.cwd)) {
          reasons.push(`the header of ${text(item.label)} says ${text(meta)}, and the prompt above it says where the command ran`);
        }
        return;
      }
      if (!item.place?.cwd) reasons.push(`the recording does not say in which directory ${text(item.label)} ran`);
      else if (!showsPath(meta, item.place.cwd)) reasons.push(`the header of ${text(item.label)} says ${text(meta)}, the command ran in ${item.place.cwd}`);
      const branches = new Set((scenario.events ?? []).map(({ event }) => event.kind === "branch" && event.name).filter(Boolean));
      for (const branch of branches) {
        const says = meta.split(" ").includes(branch);
        // tmux knows the directory of a tab that has come back, and no branch.
        if (!says && item.startless) continue;
        if (says !== (item.place?.branch === branch)) {
          reasons.push(`the header of ${text(item.label)} says ${text(meta)}, the command ran ${item.place?.branch ? `on the branch ${item.place.branch}` : "outside a repository"}`);
        }
      }
    });
  }
  if (expected.length === 0 && want.length > 0) reasons.push("no finished command was on screen at the end");
  return reasons.slice(0, 4);
}

// Cells at the end of a command's first row that must be blank for its exit
// status to be written over them.
const TAG_CELLS = 12;

/**
 * The finished commands of a session whose marks are not signed: one rail each,
 * beside the command's own rows, in the state the command ended in, and for one
 * that failed its exit status in words where there is room.
 */
function railsMatch(scenario, report) {
  const reasons = [];
  const look = lastLook(report);
  const rails = (look.rails ?? []).filter((rail) => rail.shown).sort((a, b) => a.rows[0] - b.rows[0]);
  const expected = [];
  const live = livePrompts(look);
  live.forEach((entry, index) => {
    if (!entry.prompt.ended) return;
    const rows = regionRows(look, entry);
    if (rows.length === 0 || rows.every((row) => shownText(look, row).trim() === "")) return;
    const next = live[index + 1];
    expected.push({
      label: scenario.expect.commands[entry.order],
      rows,
      before: next ? visibleRow(look, next.first) : null,
      exit: entry.prompt.exit,
      state: entry.prompt.exit ? "failed" : "ok",
    });
  });
  if (rails.length !== expected.length) {
    return [`${rails.length} rails are on screen, ${text(expected.map((item) => item.label))} ran there`];
  }
  expected.forEach((item, index) => {
    const rail = rails[index];
    if (rail.rows[0] < item.rows[0] || rail.rows[0] > item.rows[item.rows.length - 1] || (item.before !== null && rail.rows[1] >= item.before)) {
      const end = item.before === null ? "" : `, the next prompt on row ${item.before}`;
      reasons.push(`the rail of ${text(item.label)} is on rows ${rail.rows.join("-")}, its prompt and command are on rows ${item.rows[0]}-${item.rows[item.rows.length - 1]}${end}`);
    }
    if (rail.state !== item.state) {
      reasons.push(`the rail of ${text(item.label)} shows ${rail.state}, the command ${item.state === "failed" ? "failed" : "succeeded"}`);
    }
    if (item.state !== "failed" || shownText(look, rail.rows[0]).length > look.state.cols - TAG_CELLS) return;
    const tag = (look.tags ?? []).find((candidate) => candidate.shown && covers(candidate, rail.rows[0]));
    if (tag?.label !== `exit ${item.exit}`) {
      reasons.push(`the exit status beside ${text(item.label)} reads ${text(tag?.label ?? null)}, the command ended with ${item.exit}`);
    }
  });
  if (expected.length === 0 && expectedBlocks(scenario).length > 0) reasons.push("no finished command was on screen at the end");
  return reasons;
}

function tuiOwnsScreen(_scenario, report) {
  const reasons = [];
  let judged = 0;
  for (const look of report.snaps) {
    if (!look.state.alternate) continue;
    judged += 1;
    const count = (list) => list.filter((element) => element.shown).length;
    const chrome = { headers: count(look.headers), blanks: count(look.blanks), groups: count(look.groups) };
    if (chrome.headers + chrome.blanks + chrome.groups > 0) {
      reasons.push(`${look.label}: block chrome over a full-screen program: ${text(chrome)}`);
    }
    if (count(look.rails ?? []) > 0) reasons.push(`${look.label}: ${count(look.rails)} rails beside a full-screen program`);
    if (look.box.present && look.box.shown) reasons.push(`${look.label}: the input box is shown over a full-screen program`);
  }
  if (judged === 0) reasons.push("no look was taken while a full-screen program owned the screen");
  return reasons.slice(0, 4);
}

function audit(report, kinds) {
  const reasons = [];
  const judged = looks(report, kinds);
  let seen = 0;
  for (const look of judged) {
    const pending = look.state.model?.pending;
    if (typeof pending === "number" && pending !== 0) {
      reasons.push(`${look.label}: ${pending} block phases were still queued`);
    }
    // A block whose prompt has left the scrollback has no place to compare.
    const finished = look.state.blocks.filter((block) => block.kind !== "active" && block.promptLine >= 0 && !block.startGone);
    // The prompt of a tab that has come back was drawn by tmux, which keeps the
    // shell's marks to itself: what ran there begins where its output does.
    const live = livePrompts(look);
    for (const prompt of look.prompts) {
      if (prompt.a === null && prompt.c !== null) live.push({ prompt, idle: false, first: prompt.c, last: prompt.c });
    }
    seen += finished.length + live.length;
    let previous = -1;
    for (const block of finished) {
      if (block.promptLine <= previous) {
        reasons.push(`${look.label}: block ${text(block.commandText)} starts on line ${block.promptLine}, not below the block before it`);
      }
      if (block.endLine < block.promptLine) {
        reasons.push(`${look.label}: block ${text(block.commandText)} ends above its start`);
      }
      previous = block.promptLine;
      const home = live.find((entry) => entry.first <= block.promptLine && block.promptLine <= entry.last);
      if (!home) {
        reasons.push(`${look.label}: block ${text(block.commandText)} starts on line ${block.promptLine}, where the recording has no prompt`);
      } else if (!home.prompt.ended) {
        reasons.push(`${look.label}: block ${text(block.commandText)} is finished, its command in the recording is not`);
      }
    }
    for (const entry of live) {
      if (!entry.prompt.ended) continue;
      if (!finished.some((block) => entry.first <= block.promptLine && block.promptLine <= entry.last)) {
        reasons.push(`${look.label}: the command on line ${entry.first} ended in the recording and has no finished block`);
      }
    }
    const last = look.prompts[look.prompts.length - 1];
    const running = Boolean(last && last.ran && !last.ended);
    // After a tab has come back, the model has only the host's word for it until
    // the shell sends its next mark, and draws no block.
    const seeded = ["running", "tui"].includes(look.state.model?.seed?.state);
    const says = look.state.running || seeded;
    if (says !== running) {
      reasons.push(`${look.label}: the block model says a command is ${says ? "" : "not "}running, the recording says it is ${running ? "" : "not "}`);
    }
  }
  if (judged.length === 0) reasons.push("no look was taken");
  else if (seen === 0) reasons.push("no look shows a prompt of the recording or a block of the model");
  return reasons.slice(0, 4);
}

/**
 * What is wrong with one item of "expect.screen", or null. An item says which
 * look it is about and what must be, or must not be, on the screen there.
 */
export function screenItemProblem(item) {
  const strange = Object.keys(item ?? {}).filter((field) => !["snap", "row", "text", "includes", "excludes", "nowhere", "headers", "counts", "commands"].includes(field));
  if (strange.length > 0) return `${text(item)}: unknown field ${strange.map(text).join(", ")}`;
  if (typeof item?.snap !== "string") return `${text(item)}: "snap" must name a look`;
  if ("row" in item !== "text" in item) return `${text(item)}: "row" and "text" belong together`;
  if ("row" in item && !(Number.isInteger(item.row) && typeof item.text === "string")) {
    return `${text(item)}: "row" must be a whole number and "text" a string`;
  }
  for (const field of ["includes", "excludes", "nowhere"]) {
    if (field in item && !(typeof item[field] === "string" && item[field] !== "")) return `${text(item)}: "${field}" must be a text`;
  }
  const header = ([first, last, label]) => Number.isInteger(first) && Number.isInteger(last) && typeof label === "string" && label !== "";
  if ("headers" in item && !(Array.isArray(item.headers) && item.headers.every((one) => Array.isArray(one) && one.length === 3 && header(one)))) {
    return `${text(item)}: "headers" must list [first row, last row, command]`;
  }
  if ("counts" in item) {
    const [first, last, line] = Array.isArray(item.counts) ? item.counts : [];
    if (!(Number.isInteger(first) && Number.isInteger(last) && first <= last && typeof line === "string" && line.includes("#"))) {
      return `${text(item)}: "counts" must be [first number, last number, a row with # for the number]`;
    }
  }
  const command = ([label, last]) => typeof label === "string" && label !== "" && (last === null || typeof last === "string");
  if ("commands" in item && !(Array.isArray(item.commands) && item.commands.every((one) => Array.isArray(one) && one.length === 2 && command(one)))) {
    return `${text(item)}: "commands" must list [command, the last row of its output or null]`;
  }
  if (!["row", "includes", "excludes", "nowhere", "headers", "counts", "commands"].some((field) => field in item)) return `${text(item)}: asks nothing of the screen`;
  return null;
}

function screenText(scenario, report) {
  const reasons = [];
  const wanted = scenario.expect.screen ?? [];
  for (const item of wanted) {
    const problem = screenItemProblem(item);
    if (problem) {
      reasons.push(`"expect.screen" item ${problem}`);
      continue;
    }
    const look = report.snaps.find((candidate) => candidate.label === item.snap);
    if (!look) {
      reasons.push(`no look named ${text(item.snap)}`);
      continue;
    }
    const screen = look.state.screen;
    if ("row" in item && screen[item.row] !== item.text) {
      reasons.push(`${look.label}: row ${item.row} is ${text(screen[item.row])}, expected ${text(item.text)}`);
    }
    if ("includes" in item && !screen.some((row) => row.includes(item.includes))) {
      reasons.push(`${look.label}: no row holds ${text(item.includes)}`);
    }
    if ("headers" in item) {
      const drawn = look.headers.filter((header) => header.shown && header.alpha >= 0.95 && (header.label ?? "") !== "");
      const found = text(drawn.map((header) => [...header.rows, header.label]));
      if (found !== text(item.headers)) reasons.push(`${look.label}: the headers are ${found}, expected ${text(item.headers)}`);
    }
    if ("commands" in item) {
      // In the whole terminal: those that have rows, from the one that says the
      // command down to where its output ends.
      const rows = look.all ?? [];
      const found = look.state.blocks
        .filter((block) => block.kind !== "active" && block.promptLine >= 0 && !block.startGone)
        .map(({ commandText, promptLine, endLine }) => {
          if (!(rows[promptLine] ?? "").endsWith(commandText)) return [commandText, `it stands on ${text(rows[promptLine])}`];
          return [commandText, endLine > promptLine ? (rows[endLine] ?? "").trimEnd() : null];
        });
      if (text(found) !== text(item.commands)) reasons.push(`${look.label}: the commands are ${text(found)}, expected ${text(item.commands)}`);
    }
    if ("counts" in item) {
      // In the whole terminal: each of them once, one directly below the other.
      const [first, last, line] = item.counts;
      const rows = look.all ?? [];
      const start = rows.indexOf(line.replace("#", first));
      for (let number = first; number <= last; number += 1) {
        const wanted = line.replace("#", number);
        const seen = rows[start + number - first];
        if (start >= 0 && seen === wanted && rows.indexOf(wanted) === rows.lastIndexOf(wanted)) continue;
        reasons.push(`${look.label}: ${start < 0 || seen === wanted ? `the row ${text(wanted)} is not there once` : `${text(seen)} stands where ${text(wanted)} has to`}`);
        break;
      }
    }
    if ("excludes" in item) {
      const row = screen.findIndex((candidate) => candidate.includes(item.excludes));
      if (row >= 0) reasons.push(`${look.label}: row ${row} holds ${text(item.excludes)}: ${text(screen[row])}`);
    }
    if ("nowhere" in item) {
      const holds = (look.all ?? []).filter((candidate) => candidate.includes(item.nowhere));
      if (holds.length > 0) reasons.push(`${look.label}: ${holds.length} rows of the whole terminal hold ${text(item.nowhere)}: ${text(holds[0])}`);
      else if (!look.all) reasons.push(`${look.label}: nothing is known of the rows above the screen`);
    }
  }
  if (wanted.length === 0) reasons.push('the scenario names no "expect.screen" rows');
  return reasons.slice(0, 4);
}

const CHECKS = {
  // Always judged first (see judge); naming it in a scenario is allowed.
  "fresh-frames": freshFrames,
  "box-mirror": boxMirror,
  "keys-sent": keysSent,
  "slash-commands": slashCommands,
  "paste-asks": pasteAsks,
  "answers-keys": answersKeys,
  "no-raw-prompt": noRawPrompt,
  "no-output-cover": noOutputCover,
  "cursor-row": cursorRow,
  "headers-match": headersMatch,
  "tui-owns-screen": tuiOwnsScreen,
  "audit-mid": (_scenario, report) => audit(report, ["mid", "snap"]),
  "audit-end": (_scenario, report) => audit(report, ["end"]),
  "screen-text": screenText,
};

/** The checks a scenario may name in "expect.checks". */
export const CHECK_NAMES = Object.keys(CHECKS);

/**
 * The verdict on one replay.
 *   ERROR  the replay could not be judged (it broke off, or the page was not
 *          being painted): never a pass. `starved` is set when it was the
 *          painting, which says something about the machine and nothing about
 *          the UI.
 *   PASS   every named check passed
 *   FAIL   a check failed, or a known defect is not what it was
 *   KNOWN  the scenario is a known defect and fails as recorded
 *
 * A known defect is pinned from both sides. Its scenario names the checks
 * that fail because of it ("expect.fails"). Any other check that fails is a
 * failure like in any scenario. A named check that passes again is a failure
 * too, until the scenario stops naming it: what was fixed becomes a guard.
 */
export function judge(scenario, report) {
  if (report.error) return { verdict: "ERROR", ...(report.starved && { starved: true }), reasons: [report.error] };
  const stale = freshFrames(scenario, report);
  if (stale.length > 0) return { verdict: "ERROR", starved: true, reasons: stale.map((reason) => `fresh-frames: ${reason}`) };
  // A look in passing ("mid") is judged as it was; a named look and the last
  // one must have come to rest.
  const named = report.snaps.filter((look) => look.settled === false && look.kind !== "mid");
  if (named.length > 0) {
    return { verdict: "ERROR", reasons: named.map((look) => `the page was still changing at "${look.label}" when the wait ran out`) };
  }

  // A replay at another width than the recording's says nothing about the UI.
  for (const look of report.snaps) {
    const resized = scenario.steps.slice(0, look.step + 1).findLast((step) => step.resize);
    const cols = resized ? resized.resize[0] : scenario.cols;
    if (cols !== undefined && look.state.cols !== undefined && look.state.cols !== cols) {
      return { verdict: "ERROR", reasons: [`the terminal had ${look.state.cols} columns at "${look.label}", the recording ${cols}`] };
    }
  }

  const names = scenario.expect.checks ?? [];
  if (names.length === 0) return { verdict: "ERROR", reasons: ['the scenario names no check in "expect.checks": nothing was judged'] };

  // The checks that failed, each with its reasons.
  const failed = new Map();
  for (const name of names) {
    const check = CHECKS[name];
    const found = check ? check(scenario, report) : ["no such check"];
    if (found.length > 0) failed.set(name, found.map((reason) => `${name}: ${reason}`));
  }
  const misplaced = rowsPlace(scenario, report);
  if (misplaced.length > 0) failed.set("place", misplaced.map((reason) => `place: ${reason}`));
  const reasons = [...failed.values()].flat();
  const status = scenario.expect.status;
  if (status === "required") return { verdict: reasons.length > 0 ? "FAIL" : "PASS", reasons };

  if (failed.size === 0) {
    return { verdict: "FAIL", reasons: [`fixed: ${status} no longer shows; flip "expect.status" to "required"`] };
  }
  const known = scenario.expect.fails ?? [];
  const more = [...failed.keys()].filter((name) => !known.includes(name));
  const fewer = known.filter((name) => !failed.has(name));
  if (more.length === 0 && fewer.length === 0) return { verdict: "KNOWN", reasons: [`${status} still shows`, ...reasons] };
  const said = [];
  if (more.length > 0) said.push(`${status} is known to fail ${known.join(", ") || "nothing"}; now ${more.join(", ")} failed as well`);
  if (fewer.length > 0) {
    said.push(`fixed in part: ${fewer.join(", ")} passed, ${status} still fails ${[...failed.keys()].join(", ")}; take what passed out of "expect.fails"`);
  }
  return { verdict: "FAIL", reasons: [...said, ...more.flatMap((name) => failed.get(name))] };
}
