// What the glyph rig reads off its pictures. Each function takes the page's
// report of one sheet and the picture of each shot, and returns a list of
// {shot, what, value, ok, limit}: one entry per thing measured.
//
// Ink is the strongest channel of a pixel, scaled so that the background is 0
// and the colour of plain text 1.
import { pixel } from "./png.mjs";

const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};
const sum = (list) => list.reduce((a, b) => a + b, 0);

/** The ink of a rectangle of pixels, added up by column or by row. */
function inkReader(image, [background, text]) {
  const ink = (x, y) => (Math.max(...pixel(image, x, y)) - background) / (text - background);
  const span = (from, to) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  return {
    ink,
    rows: (xa, xb, ya, yb) => span(ya, yb).map((y) => sum(span(xa, xb).map((x) => ink(x, y)))),
    columns: (xa, xb, ya, yb) => span(xa, xb).map((x) => span(ya, yb).map((y) => ink(x, y))),
  };
}

/** Where a shot's columns and rows are in its picture, in device pixels. */
function grid(report, shot) {
  const scale = report.dpr;
  return {
    x: (col) => (shot.rows[0].x + col * shot.cell[0]) * scale,
    y: (row, part = 0) => (shot.rows[row].y + part * shot.rows[row].h) * scale,
  };
}

// Less ink than this is none: a stroke has 1 and more.
const SOME_INK = 0.2;

const least = (shot, what, value, limit) => ({ shot, what, value, limit: `at least ${limit}`, ok: value >= limit });
const most = (shot, what, value, limit) => ({ shot, what, value, limit: `at most ${limit}`, ok: value <= limit });

const DOWN = new Set("│┃║┌┏╔╭┐┓╗╮├┬┤┼┣┳┫╋╠╦╣╬╒╤╕╓╥╖╞╪╡╟╫╢");
const UP = new Set("│┃║└┗╚╰┘┛╝╯├┴┤┼┣┻┫╋╠╩╣╬╘╧╛╙╨╜╞╪╡╟╫╢");

/**
 * Joins. A vertical stroke is followed scanline by scanline through five rows,
 * a horizontal one pixel column by pixel column through a run, and each is
 * compared with the stroke's own median: 1.00 means it is as thick and as
 * bright at every join as it is in the middle of a cell.
 */
