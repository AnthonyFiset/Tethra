/**
 * Client-side preferences: one typed store over localStorage.
 *
 * Every preference has a name, a localStorage key under "tethra.", a default
 * and a rule for reading the stored string (`PREFS`). Code reads with
 * `getPref` (`usePref` in a component), writes with `setPref` and follows
 * changes with `subscribePref`; nothing else touches localStorage for a
 * preference. No secret is ever a preference: secrets live in the vault.
 *
 * Stored form: a boolean is "1" or "0", a number is its decimal string, a
 * choice is its name, text is itself. A stored string that cannot be read
 * gives the default and is left in storage as it is.
 *
 * Reading goes to storage every time, so a value written straight to
 * localStorage (a test harness presetting a profile, for instance) is seen
 * by the next read. Only subscribers are not told about such a write.
 *
 * A change made in one window reaches the others: the store names the key
 * on a BroadcastChannel and listens to that channel and to the `storage`
 * event. Only the key travels, never the value.
 *
 * `tethra.prefs.version` records which one-time migrations have run (see
 * `migratePrefs`). A profile without it is taken to be older than this
 * store, so a harness that presets font size 13 or line height 1.25 has to
 * set the version as well.
 */

import { useCallback, useSyncExternalStore } from "react";

// ─── Value types ────────────────────────────────────────────────────────────

const LANDINGS = ["launcher", "workspace"] as const;
const MATERIALS = ["opaque", "vibrant", "custom", "acrylic"] as const;
const CURSOR_STYLES = ["bar", "block", "underline"] as const;
const TERMINAL_ENGINES = ["auto", "native-metal", "xterm"] as const;
const CONTRAST_MODES = ["named", "all", "off"] as const;
const FONT_WEIGHTS = [300, 400, 500, 600] as const;
const FONT_WEIGHTS_BOLD = [600, 700, 800] as const;
const FONT_SMOOTHINGS = ["thin", "system"] as const;
const BELL_MODES = ["off", "visual", "sound"] as const;
const OSC52_MODES = ["off", "write", "readWrite"] as const;
const OPTION_KEYS = ["meta", "compose", "leftMeta", "rightMeta"] as const;
const LINK_OPENS = ["cmdClick", "click"] as const;
const FILE_EDITORS = ["textEditor", "vscode", "cursor", "zed", "finder"] as const;
const UNICODE_WIDTHS = ["legacy", "clusters"] as const;
const METAL_LAYERS = ["above", "below"] as const;
const BLOCK_SPACINGS = ["comfortable", "compact"] as const;
const NEW_TAB_FOLDERS = ["current", "home"] as const;
const OUTPUT_PLACES = ["box", "top"] as const;
const CLOSE_TAB_ON_EXIT = ["clean", "always", "never"] as const;
const CLOSE_RUNNING = ["ask", "detach", "end"] as const;

export type LandingPref = (typeof LANDINGS)[number];
/** Window chrome material. Opaque is the shipped default. */
export type MaterialPref = (typeof MATERIALS)[number];
export type CursorStylePref = (typeof CURSOR_STYLES)[number];
export type TerminalEnginePref = (typeof TERMINAL_ENGINES)[number];
/**
 * Which colours are kept readable: the 16 named ones, every colour, or none.
 */
export type ContrastPref = (typeof CONTRAST_MODES)[number];
export type FontWeightPref = (typeof FONT_WEIGHTS)[number];
export type FontWeightBoldPref = (typeof FONT_WEIGHTS_BOLD)[number];
/** "thin" is antialiased text, "system" what macOS draws by default. */
export type FontSmoothingPref = (typeof FONT_SMOOTHINGS)[number];
export type BellModePref = (typeof BELL_MODES)[number];
/** What a program may do with the clipboard through OSC 52. */
export type Osc52Pref = (typeof OSC52_MODES)[number];
/**
 * What the Option key does: Meta, the macOS symbol layer ("compose"), or Meta
 * on one side only.
 */
export type OptionKeyPref = (typeof OPTION_KEYS)[number];
export type LinkOpenPref = (typeof LINK_OPENS)[number];
/** What a file opens in whose path is clicked in a terminal; "finder" shows it there. */
export type FileEditorPref = (typeof FILE_EDITORS)[number];
export type UnicodeWidthsPref = (typeof UNICODE_WIDTHS)[number];
/** Whether the native terminal view sits above or below the web view. */
export type MetalLayerPref = (typeof METAL_LAYERS)[number];
/** An empty row between a command and the next prompt, or none. */
export type BlockSpacingPref = (typeof BLOCK_SPACINGS)[number];
/** Where output stands that does not fill the window: next to the prompt box, or at the top. */
export type OutputPlacePref = (typeof OUTPUT_PLACES)[number];
/** Where a new tab and a split start: in the folder of the tab in front, or at home. */
export type NewTabFolderPref = (typeof NEW_TAB_FOLDERS)[number];
/**
 * Close the tab when its shell ends: after a clean exit or when the user left
 * it, always, or never.
 */
export type CloseTabOnExitPref = (typeof CLOSE_TAB_ON_EXIT)[number];
/** Closing a tab whose program is still running: ask, keep it running, end it. */
export type CloseRunningPref = (typeof CLOSE_RUNNING)[number];

// ─── Keys and defaults ──────────────────────────────────────────────────────

