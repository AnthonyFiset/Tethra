// The themes a user has added from files, as they are stored: a name and
// colours for each, and nothing else of the file. Pure: the stored text goes
// in and comes out, and everything in it is checked again when it is read.
import { luminance } from "./color";
import { displaySafe } from "../pure/displaySafe";
import type { ThemeColours } from "./readThemeFile";
import type { TerminalThemeDef } from "./types";
import { themeProblems } from "./validate";

/** How many are kept. Each is a card in Settings. */
export const OWN_THEMES_MAX = 24;

/** The longest name, in characters. */
const NAME_MAX = 48;

/** What the id of every such theme starts with. No theme of the app's own does. */
const PREFIX = "own-";

const SOURCE = { author: "a file of yours", licence: "its author's" } as const;

/** Whether a theme came from a file. */
export function isOwnTheme(id: string): boolean {
  return id.startsWith(PREFIX);
}

/** A name as it may be shown. Somebody else can have chosen it. */
const shownName = (name: string): string => displaySafe(name, NAME_MAX).trim() || "Theme";

/** A theme is called what its file is called. */
export function themeNameOf(fileName: string): string {
  const bare = fileName
    .slice(fileName.search(/[^/\\]*$/))
    .replace(/\.(?:ya?ml|itermcolors|conf|theme|txt)$/i, "");
  return shownName(bare);
}

/**
 * The id of the theme with that name. The same name gives the same id, so a
 * file that is added again takes the place of what it was, and a choice of it
 * comes back to life.
 */
export function ownThemeId(name: string): string {
  const words = name.toLowerCase().match(/[a-z0-9]+/g)?.join("-").slice(0, 32).replace(/-$/, "");
  // Names without Latin letters, and those that differ in anything else.
  let hash = 0x811c9dc5;
  for (let at = 0; at < name.length; at++) {
    hash = Math.imul(hash ^ name.charCodeAt(at), 0x01000193) >>> 0;
  }
  return `${PREFIX}${words ? `${words}-` : ""}${hash.toString(16).padStart(8, "0")}`;
}

/** The theme of a file. It is dark or light by its background. */
export function ownTheme(name: string, colours: ThemeColours): TerminalThemeDef {
  const { background, foreground, cursor, selection, accent, ansi } = colours;
  return {
    id: ownThemeId(name),
    name,
    appearance: luminance(background) < luminance(foreground) ? "dark" : "light",
    source: SOURCE,
    background,
    foreground,
    cursor,
    selection,
    ...(accent && { accent }),
    ansi,
  };
}

/** One theme out of storage, or nothing when it is not one. */
function restored(entry: unknown): TerminalThemeDef | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { name, colours } = entry as { name?: unknown; colours?: unknown };
  if (typeof name !== "string" || typeof colours !== "object" || colours === null) return undefined;
  if (!Array.isArray((colours as { ansi?: unknown }).ansi)) return undefined;
  try {
    const def = ownTheme(shownName(name), colours as ThemeColours);
    return themeProblems(def).length === 0 ? def : undefined;
  } catch {
    return undefined; // not a colour
  }
}

/** Reads the stored text; gives the same object for a theme that has not changed. */
export function createOwnThemes(): (raw: string) => readonly TerminalThemeDef[] {
  let last: { raw: string; themes: readonly TerminalThemeDef[] } = { raw: "", themes: [] };
  let known = new Map<string, TerminalThemeDef>();
  return (raw) => {
    if (raw === last.raw) return last.themes;
    let entries: unknown;
    try {
      entries = JSON.parse(raw);
    } catch {
      entries = undefined;
    }
    const now = new Map<string, TerminalThemeDef>();
    const byId = new Map<string, TerminalThemeDef>();
    for (const entry of Array.isArray(entries) ? entries.slice(0, OWN_THEMES_MAX) : []) {
      const key = JSON.stringify(entry);
      const def = known.get(key) ?? restored(entry);
      if (!def || byId.has(def.id)) continue;
      now.set(key, def);
      byId.set(def.id, def);
    }
    known = now;
    last = { raw, themes: [...byId.values()] };
    return last.themes;
  };
}

/** The text to store for `themes`. */
export function storedOwnThemes(themes: readonly TerminalThemeDef[]): string {
  if (themes.length === 0) return "";
  return JSON.stringify(
    themes.map(({ name, background, foreground, cursor, selection, accent, ansi }) => ({
      name,
      colours: { background, foreground, cursor, selection, ...(accent && { accent }), ansi },
    })),
  );
}