export function measureJoins(report, pictures, lines) {
  const sharp = report.dpr >= 2;
  const found = [];
  if (!sharp && report.dpr !== 1) throw new Error(`no limits are known for ${report.dpr} device pixels per pixel`);
  for (const [name, shot] of Object.entries(report.shots)) {
    const image = inkReader(pictures[name], report.ink);
    const { x, y } = grid(report, shot);
    const down = (col, fromRow, fromPart, toRow, toPart) =>
      image.rows(Math.floor(x(col)), Math.ceil(x(col + 1)), Math.round(y(fromRow, fromPart)), Math.round(y(toRow, toPart)));
    const gap = (line) => {
      const half = 0.5 * median(line);
      // Where no line is drawn at all, all of it is a break.
      if (half < SOME_INK) return line.length;
      let run = 0;
      let longest = 0;
      for (const ink of line) longest = Math.max(longest, (run = ink < half ? run + 1 : 0));
      return longest;
    };
    for (const [style, a, b] of [["light", 0, 11], ["heavy", 14, 25], ["double", 28, 39], ["rounded", 42, 53]]) {
      // The arc of a rounded corner takes half the corner's cell.
      const round = style === "rounded";
      const sides = [a, b].map((col) => (round ? down(col, 1, 0, 3, 1) : down(col, 0, 0.72, 4, 0.28)));
      found.push(most(name, `the longest break in the sides of the ${style} box, in pixels`, Math.max(...sides.map(gap)), 0));
      found.push(least(name, `the sides of the ${style} box where they are weakest`, Math.min(...sides.map((line) => Math.min(...line) / median(line))), sharp ? 0.99 : 0.95));
      const runs = [0, 4].map((row) =>
        image.columns(
          Math.round(x(round ? a + 1.05 : a + 0.8)),
          Math.round(x(round ? b - 0.05 : b + 0.2)),
          Math.floor(y(row)),
          Math.ceil(y(row, 1)),
        ),
      );
      const strokes = runs.map((columns) => columns.map(sum));
      found.push(least(name, `the top and bottom of the ${style} box where they are weakest`, Math.min(...strokes.map((line) => Math.min(...line) / median(line))), sharp ? 0.99 : 0.95));
      // At one pixel per pixel a thin line may stand between two of them.
      if (sharp) found.push(least(name, `the core of the top and bottom of the ${style} box`, Math.min(...runs.flat().map((column) => Math.max(...column))), 0.99));
    }
    let joins = 0;
    let broken = 0;
    const text = lines.slice(0, 5).map((line) => [...line]);
    for (let row = 0; row < 4; row += 1) {
      for (let col = 0; col < text[row].length; col += 1) {
        if (!DOWN.has(text[row][col]) || !UP.has(text[row + 1][col])) continue;
        joins += 1;
        broken = Math.max(broken, gap(down(col, row, 0.75, row + 1, 0.25)));
      }
    }
    if (joins < 60) throw new Error(`only ${joins} joins on the sheet`);
    found.push(most(name, "the longest break in the trees and the junctions, in pixels", broken, 0));
    const field = image.columns(Math.round(x(0.5)), Math.round(x(7.5)), Math.round(y(5) + report.dpr), Math.round(y(6, 1) - report.dpr));
    found.push(least(name, "the weakest pixel of a field of full blocks", Math.min(...field.flat()), sharp ? 0.99 : 0.92));
    // A seam between two cells of a shade shows as a column of pixels with
    // less ink than the pattern has in every other.
    if (sharp && shot.lineHeight === 1) {
      for (const [shade, col] of [["light", 20], ["medium", 22], ["dark", 24]]) {
        const ink = image
          .columns(Math.round(x(col + 0.3)), Math.round(x(col + 1.7)), Math.round(y(5)) + 1, Math.round(y(6, 1)) - 1)
          .map((column) => sum(column) / column.length);
        found.push(least(name, `the weakest column of the ${shade} shade, of its median`, Math.min(...ink) / median(ink), 0.85));
      }
    }
    if (shot.size === 12.5 && shot.lineHeight === 1) {
      found.push({ shot: name, what: "the cell at 12.5 px", value: shot.cell.map((side) => Math.round(side * 1000) / 1000).join(" x "), limit: "7.5 x 17", ok: Math.abs(shot.cell[0] - 7.5) < 0.001 && Math.abs(shot.cell[1] - 17) < 0.001 });
    }
  }
  found.push({ shot: "page", what: 'the font "Tethra Blocks" is loaded', value: report.loaded, limit: "true", ok: report.loaded === true });
  found.push({ shot: "page", what: "a separator's width at 12.5 px", value: report.separator, limit: "7.5", ok: Math.abs(report.separator - 7.5) < 0.001 });
  return found;
}

/** The worst error of a channel, 0 to 255, where a separator meets the segment
 * it belongs to. */
export function measureCaps(report, pictures) {
  const found = [];
  for (const [name, shot] of Object.entries(report.shots)) {
    const image = pictures[name];
    const { x, y } = grid(report, shot);
    const seam = (row, col, pureCol) => {
      const line = Math.round(y(row, 0.5));
      const pure = pixel(image, Math.round(x(pureCol + 0.5)), line);
      // The background joins itself without a seam.
      if (Math.max(...pure) - report.ink[0] < 20) return 255;
      let worst = 0;
      for (let at = Math.floor(x(col) - 1.5); at < Math.ceil(x(col) + 1.5); at += 1) {
        pixel(image, at, line).forEach((channel, i) => (worst = Math.max(worst, Math.abs(channel - pure[i]))));
      }
      return worst;
    };
    const last = Math.min(shot.cols, Math.floor(image.width / report.dpr / shot.cell[0] - shot.rows[0].x / shot.cell[0])) - 3;
    const worst = { "left cap": 0, "right cap": 0, "chain to the right": 0, "chain to the left": 0 };
    const note = (what, value) => (worst[what] = Math.max(worst[what], value));
    for (let k = 0; k < 22 && 5 * k + 4 <= last; k += 1) {
      for (const row of [0, 1]) {
        note("left cap", seam(row, 5 * k + 1, 5 * k + 1));
        note("right cap", seam(row, 5 * k + 3, 5 * k + 2));
      }
    }
    for (let k = 0; k < 18 && 6 * k + 6 <= last; k += 1) {
      note("chain to the right", Math.max(seam(2, 6 * k + 2, 6 * k + 1), seam(2, 6 * k + 5, 6 * k + 4)));
      note("chain to the left", seam(3, 6 * k + 3, 6 * k + 3));
    }
    for (const [what, value] of Object.entries(worst)) found.push(most(name, `the colour error at the seam of a ${what}, of 255`, value, 10));
  }
  return found;
}

