// Measures how the terminal's glyphs are drawn, on pictures of the mock UI in
// the WebKit the Mac app uses: lines and blocks that join from cell to cell,
// separators without a seam, columns that stay straight, borders in their
// place beside text that runs from right to left.
//
//   node scripts/glyph-rig/rig.mjs [sheet...] [--quick] [--out DIR] [--port N] [--list]
//
// Sheets: joins caps columns boxes directions colours; all of them without a
// name. --quick leaves out most font sizes. Takes about five minutes, opens no
// window anybody can see, and needs macOS, swiftc and the frontend's packages.
// It is not a step of the gate; docs/QA.md says when to run it. Exit status:
// 0 all measured and right, 1 something is wrong, 2 nothing could be measured.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { freePort, startServer, stopAll, webkitEngine, webkitProbe } from "../replay/run.mjs";
import { REPO, workDir } from "../replay/scenario.mjs";
import * as measure from "./measure.mjs";
import { readPng } from "./png.mjs";

const PAGE = path.join(REPO, "scripts", "glyph-rig", "page.js");
// Also what the replay scenario "appearance-glyphs" prints.
const LINES = readFileSync(path.join(REPO, "apps/ui/tests/replay/fixtures/programs/home/glyphs.txt"), "utf8").trimEnd().split("\n");

const JOIN_SIZES = [12, 12.5, 13, 14, 15, 16];
const ALL_SIZES = Array.from({ length: 29 }, (_, i) => 10 + i / 2);

/** Every job: one page that is opened, written to, photographed and measured. */
function jobs(quick) {
  const sizes = (list) => (quick ? [12.5, 13] : list);
  const list = [];
  for (const scale of [2, 1]) {
    for (const lineHeights of [[1], [1.2], [1.25]]) {
      list.push({ sheet: "joins", scale, label: `line height ${lineHeights[0]}`, ask: { lines: LINES, sizes: sizes(JOIN_SIZES), lineHeights }, judge: (report, pictures) => measure.measureJoins(report, pictures, LINES) });
    }
    for (const half of quick ? [ALL_SIZES] : [ALL_SIZES.slice(0, 15), ALL_SIZES.slice(15)]) {
      list.push({ sheet: "caps", scale, label: "separators", ask: { sizes: sizes(half) }, judge: measure.measureCaps });
    }
  }
  for (const oddCount of [0, 1]) {
    for (const firstColumn of [0, 1]) {
      for (const half of quick ? [ALL_SIZES] : [ALL_SIZES.slice(0, 15), ALL_SIZES.slice(15)]) {
        const label = `${oddCount ? "an odd" : "an even"} number of columns, lines from column ${firstColumn}`;
        list.push({ sheet: "columns", scale: 2, label, ask: { sizes: sizes(half), oddCount, firstColumn }, judge: measure.measureColumns });
      }
    }
  }
  for (const [family, size] of [["Menlo", 13], [null, 12.5], [null, 13]]) {
    list.push({ sheet: "boxes", scale: 2, label: `${family ?? "the app's font"} at ${size} px`, ask: { family, size, columns: [90, 98, 106, 114, 122] }, judge: measure.measureBoxes });
  }
  list.push({ sheet: "directions", scale: 2, label: "Hebrew and Arabic in tables", ask: { sizes: quick ? [10, 12.5] : [10, 12.5, 13, 14] }, judge: measure.measureDirections });
  list.push({ sheet: "colours", scale: 2, label: "text behind a border", ask: {}, judge: measure.measureColours });
  return list;
}

const SHEETS = [...new Set(jobs(false).map((job) => job.sheet))];

function parse(args) {
  const options = { sheets: [], quick: false, port: null, out: path.join(workDir(), "..", "glyph-rig"), list: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--quick") options.quick = true;
    else if (args[i] === "--list") options.list = true;
    else if (args[i] === "--port" && /^\d+$/.test(args[i + 1] ?? "")) options.port = Number(args[++i]);
    else if (args[i] === "--out" && args[i + 1]) options.out = path.resolve(args[++i]);
    else if (SHEETS.includes(args[i])) options.sheets.push(args[i]);
    else throw new Error(`unknown argument ${args[i]}; the sheets are ${SHEETS.join(", ")}`);
  }
  return options;
}

