// Puts a theme to use: its custom properties go into the document through one
// generated style element, and every attached terminal is kept on it.
import type { ISearchOptions } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";

import type { ContrastPref } from "../../lib/prefs";
import { applyWeights } from "../font";
import { fenceLines } from "../font/fence";
import { alignColumns, measureAgain } from "../font/widths";
import { keepTextColoured, type TextColouring, type TextKeeper } from "./drawText";
import { paletteOf, type TerminalPalette } from "./palette";
import { CURSOR_BAR_WIDTH, resolveTheme } from "./resolve";
import { textColours, type TextColours } from "./textColours";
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
 * The same colours, read from `theme` at the moment each is used.
 *
 * The search addon keeps the object it is given and marks the matches anew
 * from it whenever the terminal's content changes. With fixed values, matches
 * marked before a change of theme would go on being marked in the old colours.
 */
export function liveSearchDecorations(theme: () => ResolvedTheme): SearchDecorations {
  const live = {} as SearchDecorations;
  for (const key of Object.keys(searchDecorationsFor(theme())) as (keyof SearchDecorations)[]) {
    Object.defineProperty(live, key, {
      enumerable: true,
      get: () => searchDecorationsFor(theme())[key],
    });
  }
  return live;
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
  /**
   * The themes to choose from. The first is used when the choice names none of
   * them. Read whenever the theme is needed: the list can change.
   */
  readonly themes: readonly TerminalThemeDef[];
  /** The stored choice: a theme id. Read whenever the theme is needed. */
  readonly themeId: () => string;
  /** How far the colours of text are moved so that it can be read. */
  readonly contrast: () => ContrastPref;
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
  contrast: ContrastPref;
  /**
   * How the colours of text are looked after: for each colour on its own, or,
   * in at least one terminal, by xterm's blunter rule. "not open" when no
   * terminal draws anything yet.
   */
  textColouring: TextColouring;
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
  /** The colours in use as plain data, the contrast preference included. */
  currentPalette(): TerminalPalette;
  /** Write the current theme into the document. Safe to call at any time, any number of times. */
  applyToDocument(): void;
  /**
   * Keep `terminal` on the current theme from now on, find matches included,
   * its text in colours that can be read (textColours.ts), its
   * right-to-left text between the lines around it (font/fence.ts), its columns
   * straight (font/widths.ts) and its text in the chosen weight (font/index.ts). Returns the way to stop.
   * Attaching a terminal that is already attached changes nothing and returns
   * the same function.
   */
  attach(terminal: Terminal): () => void;
  /** Read the choice again and bring the document and every attached terminal to it. */
  refresh(): void;
  /**
   * Have every attached terminal measure its font again. xterm measures a
   * character where it first appears and keeps the width. The bundled font
   * comes in several files, each fetched with the first character that needs
   * it, so the first italic word, or the first Greek one, is measured in the
   * font that stands in until the file is there.
   */
  remeasure(): void;
  /** Call `listener` after the theme in use has changed; returns the way to stop. */
  onChange(listener: (theme: ResolvedTheme) => void): () => void;
  /** Call `listener` after the palette has changed: another theme, or another contrast. */
  onPaletteChange(listener: (palette: TerminalPalette) => void): () => void;
  debugState(): AppearanceDebugState;
}