const KEYS = {
  landing: "tethra.landing",
  fontSize: "tethra.terminal.fontSize",
  fontFamily: "tethra.terminal.fontFamily",
  fontFallback: "tethra.terminal.fontFallback",
  fontWeight: "tethra.terminal.fontWeight",
  fontWeightBold: "tethra.terminal.fontWeightBold",
  fontSmoothing: "tethra.terminal.fontSmoothing",
  lineHeight: "tethra.terminal.lineHeight",
  ligatures: "tethra.terminal.ligatures",
  cursorBlink: "tethra.terminal.cursorBlink",
  cursorStyle: "tethra.terminal.cursorStyle",
  scrollback: "tethra.terminal.scrollback",
  copyOnSelect: "tethra.terminal.copyOnSelect",
  blocksUi: "tethra.terminal.blocksUi",
  /** Off until the control-mode client has been reviewed. New tabs only. */
  tmuxControl: "tethra.terminal.tmuxControl",
  blockStickyHeader: "tethra.terminal.blockStickyHeader",
  blockSpacing: "tethra.terminal.blockSpacing",
  outputPlace: "tethra.terminal.outputPlace",
  terminalEngine: "tethra.terminal.engine",
  metalLayer: "tethra.terminal.metalLayer",
  /** Read by the migration only: `bellMode` took its place. */
  bell: "tethra.terminal.bell",
  bellMode: "tethra.terminal.bellMode",
  ownThemes: "tethra.theme.own",
  contrast: "tethra.terminal.contrast",
  osc52: "tethra.terminal.osc52",
  optionKey: "tethra.terminal.optionKey",
  confirmMultilinePaste: "tethra.terminal.confirmMultilinePaste",
  linkOpen: "tethra.terminal.linkOpen",
  fileEditor: "tethra.terminal.fileEditor",
  screenReaderMode: "tethra.terminal.screenReaderMode",
  unicodeWidths: "tethra.terminal.unicodeWidths",
  kittyKeyboard: "tethra.terminal.kittyKeyboard",
  inputSuggestions: "tethra.terminal.inputSuggestions",
  inputCompletionMenu: "tethra.terminal.inputCompletionMenu",
  terminalTheme: "tethra.theme.id",
  terminalThemeDark: "tethra.theme.dark",
  terminalThemeLight: "tethra.theme.light",
  followSystemTheme: "tethra.theme.followSystem",
  newTabFolder: "tethra.sessions.newTabFolder",
  closeTabOnExit: "tethra.sessions.closeTabOnExit",
  closeRunning: "tethra.sessions.closeRunning",
  restoreWorkspace: "tethra.sessions.restoreWorkspace",
  restoreHistoryRows: "tethra.sessions.restoreHistoryRows",
  clearTerminalsOnLock: "tethra.sessions.clearTerminalsOnLock",
  notifyWaiting: "tethra.notify.waiting",
  notifyDone: "tethra.notify.done",
  notifyFailed: "tethra.notify.failed",
  notifyOthers: "tethra.notify.others",
  idleLockSecs: "tethra.vault.idleLockSecs",
  material: "tethra.chrome.material",
  chromeOpacity: "tethra.chrome.opacity",
  terminalOpacity: "tethra.terminal.opacity",
  defaultShell: "tethra.shell.default",
  loginShell: "tethra.shell.login",
  assistOwnProvider: "tethra.assist.ownProvider",
  assistProxyNoticeSeen: "tethra.assist.proxyNotice",
} as const;

export const DEFAULTS = {
  landing: "launcher" as LandingPref,
  fontSize: 12.5,
  /** Must match @fontsource-variable/jetbrains-mono registered family. */
  fontFamily: "JetBrains Mono Variable",
  /** A second family for symbols the first lacks; empty for none. */
  fontFallback: "",
  fontWeight: 400 as FontWeightPref,
  fontWeightBold: 700 as FontWeightBoldPref,
  fontSmoothing: "thin" as FontSmoothingPref,
  /**
   * 1.0: full-screen programs draw for rows without extra space. The glyph
   * font joins lines and blocks from row to row at any value, but prompt
   * separators, diagonals and eighth blocks are as tall as the row only at 1.0.
   */
  lineHeight: 1,
  ligatures: false,
  cursorBlink: true,
  cursorStyle: "bar" as CursorStylePref,
  scrollback: 10_000,
  copyOnSelect: false,
  /**
   * Warp-style command bar & block headers with OSC 133 chrome.
   * Users can opt into direct terminal mode (no blocks) in Settings.
   */
  blocksUi: true,
  /** `tmux -CC`. Off: tmux draws the screen, which is the client tabs use today. */
  tmuxControl: false,
  blockStickyHeader: true,
  /** The shell leaves the row, so a tab keeps what it was opened with. */
  blockSpacing: "comfortable" as BlockSpacingPref,
  outputPlace: "box" as OutputPlacePref,
  terminalEngine: "auto" as TerminalEnginePref,
  metalLayer: "above" as MetalLayerPref,
  /** Whether `bellMode` is anything but "off"; kept for the old on/off control. */
  bell: false,
  bellMode: "off" as BellModePref,
  contrast: "named" as ContrastPref,
  osc52: "write" as Osc52Pref,
  optionKey: "meta" as OptionKeyPref,
  confirmMultilinePaste: true,
  linkOpen: "cmdClick" as LinkOpenPref,
  /** The program macOS has for plain text. */
  fileEditor: "textEditor" as FileEditorPref,
  screenReaderMode: false,
  unicodeWidths: "legacy" as UnicodeWidthsPref,
  kittyKeyboard: false,
  inputSuggestions: true,
  inputCompletionMenu: true,
  terminalTheme: "tethra-dark",
  terminalThemeDark: "tethra-dark",
  terminalThemeLight: "tethra-light",
  followSystemTheme: false,
  /** Themes added from files, as terminal/theme/ownThemes.ts writes them; empty for none. */
  ownThemes: "",
  newTabFolder: "current" as NewTabFolderPref,
  closeTabOnExit: "clean" as CloseTabOnExitPref,
  closeRunning: "ask" as CloseRunningPref,
  restoreWorkspace: true,
  restoreHistoryRows: 5000,
  clearTerminalsOnLock: false,
  notifyWaiting: true,
  notifyDone: false,
  notifyFailed: true,
  /** Tell this vault's other devices. Local notifications stay on their own toggles. */
  notifyOthers: true,
  /** 15 minutes — matches core DEFAULT_IDLE_LOCK. */
  idleLockSecs: 15 * 60,
  material: "opaque" as MaterialPref,
  chromeOpacity: 92,
  terminalOpacity: 100,
  defaultShell: "",
  loginShell: true,
  /** Advanced: a saved key replaces Tethra (built-in). */
  assistOwnProvider: false,
  /** The one-time notice that built-in Assist is not end-to-end encrypted. */
  assistProxyNoticeSeen: false,
};

