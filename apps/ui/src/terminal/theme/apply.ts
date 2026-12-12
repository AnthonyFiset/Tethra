// Puts a theme to use: its custom properties go into the document through one
// generated style element, and every attached terminal is kept on it.
import type { ISearchOptions } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";

import { fenceLines } from "../font/fence";
import { measureExactly } from "../font/widths";
import { resolveTheme } from "./resolve";
import type { ResolvedTheme, TerminalThemeDef } from "./types";

/** The id of the style element that carries the theme's custom properties. */
export const THEME_STYLE_ID = "tethra-theme";

/**
 * Make `css` the text of the document's theme style element, creating the
 * element on first use.
 *
 * A style element rather than inline properties on the root element: an
 * inline value beats every stylesheet, so nothing could override it. The
 * element sits outside every cascade layer, which is enough to win over the
 * app stylesheet's own defaults. Its text is only replaced when it differs,
 * so writing the same theme again costs no style recalculation.
 */
export function writeThemeStyle(doc: Document, css: string): void {
  let element = doc.getElementById(THEME_STYLE_ID);
  if (!element) {
    element = doc.createElement("style");
    element.id = THEME_STYLE_ID;
    doc.head.appendChild(element);
  }
  if (element.textContent !== css) element.textContent = css;
}

/** What the search addon needs to colour find matches. */
export type SearchDecorations = NonNullable<ISearchOptions["decorations"]>;

/** A theme's find colours in the shape the search addon takes them. */
export function searchDecorationsFor(theme: ResolvedTheme): SearchDecorations {
  const { match, matchBorder, active, activeBorder } = theme.search;
  return {
    matchBackground: match,
    matchBorder,
    matchOverviewRuler: matchBorder,
    activeMatchBackground: active,
    activeMatchBorder: activeBorder,
    activeMatchColorOverviewRuler: activeBorder,
  };
}

/**
 * Draws the find match the user is on in the theme's colours for it. Returns
 * the way to undo it.
 *
 * The search addon marks that match with a decoration and selects it as well,
 * and xterm paints a selection over every decoration that is not on its top
 * layer. The addon has no option for the layer, so without this the one match
 * the user is looking for looks like any selected text. Its text takes the
 * theme's own text colour, which the fill is chosen for (resolve.ts): on it,
 * red or grey output could not be read.
 *
 * The decoration is known by its fill. Any other passes through as it is.
 */
function liftActiveMatch(terminal: Terminal, theme: () => ResolvedTheme): () => void {
  const register = terminal.registerDecoration;
  terminal.registerDecoration = (options) => {
    const { def, search } = theme();
    const asked =
      options.backgroundColor === search.active
        ? { ...options, layer: "top" as const, foregroundColor: def.foreground }
        : options;
    return register.call(terminal, asked);
  };
  return () => {
    terminal.registerDecoration = register;
  };
}

/** Where an appearance gets its themes, the user's choice and its document. */
export interface AppearanceSource {
  /** The themes to choose from. The first is used when the choice names none of them. */
  readonly themes: readonly TerminalThemeDef[];
  /** The stored choice: a theme id. Read whenever the theme is needed. */
  readonly themeId: () => string;
  /** The document to write the theme into; undefined where there is none. */
  readonly document: () => Document | undefined;
}

/** What the dev bridge reports about the appearance of this window. */
export interface AppearanceDebugState {
  /** The theme in use. */
  themeId: string;
  /** The stored choice. It differs from `themeId` when it names no theme. */
  storedThemeId: string;
  appearance: "dark" | "light";
  /** The theme's `--term-bg`, `--term-fg` and `--term-accent`. */
  vars: { bg: string; fg: string; accent: string };
  /** Whether the document's theme style element holds the theme in use. */
  styleElement: "current" | "stale" | "missing" | "no document";
  /** Terminals attached and still alive. */
  terminals: number;
  /** Listeners waiting to hear of a change of theme. */
  listeners: number;
}

