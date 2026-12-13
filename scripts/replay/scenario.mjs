// Replay scenarios: where they live, how a recipe becomes steps, how a
// scenario file is read and written.
//
// A scenario (apps/ui/tests/replay/scenarios/<name>.json, format 1) holds a
// recipe (what to type), the recorded steps (what was sent and what the real
// shell wrote back, base64), the events the production parser reads from those
// bytes, and what the UI must show when the bytes are replayed into it.
//
// A person writes the head of the file and the recording fills in the rest:
//   name, covers       the file's name; what the scenario is there for
//   shell, via         "zsh" or "bash"; started "direct" (a local terminal),
//                      through the "ssh" wrapper, or through it inside "tmux"
//   fixture            the directory under fixtures/ that becomes the HOME
//   cols, rows         the size of the terminal
//   env                optional: variables to set for the shell, null to unset
//   recipe             what to type (see expandRecipe)
//   expect.status      "required", or "known-defect:<id>" while a defect the
//                      scenario shows is not fixed (docs/QA.md lists them)
//   expect.fails       for a known defect: the checks that fail because of it
//   expect.model       the same two forms for the replay under Node, when it
//                      differs from "required"
//   expect.commands    the commands that run, in order; expect.exits their
//                      exit statuses
//   expect.blocks      the commands whose rows are still in the terminal at
//                      the end, when a clear took the others
//   expect.checks      the checks to judge (scripts/replay/checks.mjs)
//   expect.screen      for the check "screen-text": {"snap": <a look's name>}
//                      with "row" and "text", "includes" or "excludes"; in
//                      the whole terminal "nowhere", "counts" for numbered
//                      rows that have to be there once, one below the other,
//                      or "commands" for the finished commands that have rows
// Written by the recording: markKey, captured (shell and tmux versions, the
// id of the hook sources), scrub (the stamp), events, steps.
//
// Bytes that were recorded elsewhere come without a recipe: the person writes
// the steps as well, each with "label" and "out" (base64), and where a key was
// pressed "key" ({"key": "Enter"}), "sent" (base64) and "box". Then
// `node scripts/replay.mjs scrub <file>` writes the rest.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REPLAY_DIR = path.join(REPO, "apps", "ui", "tests", "replay");
export const SCENARIO_DIR = path.join(REPLAY_DIR, "scenarios");
export const FIXTURE_DIR = path.join(REPLAY_DIR, "fixtures");
// What decides the bytes a hooked shell sends: the hooks, and the code that
// starts a shell with them, here and on a host.
const HOOKS_SOURCES = [
  "crates/core/src/terminal/hooks",
  "crates/core/src/terminal/shell_integration.rs",
  "crates/core/src/terminal/shell_startup.rs",
];

export const FORMAT = 1;

// Recorded sessions are opened with this fixed key, never a real one: the
// first half is what marks carry, the second half the operation token.
export const TEST_MARK_KEY = "000102030405060708090a0b0c0d0e0f";
export const TEST_OP_TOKEN = "101112131415161718191a1b1c1d1e1f";

/** Build output of this checkout: cargo's target directory when one is set. */
export function workDir() {
  const target = process.env.CARGO_TARGET_DIR || path.join(REPO, "target");
  return path.join(target, "dev", "replay");
}

/**
 * The scenario and fixture directories: the committed ones, or those of
 * another tree laid out the same way (a test of the gate checks a tree it
 * spoiled on purpose).
 */
export function replayDirs(root) {
  const base = root ? path.resolve(root) : REPLAY_DIR;
  return { base, scenarios: path.join(base, "scenarios"), fixtures: path.join(base, "fixtures") };
}

/** Every file below a directory that a commit could hold, links included. */
export function filesUnder(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full));
    else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name !== ".DS_Store") found.push(full);
  }
  return found.sort();
}

/** One id for the hook sources as they are on disk. */
export function hooksId() {
  const hash = createHash("sha1");
  for (const source of HOOKS_SOURCES) {
    const full = path.join(REPO, source);
    for (const file of lstatSync(full).isDirectory() ? filesUnder(full) : [full]) {
      const bytes = readFileSync(file);
      hash.update(`${path.relative(REPO, file)} ${bytes.length}\n`).update(bytes);
    }
  }
  return hash.digest("hex");
}

export function listScenarioFiles(dir = SCENARIO_DIR) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(dir, name));
}