export const IDLE_LOCK_OPTIONS: Array<{ secs: number; label: string }> = [
  { secs: 0, label: "Never" },
  { secs: 5 * 60, label: "5 minutes" },
  { secs: 15 * 60, label: "15 minutes" },
  { secs: 30 * 60, label: "30 minutes" },
  { secs: 60 * 60, label: "1 hour" },
  { secs: 4 * 60 * 60, label: "4 hours" },
];

// ─── How one preference is stored ───────────────────────────────────────────

export interface PrefSpec<T> {
  /** The localStorage key. */
  readonly key: string;
  /** The value when nothing readable is stored. */
  readonly def: T;
  /** The value a stored string stands for; undefined when it stands for none. */
  decode(raw: string): T | undefined;
  /** The string to store for a value; undefined when the preference cannot hold it. */
  encode(value: T): string | undefined;
}

/** A preference with a fixed list of values, in the order a control shows them. */
export interface ChoicePrefSpec<T> extends PrefSpec<T> {
  readonly options: readonly T[];
}

/** A numeric preference. A control uses the same range and step as the store. */
export interface NumberPrefSpec extends PrefSpec<number> {
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

/**
 * On or off, stored as "1" or "0" ("true" and "false" are read too). Any
 * other stored string reads as `other`, or as the default when that is not
 * given. Three preferences have always read such a string as off although
 * they default to on; they keep doing so.
 */
function flag(key: string, def: boolean, other?: boolean): PrefSpec<boolean> {
  return {
    key,
    def,
    decode(raw) {
      if (raw === "1" || raw === "true") return true;
      if (raw === "0" || raw === "false") return false;
      return other;
    },
    encode: (value) =>
      value === true ? "1" : value === false ? "0" : undefined,
  };
}

function choice<const T extends readonly string[]>(
  key: string,
  options: T,
  def: T[number],
): ChoicePrefSpec<T[number]> {
  const known = (value: string): T[number] | undefined =>
    options.find((option) => option === value);
  return { key, def, options, decode: known, encode: known };
}

/**
 * One of a few numbers. `blankIsZero` keeps an old habit of the idle-lock
 * preference, whose empty stored string has always read as 0.
 */
function numberChoice<const T extends readonly number[]>(
  key: string,
  options: T,
  def: T[number],
  blankIsZero = false,
): ChoicePrefSpec<T[number]> {
  // Returns the listed number, so a stored "-0" reads as 0.
  const known = (value: number): T[number] | undefined =>
    options.find((option) => option === value);
  return {
    key,
    def,
    options,
    decode: (raw) =>
      raw.trim() === "" && !blankIsZero ? undefined : known(Number(raw)),
    encode(value) {
      const match = known(value);
      return match === undefined ? undefined : String(match);
    },
  };
}

interface NumberRules {
  min: number;
  max: number;
  step: number;
  /** Decimal places a stored number is rounded to when read; as stored when absent. */
  readDecimals?: number;
  /**
   * A stored number outside the range reads as the nearest end, and an empty
   * string as zero, instead of the default. Only the two opacity preferences
   * have always read that way.
   */
  clampOnRead?: boolean;
}

/**
 * A number in a range. Writing clamps to the range and snaps to the step.
 * Reading does not snap: a value stored by an earlier version keeps reading
 * as it did, until the user changes it.
 */
function range(key: string, def: number, rules: NumberRules): NumberPrefSpec {
  const { min, max, step, readDecimals, clampOnRead = false } = rules;
  const clamp = (value: number): number => Math.min(max, Math.max(min, value));
  const scale = readDecimals === undefined ? undefined : 10 ** readDecimals;
  const rounded = (value: number): number =>
    scale === undefined ? value : Math.round(value * scale) / scale;
  return {
    key,
    def,
    min,
    max,
    step,
    decode(raw) {
      if (raw.trim() === "" && !clampOnRead) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value)) return undefined;
      if (clampOnRead) return clamp(rounded(value));
      // Tested before rounding: 999.6 is below a minimum of 1000.
      if (value < min || value > max) return undefined;
      return rounded(value);
    },
    encode(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      // toFixed removes the binary noise of the multiplication (1.15, not
      // 1.1500000000000001).
      const snapped = Number((Math.round(clamp(value) / step) * step).toFixed(4));
      return String(clamp(snapped));
    },
  };
}