export interface Appearance {
  listThemes(): readonly TerminalThemeDef[];
  /** The theme the stored choice selects, resolved. */
  currentTheme(): ResolvedTheme;
  /** Write the current theme into the document. Safe to call at any time, any number of times. */
  applyToDocument(): void;
  /**
   * Keep `terminal` on the current theme from now on, find matches included,
   * its right-to-left text between the lines around it (font/fence.ts) and
   * its boxes as wide as their text (font/widths.ts). Returns the way to stop.
   * Attaching a terminal that is already attached changes nothing and returns
   * the same function.
   */
  attach(terminal: Terminal): () => void;
  /** Read the choice again and bring the document and every attached terminal to it. */
  refresh(): void;
  /** Call `listener` after the theme in use has changed; returns the way to stop. */
  onChange(listener: (theme: ResolvedTheme) => void): () => void;
  debugState(): AppearanceDebugState;
}

/**
 * An appearance over `source`. The app has one (index.ts); a test makes its
 * own with themes, a choice and a document of its choosing.
 */
export function createAppearance(source: AppearanceSource): Appearance {
  const themes = [...source.themes];
  if (themes.length === 0) throw new Error("an appearance needs at least one theme");
  const byId = new Map(themes.map((def) => [def.id, def]));

  // A choice that names no theme (one removed since it was stored, or not
  // shipped yet) falls back without touching the stored value, so the choice
  // comes back to life if the theme returns.
  const current = (): ResolvedTheme => resolveTheme(byId.get(source.themeId()) ?? themes[0]);

  /** The theme last announced to listeners. */
  let announced = current();
  const listeners = new Set<{ readonly call: (theme: ResolvedTheme) => void }>();

  // Terminals are held weakly: one that is dropped without being detached
  // can still be collected.
  const attached = new WeakMap<Terminal, () => void>();
  const refs = new Set<WeakRef<Terminal>>();

  function liveTerminals(): Terminal[] {
    const live: Terminal[] = [];
    for (const ref of refs) {
      const terminal = ref.deref();
      if (terminal) live.push(terminal);
      else refs.delete(ref);
    }
    return live;
  }

  /** Start keeping `terminal` on the theme; returns the way to stop. */
  function follow(terminal: Terminal): () => void {
    const ref = new WeakRef(terminal);
    const lowerActiveMatch = liftActiveMatch(terminal, current);
    const removeFences = fenceLines(terminal);
    const measureAsBefore = measureExactly(terminal);
    const detach = () => {
      // Already detached, and perhaps attached again since.
      if (attached.get(terminal) !== detach) return;
      attached.delete(terminal);
      refs.delete(ref);
      lowerActiveMatch();
      removeFences();
      measureAsBefore();
    };
    refs.add(ref);
    attached.set(terminal, detach);
    return detach;
  }

  /** Bring the document, the attached terminals and the listeners to the current theme. */
  function sync(): void {
    const theme = current();
    const doc = source.document();
    if (doc) writeThemeStyle(doc, theme.css);
    for (const terminal of liveTerminals()) {
      // xterm compares by identity: a terminal already on this theme is left
      // alone, with no repaint.
      terminal.options.theme = theme.xterm;
    }
    if (theme === announced) return;
    announced = theme;
    for (const listener of [...listeners]) {
      // A listener that ran before this one may have changed the theme again.
      // Everyone has heard of that change by now; to go on would leave the
      // rest with the theme that was replaced.
      if (announced !== theme) return;
      // Or it may have ended this one.
      if (!listeners.has(listener)) continue;
      try {
        listener.call(theme);
      } catch (error) {
        // One failing listener must not keep the others from hearing.
        console.error("appearance: a theme listener threw", error);
      }
    }
  }

  return {
    listThemes: () => themes,
    currentTheme: current,
    applyToDocument: sync,
    refresh: sync,

    attach(terminal) {
      const detach = attached.get(terminal) ?? follow(terminal);
      sync();
      return detach;
    },

    onChange(listener) {
      const entry = { call: listener };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },

    debugState() {
      const theme = current();
      const element = source.document()?.getElementById(THEME_STYLE_ID);
      return {
        themeId: theme.def.id,
        storedThemeId: source.themeId(),
        appearance: theme.def.appearance,
        vars: {
          bg: theme.vars["--term-bg"],
          fg: theme.vars["--term-fg"],
          accent: theme.vars["--term-accent"],
        },
        styleElement: !source.document()
          ? "no document"
          : !element
            ? "missing"
            : element.textContent === theme.css
              ? "current"
              : "stale",
        terminals: liveTerminals().length,
        listeners: listeners.size,
      };
    },
  };
}