/**
 * Where each of `blocks` sits in `commands`, or null when `blocks` is not
 * part of `commands` in that order. Matched from the end: what a terminal
 * still holds after a clear is the latest commands.
 */
export function placeBlocks(commands, blocks) {
  const places = [];
  let before = commands.length;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const at = before > 0 ? commands.lastIndexOf(blocks[index], before - 1) : -1;
    if (at < 0) return null;
    places.unshift(at);
    before = at;
  }
  return places;
}

export function readScenario(file) {
  let scenario;
  try {
    scenario = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${path.basename(file)}: not JSON: ${error.message}`);
  }
  if (scenario.format !== FORMAT) {
    throw new Error(`${path.basename(file)}: format ${scenario.format}, this tool reads ${FORMAT}`);
  }
  return scenario;
}

/** True once the recipe was recorded: a new scenario is a head without steps. */
export const isRecorded = (scenario) => Array.isArray(scenario.steps) && scenario.steps.length > 0;

/** What to tell whoever asks for the recording of a scenario that has none. */
export const notRecorded = (name) => `${name}: nothing is recorded yet; run: node scripts/replay.mjs capture ${name}`;

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

// The mark of a prompt that takes input, as a pattern over the recorded bytes:
// with or without fields after its letter (hooks that sign their marks add
// one), ended by BEL or by ESC and a backslash, plain or inside tmux's
// passthrough envelope.
export const PROMPT_READY = "\\]133;B(?:;[^\\x07\\x1b]*)?(?:\\x07|\\x1b\\\\)";

const KEY_BYTES = {
  Enter: "\r",
  Tab: "\t",
  Backspace: "\x7f",
  Escape: "\x1b",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  Delete: "\x1b[3~",
};

function keyBytes(item) {
  if (typeof item.send === "string") return item.send;
  const key = item.key;
  if (item.ctrl && key.length === 1) {
    return String.fromCharCode(key.toUpperCase().charCodeAt(0) & 0x1f);
  }
  if (key in KEY_BYTES) return KEY_BYTES[key];
  if (key.length === 1) return item.alt ? `\x1b${key}` : key;
  throw new Error(`recipe: no bytes known for key ${JSON.stringify(key)}; give "send"`);
}

function waitOf(item, defaults) {
  const wait = { ...defaults };
  if (item.until === "prompt") wait.until = PROMPT_READY;
  else if (item.until === "none") delete wait.until;
  else if (typeof item.until === "string") wait.until = item.until;
  for (const field of ["quiet", "first", "max", "pause"]) {
    if (typeof item[field] === "number") wait[field] = item[field];
  }
  return wait;
}

// What an item of a recipe does, one thing each, with the fields that only
// this kind of item has; and the fields any item may carry.
const ITEM_KINDS = {
  type: [],
  local: [],
  enter: ["shift", "send", "kept"],
  key: ["ctrl", "alt", "shift", "send"],
  pty: ["flood", "kept"],
  paste: ["send", "asks"],
  resize: [],
  reattach: ["asked"],
};
const ITEM_FIELDS = ["snap", "label", "box", "action", "until", "quiet", "first", "max", "pause"];

/** Refuses an item of which a part would be left out of the recording unsaid. */
function checkItem(item) {
  const said = JSON.stringify(item);
  const fields = item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : [];
  const kinds = fields.filter((field) => field in ITEM_KINDS);
  if (kinds.length === 0 && !fields.some((field) => ["snap", "action", "pause"].includes(field))) {
    throw new Error(`recipe: unknown item ${said}`);
  }
  if (kinds.length > 1) {
    throw new Error(`recipe: item ${said} holds ${kinds.map((kind) => `"${kind}"`).join(" and ")}; one item does one thing, write them as two`);
  }
  const known = [...kinds, ...(ITEM_KINDS[kinds[0]] ?? []), ...ITEM_FIELDS];
  const strange = fields.filter((field) => !known.includes(field));
  if (strange.length > 0) throw new Error(`recipe: item ${said}: unknown field ${strange.map((field) => `"${field}"`).join(", ")}`);
  if ("flood" in item && !(Number.isInteger(item.flood) && item.flood > 1)) throw new Error(`recipe: item ${said}: "flood" must be a whole number above 1`);
  if ("resize" in item && !(Array.isArray(item.resize) && item.resize.length === 2 && item.resize.every((size) => Number.isInteger(size) && size > 1))) {
    throw new Error(`recipe: item ${said}: "resize" must be [columns, rows]`);
  }
  if ("paste" in item && !(item.paste && typeof item.paste === "string" && item.send && typeof item.send === "string")) {
    throw new Error(`recipe: item ${said}: a paste needs its text and, as "send", what the shell gets`);
  }
  for (const field of ["reattach", "asked", "kept"]) {
    if (field in item && item[field] !== true) throw new Error(`recipe: item ${said}: "${field}" can only be true`);
  }
  if (item.type === "" || item.local === "") throw new Error(`recipe: item ${said} types nothing`);
}

/**
 * The steps a recipe stands for, without recorded output.
 *
 * Recipe items:
 *   {"type": "ls -l"}            one key press per character, typed in the input box
 *   {"enter": true}              Enter; waits for the next prompt ("until": "none" or a
 *                                pattern for a command that does not return)
 *                                With "kept": true (via "tmux" only) what tmux has
 *                                kept of its rows is recorded after it, and the
 *                                page gets that for its question which rows
 *                                tmux did not pass on. A "pty" item can have it
 *                                too: with a pager open tmux says so
 *   {"key": "Tab"}               one named key, with "ctrl"/"alt"/"shift"; "send" overrides
 *                                the bytes the shell receives
 *   {"local": "/clear"}          typed in the box, nothing may reach the shell
 *   {"pty": "q"}                 bytes for the shell with no key press in the box (typing
 *                                into a full-screen program)
 *   {"paste": "a\nb", "send": "..."}  pasted into the input box, or into the
 *                                terminal while a program runs; "send" is what
 *                                the shell must get, "asks": true when the app
 *                                has to ask first (the replay says yes)
 *   {"resize": [60, 20]}         the terminal gets another size, in columns and rows
 *   {"reattach": true}           the connection is lost and the tab comes back to
 *                                its tmux session (via "tmux" only). With
 *                                "asked": true at a prompt that waits: the app
 *                                asks where it ends (blockAsk.ts), so the size
 *                                of the pane goes down by one row and comes back
 *   {"snap": "after ls"}         a point where the UI is inspected
 * A "pty" item with "flood": N has its recorded output fed N times as fast as
 * the page takes it, while keys are pressed; it must be output alone, without
 * a mark in it.
 * Any item may carry "snap", "label", "box" (the text the input box must show
 * afterwards; null for "not checked"), and wait settings "quiet", "first",
 * "max", "pause" in milliseconds.
 */
export function expandRecipe(recipe) {
  const steps = [];
  // What the input box must show after the step; null once a key was pressed
  // whose effect on the line only the shell knows (Tab, arrows, control keys).
  let typed = "";
  const push = (step, extras = {}) => {
    if ("box" in extras) typed = extras.box;
    steps.push({
      label: extras.label ?? step.label,
      key: step.key ?? null,
      sent: b64(step.send ?? ""),
      ...(step.local ? { local: true } : {}),
      ...(step.paste ? { paste: step.paste, asks: step.asks } : {}),
      ...(step.resize ? { resize: step.resize } : {}),
      ...(step.reattach ? { reattach: true } : {}),
      ...(step.asked ? { asked: true } : {}),
      ...(extras.kept ? { kept: true } : {}),
      ...(step.flood ? { flood: step.flood } : {}),
      wait: step.wait ?? {},
      box: step.checkBox === false ? null : typed,
      snap: extras.snap ?? null,
      action: extras.action ?? null,
    });
  };
  for (const item of recipe) {
    checkItem(item);
    if (typeof item.type === "string" || typeof item.local === "string") {
      const local = typeof item.local === "string";
      const chars = [...(local ? item.local : item.type)];
      chars.forEach((ch, index) => {
        if (typed !== null) typed += ch;
        // "snap", "label" and "box" of the item belong to its last key.
        push(
          {
            label: `key ${JSON.stringify(ch)}`,
            key: { key: ch },
            send: local ? "" : ch,
            local,
            wait: local ? {} : waitOf(item, { quiet: 60, first: 400, max: 4000 }),
          },
          index === chars.length - 1 ? item : {},
        );
      });
    } else if (item.enter) {
      typed = "";
      push(
        {
          label: "Enter",
          key: { key: "Enter", ...(item.shift ? { shiftKey: true } : {}) },
          send: typeof item.send === "string" ? item.send : "\r",
          wait: waitOf(item, { until: PROMPT_READY, quiet: 250, max: 10000 }),
        },
        item,
      );
    } else if (typeof item.key === "string") {
      const key = { key: item.key };
      if (item.ctrl) key.ctrlKey = true;
      if (item.alt) key.altKey = true;
      if (item.shift) key.shiftKey = true;
      const plain = !item.ctrl && !item.alt;
      if (item.key === "Backspace" && plain && typed !== null) {
        typed = [...typed].slice(0, -1).join("");
      } else if (item.key.length === 1 && plain && typed !== null) {
        typed += item.key;
      } else {
        typed = null;
      }
      const name = [item.ctrl && "Ctrl", item.alt && "Alt", item.shift && "Shift", item.key];
      push(
        {
          label: `key ${name.filter(Boolean).join("+")}`,
          key,
          send: keyBytes(item),
          wait: waitOf(item, { quiet: 80, first: 500, max: 4000 }),
        },
        item,
      );
    } else if (typeof item.pty === "string") {
      push(
        {
          label: `to the shell ${JSON.stringify(item.pty.length > 40 ? `${item.pty.slice(0, 40)}...` : item.pty)}`,
          send: item.pty,
          flood: item.flood,
          checkBox: "box" in item,
          wait: waitOf(item, { quiet: 150, first: 600, max: 6000 }),
        },
        item,
      );
    } else if (typeof item.paste === "string") {
      typed = null;
      push(
        {
          label: `paste ${JSON.stringify(item.paste.length > 40 ? `${item.paste.slice(0, 40)}...` : item.paste)}`,
          paste: item.paste,
          asks: Boolean(item.asks),
          send: item.send,
          wait: waitOf(item, { quiet: 250, first: 600, max: 6000 }),
        },
        item,
      );
    } else if ("resize" in item) {
      push(
        { label: `resize to ${item.resize.join("x")}`, resize: item.resize, wait: waitOf(item, { quiet: 250, first: 600, max: 6000 }) },
        item,
      );
    } else if ("reattach" in item) {
      // Where the line being typed begins is known again from the next prompt
      // on, or from the answer.
      const line = typed;
      typed = null;
      push(
        { label: "the tab comes back", reattach: true, wait: waitOf(item, { quiet: 500, first: 5000, max: 15000 }) },
        item.asked ? {} : item,
      );
      if (item.asked) {
        typed = line;
        push({ label: "the app asks where the prompt ends", asked: true, wait: { quiet: 250, first: 600, max: 4000 } }, item);
      }
    } else if ("snap" in item || "action" in item || "pause" in item) {
      push(
        {
          label: item.snap ?? "check",
          send: "",
          wait: "pause" in item ? waitOf(item, { quiet: 150, first: 300, max: 6000 }) : {},
        },
        item,
      );
    } else {
      throw new Error(`recipe: unknown item ${JSON.stringify(item)}`);
    }
  }
  return steps;
}

/** The fingerprint the scrub step stamps on what was recorded. */
export function recordedDigest(steps) {
  const hash = createHash("sha256");
  for (const step of steps) {
    hash.update(`${step.sent ?? ""}:${step.out ?? ""}\n`);
    if (step.kept) hash.update(`${step.kept.text}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** The recorded output of a scenario, one buffer per step. */
export function stepBytes(scenario) {
  return scenario.steps.map((step) => Buffer.from(step.out ?? "", "base64"));
}

const ONE_PER_LINE = new Set(["recipe", "steps", "events"]);
const KEY_ORDER = [
  "format",
  "name",
  "covers",
  "shell",
  "via",
  "fixture",
  "cols",
  "rows",
  "markKey",
  "captured",
  "expect",
  "recipe",
  "scrub",
  "events",
  "steps",
];

/** JSON with one recipe item, step and event per line, so diffs stay readable. */
export function formatScenario(scenario) {
  const keys = [
    ...KEY_ORDER.filter((key) => key in scenario),
    ...Object.keys(scenario).filter((key) => !KEY_ORDER.includes(key)),
  ];
  const parts = keys.map((key) => {
    const value = scenario[key];
    if (ONE_PER_LINE.has(key) && Array.isArray(value) && value.length > 0) {
      const lines = value.map((item) => `    ${JSON.stringify(item)}`).join(",\n");
      return `  ${JSON.stringify(key)}: [\n${lines}\n  ]`;
    }
    const text = JSON.stringify(value, null, 2).replace(/\n/g, "\n  ");
    return `  ${JSON.stringify(key)}: ${text}`;
  });
  return `{\n${parts.join(",\n")}\n}\n`;
}

export function writeScenario(file, scenario) {
  writeFileSync(file, formatScenario(scenario));
}