/** Text stored and read exactly as given. */
function text(key: string, def: string): PrefSpec<string> {
  return {
    key,
    def,
    decode: (raw) => raw,
    encode: (value) => (typeof value === "string" ? value : undefined),
  };
}

/** The longest font name that is stored, in characters. */
export const FONT_NAME_MAX = 80;

/**
 * `name` without what could end a quoted string: quotes, backslashes and
 * control characters. Font names go into lists of names in quotes, and one
 * that breaks out of its quotes takes the whole list with it, the app's own
 * fonts behind it included.
 */
export function plainFontName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/["\\\u0000-\u001f\u007f]/g, "").trim();
}

/**
 * A font family name, written plain; an empty name means the default. One
 * longer than FONT_NAME_MAX is not stored: a part of it names another font. What is stored is read back as it is: whether the font
 * exists is decided where it is used, so a choice starts working when the
 * font is installed.
 */
function fontName(key: string, def: string): PrefSpec<string> {
  return {
    key,
    def,
    decode: (raw) => (raw === "" ? undefined : raw),
    encode(value) {
      if (typeof value !== "string") return undefined;
      const name = plainFontName(value);
      if (Array.from(name).length > FONT_NAME_MAX) return undefined;
      return name === "" ? def : name;
    },
  };
}

const THEME_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The id of a terminal theme. An id that no theme has is still a valid
 * preference: the theme module falls back, and the stored choice comes back
 * to life if the theme returns.
 */
function themeId(key: string, def: string): PrefSpec<string> {
  const valid = (value: string): string | undefined =>
    typeof value === "string" && value.length <= 64 && THEME_ID.test(value)
      ? value
      : undefined;
  return { key, def, decode: valid, encode: valid };
}

// ─── Every preference ───────────────────────────────────────────────────────

