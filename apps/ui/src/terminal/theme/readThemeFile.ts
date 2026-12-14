// Reads the colours out of a theme file of another terminal: a Warp theme
// (YAML), a colour preset of iTerm2 (.itermcolors), or a theme of kitty or
// Ghostty (a name and a value on each line). Pure: text in, colours out.
//
// The file was written by somebody else. So there is no general parser here:
// each reader knows the fields it wants and the few ways they are written, and
// what it cannot read is refused with the field it stumbled over. Nothing else
// of the file is kept, and no pattern goes over the same text twice, however
// the file is made.
import { contrastRatio, ensureContrast, isHex, mix, toHex } from "./color";
import { displaySafe } from "../pure/displaySafe";
import type { Hex } from "./types";

/** A theme is a page of text. What is larger is something else. */
export const THEME_FILE_MAX = 256 * 1024;

/** What a theme file gives: colours, every one opaque. */
export interface ThemeColours {
  readonly background: Hex;
  readonly foreground: Hex;
  readonly cursor: Hex;
  readonly selection: Hex;
  readonly accent?: Hex;
  /** The sixteen ANSI colours: 0 to 7 normal, 8 to 15 bright. */
  readonly ansi: readonly Hex[];
}

export type ThemeFileResult =
  | {
      readonly ok: true;
      readonly colours: ThemeColours;
      /** What was left out or changed, each a sentence for the user. */
      readonly notes: readonly string[];
    }
  | { readonly ok: false; /** Why, as a sentence for the user. */ readonly reason: string };

/** Thrown inside this module only, with the sentence for the user. */
class Refused extends Error {}

const NOT_A_THEME =
  "This is not a theme file that Tethra can read. It takes Warp themes (.yaml), iTerm2 color presets (.itermcolors) and themes of kitty or Ghostty.";
export const THEME_TOO_LARGE = "This file is too large for a theme. A theme file has at most 256 KB.";

/** What the reader of a format finds, before anything is worked out from it. */
interface Found {
  background: Hex;
  foreground: Hex;
  ansi: Hex[];
  cursor?: Hex;
  selection?: Hex;
  accent?: Hex;
  notes: string[];
}

/** "#rgb" or "#rrggbb" as a colour; the sign may be missing where `bare` says so. */
function colour(text: string, bare = false): Hex | undefined {
  const match = /^(#?)([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(text);
  if (!match || (match[1] === "" && !bare)) return undefined;
  const digits = match[2].toLowerCase();
  const full = digits.length === 3 ? digits.replace(/./g, "$&$&") : digits;
  const hex = `#${full}`;
  return isHex(hex) ? hex : undefined;
}

/** A colour the file has to have, or may have, under `field`. */
function taken(field: string, text: string | undefined, bare?: boolean): Hex | undefined {
  if (text === undefined || text === "") return undefined;
  const value = colour(text, bare);
  if (!value) throw new Refused(`"${field}" is not a color in this file: "${displaySafe(text, 40)}".`);
  return value;
}

/** Refuses a file in which any of these is missing, and names the first few. */
function complete(fields: ReadonlyArray<readonly [name: string, value: Hex | undefined]>): Hex[] {
  const missing = fields.filter(([, value]) => value === undefined).map(([name]) => `"${name}"`);
  if (missing.length === fields.length) throw new Refused(NOT_A_THEME);
  if (missing.length > 0) {
    const more = missing.length - 3;
    const names = missing.slice(0, 3).join(", ") + (more > 0 ? ` and ${more} more` : "");
    throw new Refused(`Colors are missing in this theme: ${names}.`);
  }
  return fields.map(([, value]) => value as Hex);
}

// ------------------------------------------------------------------ Warp

type Tree = Map<string, string | Tree>;

const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
/** A key and what follows it, with the gap in front. The key may be quoted. */
const KEY = /^(?:"([^"]*)"|'([^']*)'|([A-Za-z_][\w.-]*))[ \t]*:(?:[ \t](.*))?$/s;