// In a folder that a run of the rig has made, and that the next may empty.
const MADE = ".glyph-rig";

/** A folder that holds anything else than an earlier run's pictures is left as
 * it is: its name may be a mistake. */
function checkFolder(dir) {
  if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(path.join(dir, MADE))) {
    throw new Error(`${dir} holds files that the rig did not write; give --out a new or an empty folder`);
  }
}

function emptyFolder(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, MADE), "");
}

const shown = (value) => (typeof value === "number" && !Number.isInteger(value) ? value.toFixed(3) : String(value));

// What only this run reads and writes.
let own = null;
async function end() {
  await stopAll();
  if (own) rmSync(own, { recursive: true, force: true });
}

async function main() {
  const options = parse(process.argv.slice(2));
  const chosen = jobs(options.quick).filter((job) => options.sheets.length === 0 || options.sheets.includes(job.sheet));
  if (options.list) {
    for (const job of chosen) console.log(`${job.sheet.padEnd(11)} ${job.scale}x  ${job.label}`);
    return 0;
  }
  checkFolder(options.out);
  const probe = webkitProbe();
  if (probe.skip) {
    console.log(`glyph rig: nothing was measured: ${probe.skip}. It needs a Mac with Xcode's command line tools (xcode-select --install).`);
    return 2;
  }
  emptyFolder(options.out);
  own = mkdtempSync(path.join(options.out, "page-"));
  // The dev server: the page reaches for modules of the app by their names.
  const { url } = await startServer(options.port ?? (await freePort()), "dev");
  let wrong = 0;
  let total = 0;
  for (const [index, job] of chosen.entries()) {
    const folder = path.join(options.out, `${String(index + 1).padStart(2, "0")}-${job.sheet}-${job.scale}x`);
    mkdirSync(folder);
    const argFile = path.join(own, "arg.json");
    writeFileSync(argFile, JSON.stringify({ sheet: job.sheet, ...job.ask }));
    const engine = webkitEngine(probe.binary, { REPLAY_PROBE_SCALE: String(job.scale), REPLAY_PROBE_SNAPS: folder });
    const report = await engine.run(url, PAGE, argFile, path.join(folder, "report.json"), path.join(folder, "last.png"));
    if (report.dpr !== job.scale) throw new Error(`the page was drawn at ${report.dpr} device pixels per pixel, asked for ${job.scale}`);
    const pictures = Object.fromEntries(Object.keys(report.shots).map((name) => [name, readPng(readFileSync(path.join(folder, `${name}.png`)))]));
    const found = job.judge(report, pictures);
    if (found.length === 0) throw new Error(`${job.sheet}: nothing was measured`);
    const bad = found.filter((entry) => !entry.ok);
    total += found.length;
    wrong += bad.length;
    console.log(`${bad.length ? "FAIL" : "PASS"}  ${job.sheet.padEnd(11)} ${job.scale}x  ${job.label}: ${found.length - bad.length} of ${found.length} measurements are right`);
    for (const { shot, what, value, limit } of bad.slice(0, 8)) console.log(`      ${shot}: ${what}: ${shown(value)}, ${limit}`);
    if (bad.length > 8) console.log(`      and ${bad.length - 8} more`);
    writeFileSync(path.join(folder, "measured.json"), JSON.stringify(found, null, 1));
  }
  console.log(`glyph rig: ${wrong ? `${wrong} of ${total} measurements are wrong` : `all ${total} measurements are right`}; the pictures are in ${options.out}`);
  return wrong ? 1 : 0;
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.once(signal, () => end().finally(() => process.exit(code)));
}
let status = 2;
try {
  status = await main();
} catch (error) {
  console.log(`glyph rig: ${error.message}`);
} finally {
  await end();
}
process.exit(status);