export const PREFS = {
  // App
  landing: choice(KEYS.landing, LANDINGS, DEFAULTS.landing),
  notifyWaiting: flag(KEYS.notifyWaiting, DEFAULTS.notifyWaiting, false),
  notifyDone: flag(KEYS.notifyDone, DEFAULTS.notifyDone),
  notifyFailed: flag(KEYS.notifyFailed, DEFAULTS.notifyFailed, false),
  notifyOthers: flag(KEYS.notifyOthers, DEFAULTS.notifyOthers, false),
  idleLockSecs: numberChoice(
    KEYS.idleLockSecs,
    IDLE_LOCK_OPTIONS.map((option) => option.secs),
    DEFAULTS.idleLockSecs,
    true,
  ),
  defaultShell: text(KEYS.defaultShell, DEFAULTS.defaultShell),
  loginShell: flag(KEYS.loginShell, DEFAULTS.loginShell),

  // Window chrome
  material: choice(KEYS.material, MATERIALS, DEFAULTS.material),
  chromeOpacity: range(KEYS.chromeOpacity, DEFAULTS.chromeOpacity, {
    min: 85,
    max: 100,
    step: 1,
    readDecimals: 0,
    clampOnRead: true,
  }),
  /** Stored and ignored: the terminal is always opaque. */
  terminalOpacity: range(KEYS.terminalOpacity, DEFAULTS.terminalOpacity, {
    min: 85,
    max: 100,
    step: 1,
    readDecimals: 0,
    clampOnRead: true,
  }),

  // Theme
  /** The theme in use when the system appearance is not followed. */
  terminalTheme: themeId(KEYS.terminalTheme, DEFAULTS.terminalTheme),
  /** The themes used for a dark and a light system appearance. */
  terminalThemeDark: themeId(KEYS.terminalThemeDark, DEFAULTS.terminalThemeDark),
  terminalThemeLight: themeId(KEYS.terminalThemeLight, DEFAULTS.terminalThemeLight),
  followSystemTheme: flag(KEYS.followSystemTheme, DEFAULTS.followSystemTheme),
  /** Read and written by the theme module only. */
  ownThemes: text(KEYS.ownThemes, DEFAULTS.ownThemes),
  contrast: choice(KEYS.contrast, CONTRAST_MODES, DEFAULTS.contrast),

  // Text
  fontFamily: fontName(KEYS.fontFamily, DEFAULTS.fontFamily),
  fontFallback: fontName(KEYS.fontFallback, DEFAULTS.fontFallback),
  fontSize: range(KEYS.fontSize, DEFAULTS.fontSize, { min: 10, max: 24, step: 0.5 }),
  lineHeight: range(KEYS.lineHeight, DEFAULTS.lineHeight, {
    min: 1,
    max: 2,
    step: 0.05,
    readDecimals: 2,
  }),
  fontWeight: numberChoice(KEYS.fontWeight, FONT_WEIGHTS, DEFAULTS.fontWeight),
  fontWeightBold: numberChoice(
    KEYS.fontWeightBold,
    FONT_WEIGHTS_BOLD,
    DEFAULTS.fontWeightBold,
  ),
  fontSmoothing: choice(KEYS.fontSmoothing, FONT_SMOOTHINGS, DEFAULTS.fontSmoothing),
  ligatures: flag(KEYS.ligatures, DEFAULTS.ligatures),

  // Terminal
  cursorStyle: choice(KEYS.cursorStyle, CURSOR_STYLES, DEFAULTS.cursorStyle),
  cursorBlink: flag(KEYS.cursorBlink, DEFAULTS.cursorBlink),
  scrollback: range(KEYS.scrollback, DEFAULTS.scrollback, {
    min: 1000,
    max: 100_000,
    step: 1,
    readDecimals: 0,
  }),
  copyOnSelect: flag(KEYS.copyOnSelect, DEFAULTS.copyOnSelect),
  terminalEngine: choice(KEYS.terminalEngine, TERMINAL_ENGINES, DEFAULTS.terminalEngine),
  /** A developer switch with no control in Settings. */
  metalLayer: choice(KEYS.metalLayer, METAL_LAYERS, DEFAULTS.metalLayer),
  bellMode: choice(KEYS.bellMode, BELL_MODES, DEFAULTS.bellMode),
  osc52: choice(KEYS.osc52, OSC52_MODES, DEFAULTS.osc52),
  optionKey: choice(KEYS.optionKey, OPTION_KEYS, DEFAULTS.optionKey),
  /** Pastes with control characters, or over 1 MiB, ask whatever this says. */
  confirmMultilinePaste: flag(
    KEYS.confirmMultilinePaste,
    DEFAULTS.confirmMultilinePaste,
  ),
  linkOpen: choice(KEYS.linkOpen, LINK_OPENS, DEFAULTS.linkOpen),
  /** The app names these editors the same way (open_file.rs), and knows which are installed. */
  fileEditor: choice(KEYS.fileEditor, FILE_EDITORS, DEFAULTS.fileEditor),
  screenReaderMode: flag(KEYS.screenReaderMode, DEFAULTS.screenReaderMode),
  /** No control in Settings. */
  unicodeWidths: choice(KEYS.unicodeWidths, UNICODE_WIDTHS, DEFAULTS.unicodeWidths),
  kittyKeyboard: flag(KEYS.kittyKeyboard, DEFAULTS.kittyKeyboard),

  // Command blocks and the command editor
  blocksUi: flag(KEYS.blocksUi, DEFAULTS.blocksUi, false),
  tmuxControl: flag(KEYS.tmuxControl, DEFAULTS.tmuxControl),
  blockStickyHeader: flag(KEYS.blockStickyHeader, DEFAULTS.blockStickyHeader),
  blockSpacing: choice(KEYS.blockSpacing, BLOCK_SPACINGS, DEFAULTS.blockSpacing),
  outputPlace: choice(KEYS.outputPlace, OUTPUT_PLACES, DEFAULTS.outputPlace),
  inputSuggestions: flag(KEYS.inputSuggestions, DEFAULTS.inputSuggestions),
  inputCompletionMenu: flag(KEYS.inputCompletionMenu, DEFAULTS.inputCompletionMenu),

  // Tabs and sessions
  newTabFolder: choice(KEYS.newTabFolder, NEW_TAB_FOLDERS, DEFAULTS.newTabFolder),
  closeTabOnExit: choice(KEYS.closeTabOnExit, CLOSE_TAB_ON_EXIT, DEFAULTS.closeTabOnExit),
  closeRunning: choice(KEYS.closeRunning, CLOSE_RUNNING, DEFAULTS.closeRunning),
  restoreWorkspace: flag(KEYS.restoreWorkspace, DEFAULTS.restoreWorkspace),
  /**
   * Rows of history asked back from the host when a tab is restored; 0 for
   * none. The range is wide on purpose: the code that restores applies its
   * own limit.
   */
  restoreHistoryRows: range(KEYS.restoreHistoryRows, DEFAULTS.restoreHistoryRows, {
    min: 0,
    max: 100_000,
    step: 1,
    readDecimals: 0,
  }),
  clearTerminalsOnLock: flag(KEYS.clearTerminalsOnLock, DEFAULTS.clearTerminalsOnLock),
  assistOwnProvider: flag(KEYS.assistOwnProvider, DEFAULTS.assistOwnProvider),
  assistProxyNoticeSeen: flag(KEYS.assistProxyNoticeSeen, DEFAULTS.assistProxyNoticeSeen),
} as const;

export type PrefName = keyof typeof PREFS;
export type PrefValue<K extends PrefName> =
  (typeof PREFS)[K] extends PrefSpec<infer T> ? T : never;

export const PREF_NAMES = Object.keys(PREFS) as PrefName[];

// ─── Migration ──────────────────────────────────────────────────────────────

/** What a store needs from Web Storage. */
export type PrefStorage = Pick<Storage, "getItem" | "setItem">;

export const PREFS_VERSION_KEY = "tethra.prefs.version";
export const PREFS_VERSION = 1;

/**
 * One-time rewrites of values stored by earlier versions. Runs when a store
 * is created and before it writes, does nothing once the version is
 * recorded, and gives the same storage however often it runs, so two
 * windows starting together are safe.
 *
 * Version 1: font size 13 and line height 1.25 were the defaults before
 * 0.5 and have been read as 12.5 and 1 ever since. They are now stored that
 * way once, which makes 13 and 1.25 values a user can choose again. The
 * on/off bell preference becomes `bellMode`.
 */
