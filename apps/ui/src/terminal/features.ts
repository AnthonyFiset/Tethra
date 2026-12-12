/**
 * The seam between a terminal and the features built on it. A feature is a
 * function that is handed a `FeatureContext` when the terminal is created and
 * registers what it needs (parser handlers, key handling, link providers)
 * through it. Feature modules never import registry.ts: what they need from
 * the terminal arrives in the context.
 */

import type { Terminal } from "@xterm/xterm";
import type { InputLane } from "./inputLane";
import { installNotices, pushNotice, type NoticeInput } from "./notices";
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

/**
 * The value of one preference. This is the only place the terminal core
 * reads a preference; until these are stored it returns each one's default.
 */
export function termPref<K extends keyof TermCorePrefs>(
  name: K,
): TermCorePrefs[K] {
  return PREF_DEFAULTS[name];
}

export interface FeatureContext {
  sessionId: string;
  terminal: Terminal;
  /** Everything a feature writes to the PTY goes through the lane. */
  lane: InputLane;
  /** Tell the user something about this session. */
  notify(notice: Omit<NoticeInput, "sessionId">): void;
  /** The shell's state as of the output parsed so far. */
  prompt(): Readonly<PromptState>;
  pref<K extends keyof TermCorePrefs>(name: K): TermCorePrefs[K];
  /** Register something to dispose when the terminal is disposed. */
  onDispose(d: { dispose(): void }): void;
}

/** What only the terminal's owner can supply; the rest is filled in here. */
export type FeatureHost = Pick<
  FeatureContext,
  "sessionId" | "terminal" | "lane" | "onDispose"
>;

/** In this fixed order; a feature may rely on the ones before it. */
const FEATURES: Array<(ctx: FeatureContext) => void> = [
  installPromptState,
  installNotices,
];

/** Install every feature on a new terminal and return the context they share. */
export function installFeatures(host: FeatureHost): FeatureContext {
  const ctx: FeatureContext = {
    ...host,
    notify: (notice) => pushNotice({ ...notice, sessionId: host.sessionId }),
    prompt: () => getPromptState(host.sessionId),
    pref: termPref,
  };
  for (const install of FEATURES) install(ctx);
  return ctx;
}