/** A value on the line of its key: in quotes, or up to a comment. */
function scalar(written: string): string {
  const text = written.trim();
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    const end = text.indexOf(quote, 1);
    const rest = text.slice(end + 1).trim();
    if (end === -1 || (rest !== "" && !rest.startsWith("#"))) throw new Refused(NOT_A_THEME);
    return text.slice(1, end);
  }
  // A colour without its quotes is a comment to YAML, and a colour to everybody else.
  const bare = /^#[0-9a-f]+/i.exec(text)?.[0];
  if (bare) return bare;
  const comment = text.search(/(?:^|[ \t])#/);
  return (comment === -1 ? text : text.slice(0, comment)).trim();
}

/** `{ top: "#112233", bottom: "#445566" }`, one level deep. */
function flowMap(text: string): Tree {
  const end = text.indexOf("}");
  if (end === -1) throw new Refused(NOT_A_THEME);
  const tree: Tree = new Map();
  for (const part of text.slice(1, end).split(",")) {
    if (part.trim() === "") continue;
    const match = KEY.exec(part.trim());
    if (!match) throw new Refused(NOT_A_THEME);
    tree.set(match[1] ?? match[2] ?? match[3], scalar(match[4] ?? ""));
  }
  return tree;
}

/**
 * The part of YAML that Warp themes are written in: keys with a value beside
 * them, or with more keys indented under them.
 */
function keysOf(text: string): Tree {
  const root: Tree = new Map();
  const open: Array<{ indent: number; tree: Tree }> = [{ indent: 0, tree: root }];
  /** The key that had nothing beside it: what is indented further belongs to it. */
  let waiting: { indent: number; tree: Tree; key: string } | undefined;
  let number = 0;
  for (const line of text.split("\n")) {
    number += 1;
    const body = line.trim();
    if (body === "" || body.startsWith("#") || body === "---" || body === "..." || body.startsWith("%")) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const match = line.slice(0, indent).includes("\t") ? null : KEY.exec(body);
    const unreadable = `Line ${number} of this file cannot be read as a part of a Warp theme.`;
    if (!match) throw new Refused(unreadable);
    if (waiting && indent > waiting.indent) {
      const tree: Tree = new Map();
      waiting.tree.set(waiting.key, tree);
      open.push({ indent, tree });
    }
    waiting = undefined;
    while (open.length > 1 && open[open.length - 1].indent > indent) open.pop();
    const { indent: expected, tree } = open[open.length - 1];
    if (indent !== expected) throw new Refused(unreadable);
    const key = match[1] ?? match[2] ?? match[3];
    const value = (match[4] ?? "").trim();
    if (value.startsWith("{")) tree.set(key, flowMap(value));
    else tree.set(key, scalar(value));
    if (tree.get(key) === "") waiting = { indent, tree, key };
  }
  return root;
}

function readWarp(text: string): Found {
  const root = keysOf(text);
  const notes: string[] = [];
  const textAt = (tree: Tree, key: string): string | undefined => {
    const value = tree.get(key);
    return typeof value === "string" ? value : undefined;
  };
  /** A colour, or the middle of a gradient between two. */
  const solid = (key: string): { value: Hex | undefined; gradient: boolean } => {
    const value = root.get(key);
    if (!(value instanceof Map)) return { value: taken(key, value), gradient: false };
    const ends = [...value].map(([end, at]) =>
      taken(`${key}: ${end}`, typeof at === "string" ? at : undefined),
    );
    const [from, to] = ends;
    if (!from || !to) throw new Refused(`"${key}" is not a color in this file.`);
    return { value: mix(from, to, 0.5), gradient: true };
  };

  const background = solid("background");
  if (background.gradient) {
    notes.push("Its background is a gradient. Tethra uses the color in the middle.");
  }
  if (root.has("background_image")) notes.push("Its background picture is left out.");

  const groups = root.get("terminal_colors");
  const ansi = ["normal", "bright"].flatMap((group) => {
    const colours = groups instanceof Map ? groups.get(group) : undefined;
    return ANSI_NAMES.map((name) => {
      const field = `terminal_colors: ${group}: ${name}`;
      return [field, colours instanceof Map ? taken(field, textAt(colours, name)) : undefined] as const;
    });
  });
  const [bg, fg, ...sixteen] = complete([
    ["background", background.value],
    ["foreground", taken("foreground", textAt(root, "foreground"))],
    ...ansi,
  ]);
  return {
    background: bg,
    foreground: fg,
    ansi: sixteen,
    accent: solid("accent").value,
    cursor: solid("cursor").value,
    notes,
  };
}