export function migratePrefs(storage: PrefStorage): void {
  const version = Number(storage.getItem(PREFS_VERSION_KEY));
  if (version >= PREFS_VERSION) return;

  // Number(), not a string test: "13.0" and " 13 " were remapped as well.
  if (Number(storage.getItem(KEYS.fontSize)) === 13) {
    storage.setItem(KEYS.fontSize, "12.5");
  }
  if (Number(storage.getItem(KEYS.lineHeight)) === 1.25) {
    storage.setItem(KEYS.lineHeight, "1");
  }
  const bell = storage.getItem(KEYS.bell);
  if (
    (bell === "1" || bell === "true") &&
    storage.getItem(KEYS.bellMode) === null
  ) {
    storage.setItem(KEYS.bellMode, "sound");
  }

  storage.setItem(PREFS_VERSION_KEY, String(PREFS_VERSION));
}

// ─── The store ──────────────────────────────────────────────────────────────

/** How a store reaches the other windows of the app. */
export interface PrefLinks {
  /** Tell the other windows that the value under `key` changed. */
  announce(key: string): void;
  /**
   * Have `changed` called when another window changed a key, or with null
   * when it cleared the storage.
   */
  listen(changed: (key: string | null) => void): void;
}

export interface PrefStore {
  get<K extends PrefName>(name: K): PrefValue<K>;
  /**
   * Store a value. A number is clamped and snapped first; a value the
   * preference cannot hold is ignored. Subscribers are told only when the
   * value they would read has changed.
   */
  set<K extends PrefName>(name: K, value: PrefValue<K>): void;
  /** Call `listener` with the name of each changed preference; returns the way to stop. */
  subscribe(
    names: PrefName | readonly PrefName[] | "*",
    listener: (name: PrefName) => void,
  ): () => void;
  /** Another window changed `key`, or cleared the storage (null). */
  changedElsewhere(key: string | null): void;
}

/**
 * Storage that never fails: what the real one refuses (private browsing, a
 * full quota, no storage at all) is kept in memory, so preferences still
 * work for the life of the window.
 */
function resilient(storage: PrefStorage | undefined): PrefStorage & {
  forget(key: string | null): void;
} {
  const held = new Map<string, string>();
  return {
    getItem(key) {
      const own = held.get(key);
      if (own !== undefined) return own;
      try {
        return storage?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      if (storage) {
        try {
          storage.setItem(key, value);
          held.delete(key);
          return;
        } catch {
          // Refused: keep it for this window.
        }
      }
      held.set(key, value);
    },
    forget(key) {
      if (key === null) held.clear();
      else held.delete(key);
    },
  };
}

const NAME_OF_KEY = new Map<string, PrefName>(
  PREF_NAMES.map((name) => [PREFS[name].key, name]),
);

/**
 * A preference store over `storage`. The app has one (below); a test makes
 * its own to stand for a second window or for storage that fails.
 */
export function createPrefStore(
  options: { storage?: PrefStorage; links?: PrefLinks } = {},
): PrefStore {
  const storage = resilient(options.storage);
  migratePrefs(storage);

  /** The stored string each preference was last read from, and its value. */
  const seen = new Map<PrefName, { raw: string | null; value: unknown }>();
  const subscriptions = new Set<{
    names: ReadonlySet<PrefName> | "*";
    /** The preferences that changed since this listener was last told. */
    owed: Set<PrefName>;
    listener: (name: PrefName) => void;
  }>();

  function read(name: PrefName): unknown {
    const spec = PREFS[name] as PrefSpec<unknown>;
    const raw = storage.getItem(spec.key);
    const last = seen.get(name);
    if (last !== undefined && last.raw === raw) return last.value;
    const value = raw === null ? spec.def : (spec.decode(raw) ?? spec.def);
    seen.set(name, { raw, value });
    // Any read can be the first to meet another window's change: a getter
    // called before the event arrives. The listeners are owed the news all
    // the same, and `tell` delivers it. Without `last` nobody has read or
    // subscribed to the preference in this window.
    if (last !== undefined && !Object.is(last.value, value)) {
      for (const subscription of subscriptions) {
        if (subscription.names === "*" || subscription.names.has(name)) {
          subscription.owed.add(name);
        }
      }
    }
    return value;
  }

  /** Call the listeners that have not heard of the latest change of `name`. */
  function tell(name: PrefName): void {
    read(name);
    for (const subscription of [...subscriptions]) {
      // A listener that ran before this one may have ended it.
      if (!subscriptions.has(subscription)) continue;
      // Not owed: nothing changed, or a listener that ran before this one
      // set the preference again and this one heard of it then.
      if (!subscription.owed.delete(name)) continue;
      try {
        subscription.listener(name);
      } catch (error) {
        // One failing listener must not keep the others from hearing.
        console.error(`prefs: a listener for "${name}" threw`, error);
      }
    }
  }

  const store: PrefStore = {
    get<K extends PrefName>(name: K): PrefValue<K> {
      return read(name) as PrefValue<K>;
    },

    set(name, value) {
      const spec = PREFS[name] as PrefSpec<unknown>;
      const raw = spec.encode(value);
      if (raw === undefined) return;
      // Storage that was cleared since this store was made has lost its
      // version, and a value written to it now would be migrated at the
      // next start: a size of 13 would come back as 12.5.
      migratePrefs(storage);
      const before = read(name);
      if (seen.get(name)?.raw !== raw) {
        storage.setItem(spec.key, raw);
        // Only the spelling changed ("true" became "1"): nothing to announce.
        if (!Object.is(read(name), before)) options.links?.announce(spec.key);
      }
      tell(name);
    },

    subscribe(names, listener) {
      const subscription = {
        names:
          names === "*"
            ? ("*" as const)
            : new Set<PrefName>(typeof names === "string" ? [names] : names),
        owed: new Set<PrefName>(),
        listener,
      };
      // Read now, so that a change made in another window is measured
      // against the value at the time of subscribing.
      for (const name of subscription.names === "*" ? PREF_NAMES : subscription.names) {
        read(name);
      }
      subscriptions.add(subscription);
      return () => {
        subscriptions.delete(subscription);
      };
    },

    changedElsewhere(key) {
      // The other window's value wins over one this window could not store.
      storage.forget(key);
      const names = key === null ? PREF_NAMES : [NAME_OF_KEY.get(key)];
      for (const name of names) {
        if (name !== undefined) tell(name);
      }
    },
  };

  options.links?.listen((key) => store.changedElsewhere(key));
  return store;
}

// ─── This window ────────────────────────────────────────────────────────────

/** The part of a `storage` event the store looks at. */
interface StorageChange {
  key: string | null;
  storageArea: unknown;
}

/** Where `storage` events come from: the window, or a stand-in under test. */
export interface StorageEvents {
  addEventListener(type: "storage", listener: (event: StorageChange) => void): void;
}

const CHANNEL_NAME = "tethra-prefs";

function windowStorageEvents(): StorageEvents | undefined {
  if (typeof window === "undefined") return undefined;
  if (typeof window.addEventListener !== "function") return undefined;
  return {
    addEventListener: (type, listener) => window.addEventListener(type, listener),
  };
}

function isLocalStorage(area: unknown): boolean {
  try {
    return area === window.localStorage;
  } catch {
    return false;
  }
}

/**
 * The two ways a window hears about another window's change: the channel,
 * and `storage` events from `events` (none when it is undefined). Either is
 * enough; a change heard twice is told to subscribers once, because the
 * second time the value is no longer new.
 */
export function windowLinks(events: StorageEvents | undefined): PrefLinks {
  let channel: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel === "function") {
      channel = new BroadcastChannel(CHANNEL_NAME);
      // Outside a browser an open channel would keep the process alive.
      (channel as { unref?: () => void }).unref?.();
    }
  } catch {
    channel = undefined;
  }
  return {
    announce(key) {
      try {
        channel?.postMessage({ key });
      } catch {
        // A closed channel: the storage event still reaches the others.
      }
    },
    listen(changed) {
      channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (typeof data !== "object" || data === null) return;
        const key = (data as { key?: unknown }).key;
        if (typeof key === "string") changed(key);
      });
      events?.addEventListener("storage", (event) => {
        if (isLocalStorage(event.storageArea)) changed(event.key);
      });
    },
  };
}