/** Tells listeners when a value is another one than before. */
function announcer<T>(initial: T) {
  let announced = initial;
  const listeners = new Set<{ readonly call: (value: T) => void }>();
  return {
    count: () => listeners.size,
    listen(listener: (value: T) => void): () => void {
      const entry = { call: listener };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    announce(value: T): void {
      if (value === announced) return;
      announced = value;
      for (const listener of [...listeners]) {
        // A listener that ran before this one may have changed the value
        // again. Everyone has heard of that change by now; to go on would
        // leave the rest with the value that was replaced.
        if (announced !== value) return;
        // Or it may have ended this one.
        if (!listeners.has(listener)) continue;
        try {
          listener.call(value);
        } catch (error) {
          // One failing listener must not keep the others from hearing.
          console.error("appearance: a theme listener threw", error);
        }
      }
    },
  };
}

/**
 * An appearance over `source`. The app has one (index.ts); a test makes its
 * own with themes, a choice and a document of its choosing.
 */
export function createAppearance(source: AppearanceSource): Appearance {
  if (source.themes.length === 0) throw new Error("an appearance needs at least one theme");

  // A choice that names no theme (one removed since it was stored, or not
  // shipped yet) falls back without touching the stored value, so the choice
  // comes back to life if the theme returns.
  const current = (): ResolvedTheme => {
    const id = source.themeId();
    return resolveTheme(source.themes.find((def) => def.id === id) ?? source.themes[0]);
  };

  const palette = (): TerminalPalette => paletteOf(current(), source.contrast());

  const themeListeners = announcer(current());
  const paletteListeners = announcer(palette());

  /** The colours of text in use. Asked for once for every piece of text drawn. */
  let inks: TextColours = textColours(current(), source.contrast());

  // Terminals are held weakly: one that is dropped without being detached
  // can still be collected.
  const attached = new WeakMap<Terminal, { readonly detach: () => void; readonly text: TextKeeper }>();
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
  function follow(terminal: Terminal): { readonly detach: () => void; readonly text: TextKeeper } {
    const ref = new WeakRef(terminal);
    terminal.options.cursorWidth = CURSOR_BAR_WIDTH;
    const lowerActiveMatch = liftActiveMatch(terminal, current);
    const removeFences = fenceLines(terminal);
    const leaveColumns = alignColumns(terminal);
    const text = keepTextColoured(terminal, () => inks);
    const detach = () => {
      // Already detached, and perhaps attached again since.
      if (attached.get(terminal) !== following) return;
      attached.delete(terminal);
      refs.delete(ref);
      lowerActiveMatch();
      removeFences();
      leaveColumns();
      text.stop();
    };
    const following = { detach, text };
    refs.add(ref);
    attached.set(terminal, following);
    return following;
  }

  /** Bring the document, the attached terminals and the listeners to the current theme. */
  function sync(): void {
    const theme = current();
    inks = textColours(theme, source.contrast());
    const doc = source.document();
    if (doc) {
      writeThemeStyle(doc, theme.css);
      // The window around the terminal has one set of colours for light and one
      // for dark, and takes the one that goes with the theme (styles.css).
      const root = doc.documentElement as HTMLElement | undefined;
      if (root && root.dataset.appearance !== theme.def.appearance) {
        root.dataset.appearance = theme.def.appearance;
      }
    }
    for (const terminal of liveTerminals()) {
      // xterm compares by identity: a terminal already on this theme is left
      // alone, with no repaint.
      if (terminal.options.theme !== theme.xterm) {
        terminal.options.theme = theme.xterm;
        // The search addon marks its matches anew after a write, here with
        // none of the terminal's content touched (see liveSearchDecorations).
        terminal.write("");
      }
      applyWeights(terminal);
      attached.get(terminal)?.text.update();
    }
    themeListeners.announce(theme);
    paletteListeners.announce(palette());
  }

  return {
    listThemes: () => source.themes,
    currentTheme: current,
    currentPalette: palette,
    applyToDocument: sync,
    refresh: sync,

    remeasure() {
      for (const terminal of liveTerminals()) measureAgain(terminal);
    },

    attach(terminal) {
      const { detach } = attached.get(terminal) ?? follow(terminal);
      sync();
      return detach;
    },

    onChange: themeListeners.listen,
    onPaletteChange: paletteListeners.listen,

    debugState() {
      const theme = current();
      const element = source.document()?.getElementById(THEME_STYLE_ID);
      const terminals = liveTerminals();
      const colouring = terminals.map((terminal) => attached.get(terminal)?.text.how());
      return {
        themeId: theme.def.id,
        storedThemeId: source.themeId(),
        appearance: theme.def.appearance,
        contrast: source.contrast(),
        textColouring:
          colouring.find((how) => how === "xterm's minimum contrast") ??
          colouring.find((how) => how === "each colour") ??
          "not open",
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
        terminals: terminals.length,
        listeners: themeListeners.count() + paletteListeners.count(),
      };
    },
  };
}