/** The middle of the ink in a band, from its left edge; null without ink. */
function middle(columns, enough) {
  const ink = columns.map((column) => sum(column.map((value) => Math.max(0, value))) / column.length);
  const all = sum(ink);
  return all < enough ? null : sum(ink.map((value, i) => value * i)) / all;
}

/** How many columns have their line elsewhere in one row than in another. Only
 * the middle 60 percent of the cell counts, and the part of the row above an
 * underline: what stands beside the line is not its movement. */
export function measureColumns(report, pictures) {
  return Object.entries(report.shots).map(([name, shot]) => {
    const image = inkReader(pictures[name], report.ink);
    const { x, y } = grid(report, shot);
    let moved = 0;
    let seen = 0;
    let missing = 0;
    let worst = 0;
    for (let k = 0; k < shot.count; k += 1) {
      const col = 2 * k + shot.first;
      const from = Math.floor(x(col + 0.2));
      const to = Math.ceil(x(col + 0.8));
      if (to >= pictures[name].width) break;
      const places = shot.rows.map((_, row) => middle(image.columns(from, to, Math.round(y(row, 0.3)), Math.round(y(row, 0.62))), 0.5));
      if (k === 0 && places.includes(null)) throw new Error(`${name}: there is no line in the first column`);
      if (places.every((place) => place === null)) missing += 1;
      // A line that has left the middle of its cell has moved by half of that.
      const at = places.map((place) => place ?? from - to);
      const shift = Math.max(...at) - Math.min(...at);
      worst = Math.max(worst, shift);
      seen += 1;
      if (shift > 0.12) moved += 1;
    }
    const gone = missing ? `; ${missing} have no line in any row` : "";
    return { ...most(name, `columns of ${seen} whose line moves from row to row (by ${worst.toFixed(2)} pixels at most)${gone}`, moved + missing, 0), seen };
  });
}

/** Wide boxes: how far a corner stands from the side it belongs to. */
export function measureBoxes(report, pictures) {
  const found = [];
  for (const [name, shot] of Object.entries(report.shots)) {
    const image = inkReader(pictures[name], report.ink);
    const { x, y } = grid(report, shot);
    let corner = 0;
    let side = 0;
    for (const col of shot.sides) {
      const from = Math.floor(x(col + 0.15));
      const to = Math.ceil(x(col + 0.85));
      if (to >= pictures[name].width) continue;
      const place = (row, a, b) => middle(image.columns(from, to, Math.round(y(row, a)), Math.round(y(row, b))), 0.15);
      const last = shot.rows.length - 1;
      const places = shot.rows.slice(1, last).map((_, i) => place(i + 1, 0.3, 0.7));
      if (places.includes(null)) side = to - from;
      const good = places.filter((value) => value !== null);
      side = Math.max(side, Math.max(...good) - Math.min(...good));
      // The last stretch of the stroke that leaves a corner.
      for (const end of [place(0, 0.86, 1), place(last, 0, 0.14)]) corner = Math.max(corner, end === null ? to - from : Math.abs(end - median(good)));
    }
    found.push(most(name, `how far a side of a box in ${report.family.split(",")[0]} moves, in pixels`, side, 0.2));
    found.push(most(name, `how far a corner in ${report.family.split(",")[0]} stands from its side, in pixels`, corner, 0.2));
  }
  return found;
}

// Slanted Arabic is wider than its cells and pushes what follows it aside: the
// three borders behind it in each of two rows. Everything else is in its place.
const MISPLACED = { styles: 6, mixed: 0, backgrounds: 0 };

/** Line characters of a table that stand in another column than their own. */
export function measureDirections(report) {
  return report.tables.map(({ name, size, state, lines, wrong }) => ({
    ...most(`${name} ${size}px ${state}`, `borders of ${lines} that are not in their column${wrong.length ? `; ${wrong[0]}` : ""}`, wrong.length, MISPLACED[name]),
    ...(lines < 90 ? { ok: false, limit: "at least 90 borders on the sheet" } : {}),
  }));
}

/** Text behind a border is drawn in the colour of text without one. */
export function measureColours(report) {
  return Object.entries(report.colours).map(([contrast, [plain, ...behind]]) => ({
    shot: `contrast ${contrast}`,
    what: "the colour of text behind a border",
    value: behind.join(" | "),
    limit: plain,
    ok: plain !== "" && behind.every((colour) => colour === plain),
  }));
}