/**
 * localStorage, looked up on every call: it may be absent or refuse access,
 * and the store turns either into "kept in memory".
 */
const windowStorage: PrefStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

const store = createPrefStore({
  storage: windowStorage,
  links: windowLinks(windowStorageEvents()),
});

export function getPref<K extends PrefName>(name: K): PrefValue<K> {
  return store.get(name);
}

export function setPref<K extends PrefName>(name: K, value: PrefValue<K>): void {
  store.set(name, value);
}

export function resetPref(name: PrefName): void {
  store.set(name, PREFS[name].def);
}

export function subscribePref(
  names: PrefName | readonly PrefName[] | "*",
  listener: (name: PrefName) => void,
): () => void {
  return store.subscribe(names, listener);
}

/** The value of a preference, kept current while the component is mounted. */
export function usePref<K extends PrefName>(name: K): PrefValue<K> {
  const subscribe = useCallback(
    (changed: () => void) => subscribePref(name, changed),
    [name],
  );
  const read = (): PrefValue<K> => getPref(name);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Zoom: move the terminal font size by `delta` pixels, or back to the
 * default. Returns the size now in effect.
 */
export function adjustFontSize(delta: number | "reset"): number {
  setPref(
    "fontSize",
    delta === "reset" ? DEFAULTS.fontSize : getPref("fontSize") + delta,
  );
  return getPref("fontSize");
}

// ─── Named getters and setters ──────────────────────────────────────────────
// The names the app has always used. Each is the store under another name.

export function getLandingPref(): LandingPref {
  return getPref("landing");
}

export function setLandingPref(value: LandingPref): void {
  setPref("landing", value);
}

export function getTerminalFontSize(): number {
  return getPref("fontSize");
}

export function setTerminalFontSize(size: number): void {
  setPref("fontSize", size);
}

export function getTerminalLigatures(): boolean {
  return getPref("ligatures");
}

export function setTerminalLigatures(on: boolean): void {
  setPref("ligatures", on);
}

export function getTerminalCursorBlink(): boolean {
  return getPref("cursorBlink");
}

export function setTerminalCursorBlink(on: boolean): void {
  setPref("cursorBlink", on);
}

export function getTerminalCopyOnSelect(): boolean {
  return getPref("copyOnSelect");
}

export function setTerminalCopyOnSelect(on: boolean): void {
  setPref("copyOnSelect", on);
}

export function getTerminalBlocksUi(): boolean {
  return getPref("blocksUi");
}

export function setTerminalBlocksUi(on: boolean): void {
  setPref("blocksUi", on);
}

/** Draw tmux panes in Tethra (`tmux -CC`). Off, tmux draws the screen. New tabs only. */
export function getTmuxControl(): boolean {
  return getPref("tmuxControl");
}

export function subscribeTerminalBlocksUi(
  listener: (enabled: boolean) => void,
): () => void {
  return subscribePref("blocksUi", () => listener(getPref("blocksUi")));
}

export function getTerminalEnginePref(): TerminalEnginePref {
  return getPref("terminalEngine");
}

export function setTerminalEnginePref(value: TerminalEnginePref): void {
  setPref("terminalEngine", value);
}

export function getTerminalFontFamily(): string {
  return getPref("fontFamily");
}

export function setTerminalFontFamily(value: string): void {
  setPref("fontFamily", value);
}

export function getTerminalLineHeight(): number {
  return getPref("lineHeight");
}

export function setTerminalLineHeight(value: number): void {
  setPref("lineHeight", value);
}

export function getTerminalCursorStyle(): CursorStylePref {
  return getPref("cursorStyle");
}

export function setTerminalCursorStyle(value: CursorStylePref): void {
  setPref("cursorStyle", value);
}

export function getTerminalScrollback(): number {
  return getPref("scrollback");
}

export function setTerminalScrollback(value: number): void {
  setPref("scrollback", value);
}

export function getTerminalBell(): boolean {
  return getPref("bellMode") !== "off";
}

/** Off is off; on keeps a mode already chosen and otherwise means sound. */
export function setTerminalBell(on: boolean): void {
  if (!on) setPref("bellMode", "off");
  else if (getPref("bellMode") === "off") setPref("bellMode", "sound");
}

export function getNotifyWaiting(): boolean {
  return getPref("notifyWaiting");
}

export function setNotifyWaiting(on: boolean): void {
  setPref("notifyWaiting", on);
}

export function getNotifyDone(): boolean {
  return getPref("notifyDone");
}

export function setNotifyDone(on: boolean): void {
  setPref("notifyDone", on);
}

export function getNotifyFailed(): boolean {
  return getPref("notifyFailed");
}

export function getNotifyOthers(): boolean {
  return getPref("notifyOthers");
}

export function setNotifyOthers(on: boolean): void {
  setPref("notifyOthers", on);
}

export function setNotifyFailed(on: boolean): void {
  setPref("notifyFailed", on);
}

export function getDefaultShell(): string {
  return getPref("defaultShell");
}

export function setDefaultShell(value: string): void {
  setPref("defaultShell", value);
}

export function getLoginShell(): boolean {
  return getPref("loginShell");
}

/**
 * Whether a shell that starts now leaves an empty row between a command and
 * the next prompt. The row is there to set the blocks apart: none without them.
 */
export function getPromptRow(): boolean {
  return getPref("blocksUi") && getPref("blockSpacing") === "comfortable";
}

export function setLoginShell(on: boolean): void {
  setPref("loginShell", on);
}

export function getIdleLockSecs(): number {
  return getPref("idleLockSecs");
}

/** Whole seconds, never negative; a duration that is not offered is ignored. */
export function setIdleLockSecs(secs: number): void {
  setPref("idleLockSecs", Math.max(0, Math.round(secs)));
}

export function getMaterialPref(): MaterialPref {
  return getPref("material");
}

export function setMaterialPref(value: MaterialPref): void {
  setPref("material", value);
}

export function getChromeOpacity(): number {
  return getPref("chromeOpacity");
}

export function setChromeOpacity(value: number): void {
  setPref("chromeOpacity", value);
}

export function getTerminalOpacity(): number {
  return getPref("terminalOpacity");
}

export function setTerminalOpacity(value: number): void {
  setPref("terminalOpacity", value);
}

/** Every preference of the terminal that Settings has a control for, back to what it ships with. */
export function resetTerminalPrefs(): void {
  setTerminalFontSize(DEFAULTS.fontSize);
  setTerminalFontFamily(DEFAULTS.fontFamily);
  resetPref("fontWeight");
  setTerminalLineHeight(DEFAULTS.lineHeight);
  setTerminalLigatures(DEFAULTS.ligatures);
  setTerminalCursorBlink(DEFAULTS.cursorBlink);
  setTerminalCursorStyle(DEFAULTS.cursorStyle);
  setTerminalScrollback(DEFAULTS.scrollback);
  setTerminalCopyOnSelect(DEFAULTS.copyOnSelect);
  setTerminalBlocksUi(DEFAULTS.blocksUi);
  resetPref("tmuxControl");
  setTerminalEnginePref(DEFAULTS.terminalEngine);
  setTerminalBell(DEFAULTS.bell);
  resetPref("confirmMultilinePaste");
  resetPref("osc52");
  resetPref("optionKey");
  resetPref("linkOpen");
  resetPref("fileEditor");
  resetPref("newTabFolder");
  resetPref("closeTabOnExit");
  resetPref("closeRunning");
  resetPref("restoreHistoryRows");
  resetPref("blockStickyHeader");
  resetPref("inputSuggestions");
  resetPref("inputCompletionMenu");
  resetPref("screenReaderMode");
  resetPref("blockSpacing");
  resetPref("outputPlace");
}