// ---------------------------------------------------------------- iTerm2

const TAG = /<(\/?)(key|dict|array|real|integer|string|true|false)(?:\s[^<>]*)?(\/?)>([^<]*)/g;

/** `text` without its comments, which could hold anything that looks like a part of it. */
function withoutComments(text: string): string {
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf("<!--", at);
    if (start === -1) return parts.join("") + text.slice(at);
    parts.push(text.slice(at, start));
    const end = text.indexOf("-->", start);
    if (end === -1) return parts.join("");
    at = end + 3;
  }
}

/** Display P3 as sRGB: the same colour, or the nearest one that sRGB has. */
function fromP3(rgb: readonly number[]): number[] {
  const linear = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const [r, g, b] = linear;
  return [
    1.2249401763 * r - 0.2249401763 * g,
    -0.0420569547 * r + 1.0420569547 * g,
    -0.0196375546 * r - 0.0786360456 * g + 1.0982736001 * b,
  ].map((c) => {
    const held = Math.min(1, Math.max(0, c));
    return held <= 0.0031308 ? held * 12.92 : 1.055 * held ** (1 / 2.4) - 0.055;
  });
}

function readITerm(text: string): Found {
  // A colour is a dictionary of parts, in the one dictionary of the file.
  const parts = new Map<string, Map<string, string>>();
  let depth = 0;
  let name = "";
  let part = "";
  for (const [, closing, tag, empty, written] of withoutComments(text).matchAll(TAG)) {
    if (tag === "dict" || tag === "array") {
      if (!empty) depth += closing ? -1 : 1;
    } else if (!closing && tag === "key") {
      if (depth === 1) name = written.trim();
      else part = written.trim();
    } else if (!closing && depth === 2) {
      const entry = parts.get(name) ?? new Map<string, string>();
      parts.set(name, entry.set(part, written.trim()));
    }
  }
  const at = (field: string): Hex | undefined => {
    const entry = parts.get(field);
    if (!entry) return undefined;
    const rgb = ["Red", "Green", "Blue"].map((each) => {
      const value = entry.get(`${each} Component`);
      const share = value ? Number(value) : Number.NaN;
      // A colour of a wider space can lie a little outside.
      if (!(share >= -1 && share <= 2)) throw new Refused(`"${field}" is not a color in this file.`);
      return Math.min(1, Math.max(0, share));
    });
    const [r, g, b] = entry.get("Color Space") === "P3" ? fromP3(rgb) : rgb;
    return toHex([r * 255, g * 255, b * 255]);
  };
  const [background, foreground, ...ansi] = complete(
    [
      "Background Color",
      "Foreground Color",
      ...Array.from({ length: 16 }, (_, index) => `Ansi ${index} Color`),
    ].map((field) => [field, at(field)] as const),
  );
  return { background, foreground, ansi, cursor: at("Cursor Color"), selection: at("Selection Color"), notes: [] };
}

// ------------------------------------------------------- kitty and Ghostty

