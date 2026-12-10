/**
 * The seam between a terminal and the features built on it. A feature is a
 * function that is handed a `FeatureContext` when the terminal is created and
 * registers what it needs (parser handlers, key handling, link providers)
 * through it. Feature modules never import registry.ts: what they need from
 * the terminal arrives in the context.
 */

import type { Terminal } from "@xterm/xterm";
import { readClipboardText, writeClipboardText } from "../lib/ipc";
import { installOsc52 } from "./clipboardPolicy";
import type { InputLane } from "./inputLane";
import { dismissNotice, installNotices, pushNotice, type NoticeInput } from "./notices";
import { installPaste } from "./paste";
import {
  getPromptState,
  installPromptState,
  type PromptState,
} from "./promptState";

/** The preferences the terminal core enforces. */
export interface TermCorePrefs {
  /** What a program may do with the clipboard through OSC 52. */
  osc52: "off" | "write" | "readWrite";
  optionKey: "meta" | "compose" | "leftMeta" | "rightMeta";
  /** Ask before a multi-line paste into a program that runs it line by line. */
  confirmMultilinePaste: boolean;
  linkOpen: "cmdClick" | "click";
  screenReaderMode: boolean;
  unicodeWidths: "legacy" | "clusters";
  kittyKeyboard: boolean;
}

const PREF_DEFAULTS: TermCorePrefs = {
  osc52: "write",
  optionKey: "meta",
  confirmMultilinePaste: true,
  linkOpen: "cmdClick",
  screenReaderMode: false,
  unicodeWidths: "legacy",
  kittyKeyboard: false,
};

/** What was chosen while the app has been running, in place of a default. */
const chosen: Partial<TermCorePrefs> = {};

/**
 * The value of one preference. This is the only place the terminal core
 * reads a preference. They are not stored yet: each one has its default
 * until `setTermPref` changes it, and a change lasts while the app runs.
 */
export function termPref<K extends keyof TermCorePrefs>(
  name: K,
): TermCorePrefs[K] {
  const value: TermCorePrefs[K] | undefined = chosen[name];
  return value === undefined ? PREF_DEFAULTS[name] : value;
}

/** Change one preference. This is the only place the terminal core writes one. */
export function setTermPref<K extends keyof TermCorePrefs>(
  name: K,
  value: TermCorePrefs[K],
): void {
  chosen[name] = value;
}

/** The system clipboard, as a feature reaches it. */
export interface ClipboardAccess {
  /** The text on the clipboard; empty when it holds none or cannot be read. */
  readText(): Promise<string>;
  /** Resolves to whether the text is now on the clipboard. */
  writeText(text: string): Promise<boolean>;
}

// The native clipboard, through the app's clipboard plugin: the page's own
// navigator.clipboard is not reliable inside the app's web view.
const SYSTEM_CLIPBOARD: ClipboardAccess = {
  readText: readClipboardText,
  writeText: writeClipboardText,
};

/** A row of Settings that a notice can lead to. */
export type TerminalSettingsRow = "terminal.clipboard";

let settingsOpener: ((row: TerminalSettingsRow) => void) | undefined;

/**
 * Say how Settings is opened at a row. Until the app has said so, notices
 * offer no "Settings" action: a button that does nothing is worse than none.
 */
export function bindSettingsOpener(
  open: ((row: TerminalSettingsRow) => void) | undefined,
): void {
  settingsOpener = open;
}

/** The "Settings" action of a notice, leading to `row`, when there is a way there. */
export function settingsAction(row: TerminalSettingsRow): NoticeInput["action"] {
  const open = settingsOpener;
  return open ? { label: "Settings", run: () => open(row) } : undefined;
}

export interface FeatureContext {
  sessionId: string;
  terminal: Terminal;
  /** Everything a feature writes to the PTY goes through the lane. */
  lane: InputLane;
  /** Tell the user something about this session. */
  notify(notice: Omit<NoticeInput, "sessionId">): void;
  /** Take away this session's notice with that key, if it is on show. */
  dismissNotice(key: string): void;
  /** The shell's state as of the output parsed so far. */
  prompt(): Readonly<PromptState>;
  pref<K extends keyof TermCorePrefs>(name: K): TermCorePrefs[K];
  setPref<K extends keyof TermCorePrefs>(name: K, value: TermCorePrefs[K]): void;
  /** The system clipboard. A feature reaches it only through here. */
  clipboard: ClipboardAccess;
  /** A notice's route to a row of Settings; absent while there is none. */
  settingsAction(row: TerminalSettingsRow): NoticeInput["action"];
  /**
   * What the terminal's owner does once a paste has been written: what it
   * does after any input, and where it puts the keyboard.
   */
  afterPaste(): void;
  /** Register something to dispose when the terminal is disposed. */
  onDispose(d: { dispose(): void }): void;
}

/**
 * What only the terminal's owner can supply. It may also stand in for the
 * app's preferences and clipboard, as a test does; the rest is filled in here.
 */
export type FeatureHost = Pick<
  FeatureContext,
  "sessionId" | "terminal" | "lane" | "onDispose"
> &
  Partial<Pick<FeatureContext, "pref" | "setPref" | "clipboard" | "afterPaste">>;

/** In this fixed order; a feature may rely on the ones before it. */
const FEATURES: Array<(ctx: FeatureContext) => void> = [
  installPromptState,
  installNotices,
  installOsc52,
  installPaste,
];

/** Install every feature on a new terminal and return the context they share. */
export function installFeatures(host: FeatureHost): FeatureContext {
  const ctx: FeatureContext = {
    sessionId: host.sessionId,
    terminal: host.terminal,
    lane: host.lane,
    onDispose: host.onDispose,
    notify: (notice) => pushNotice({ ...notice, sessionId: host.sessionId }),
    dismissNotice: (key) => dismissNotice(host.sessionId, key),
    prompt: () => getPromptState(host.sessionId),
    pref: host.pref ?? termPref,
    setPref: host.setPref ?? setTermPref,
    clipboard: host.clipboard ?? SYSTEM_CLIPBOARD,
    settingsAction,
    afterPaste: host.afterPaste ?? (() => undefined),
  };
  for (const install of FEATURES) install(ctx);
  return ctx;
}
