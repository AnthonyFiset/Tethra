// Puts a theme to use: its custom properties go into the document through one
// generated style element, and every attached terminal is kept on it.
import type { ISearchOptions } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";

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
   * Keep `terminal` on the current theme from now on. Returns the way to stop.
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
      // A listener that ran before this one may have ended it.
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
      let detach = attached.get(terminal);
      if (!detach) {
        const ref = new WeakRef(terminal);
        refs.add(ref);
        detach = () => {
          refs.delete(ref);
          attached.delete(terminal);
        };
        attached.set(terminal, detach);
      }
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