function readLines(text: string): Found {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const body = line.trim();
    if (body === "" || body.startsWith("#")) continue;
    // kitty: "color1 #cc0000". Ghostty: "palette = 1=#cc0000".
    const match = /^([a-z][a-z0-9_-]*)(?:[ \t]*=[ \t]*|[ \t]+)(\S+)/i.exec(body);
    if (!match) continue;
    const key = match[1].replace(/-/g, "_");
    const entry = key === "palette" ? /^(\d{1,3})=(\S*)$/.exec(match[2]) : undefined;
    const value = entry ? entry[2] : match[2].replace(/^"(.*)"$/, "$1");
    values.set(entry ? `color${Number(entry[1])}` : key, value);
  }
  const at = (field: string): Hex | undefined => taken(field, values.get(field), true);
  const [background, foreground, ...ansi] = complete(
    ["background", "foreground", ...Array.from({ length: 16 }, (_, index) => `color${index}`)].map(
      (field) => [field, at(field)] as const,
    ),
  );
  /** A setting whose value can be a word, as "none", which says nothing here. */
  const maybe = (...fields: string[]): Hex | undefined => {
    for (const field of fields) {
      const value = colour(values.get(field) ?? "", true);
      if (value) return value;
    }
    return undefined;
  };
  return {
    background,
    foreground,
    ansi,
    cursor: maybe("cursor", "cursor_color"),
    selection: maybe("selection_background"),
    notes: [],
  };
}

// -------------------------------------------------------------- any of them

/** Text on its background needs this much, or the theme is no use as it is. */
const LEAST_TEXT = 4.5;
/** Themes that people use have a little less, by their authors' choice. */
const GOOD_TEXT = 4.0;
/** A selection that differs less from the background cannot be seen. */
const LEAST_SELECTION = 1.15;

/** The colour behind selected text: the one of the file where it does its work, or one worked out. */
function selectionOf(background: Hex, foreground: Hex, asked: Hex | undefined, tint: Hex): Hex {
  const text = Math.min(LEAST_TEXT, 0.8 * contrastRatio(foreground, background));
  const good = (fill: Hex): boolean =>
    contrastRatio(foreground, fill) >= text && contrastRatio(fill, background) >= LEAST_SELECTION;
  if (asked && good(asked)) return asked;
  for (const from of [tint, foreground]) {
    for (let share = 0.35; share > 0.05; share -= 0.025) {
      const fill = mix(from, background, share);
      if (good(fill)) return fill;
    }
  }
  return mix(foreground, background, 0.12);
}

/** The colours in the text of a theme file, or why there are none. */
export function readThemeFile(text: string): ThemeFileResult {
  if (text.length > THEME_FILE_MAX) return { ok: false, reason: THEME_TOO_LARGE };
  const plain = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  try {
    if (plain.startsWith("bplist")) {
      throw new Refused(
        "This color preset is in a binary form that Tethra cannot read. Export it from iTerm2 again: Settings > Profiles > Colors > Color Presets > Export.",
      );
    }
    const read = /^\s*</.test(plain)
      ? readITerm
      : /^[ \t]*["']?terminal_colors["']?[ \t]*:/m.test(plain)
        ? readWarp
        : readLines;
    const found = read(plain);
    const { background, ansi, accent, notes } = found;
    let { foreground } = found;
    if (contrastRatio(foreground, background) < GOOD_TEXT) {
      foreground = ensureContrast(background, foreground, LEAST_TEXT);
      notes.push("Its text was too close to its background to be read. Tethra makes it stronger.");
    }
    return {
      ok: true,
      notes,
      colours: {
        background,
        foreground,
        cursor: found.cursor ?? accent ?? foreground,
        selection: selectionOf(background, foreground, found.selection, accent ?? ansi[4]),
        ...(accent && { accent }),
        ansi,
      },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.message };
    throw error;
  }
}

/** The same for the bytes of a file, which may be no text at all. */
export function readThemeBytes(bytes: ArrayBuffer | Uint8Array): ThemeFileResult {
  if (bytes.byteLength > THEME_FILE_MAX) return { ok: false, reason: THEME_TOO_LARGE };
  // Colours are ASCII: a remark in an old encoding is no reason to refuse them.
  const text = new TextDecoder().decode(bytes);
  return text.includes("\0") && !text.startsWith("bplist")
    ? { ok: false, reason: NOT_A_THEME }
    : readThemeFile(text);
}
