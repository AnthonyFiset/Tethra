/**
 * The elements the replay harness looks for, in one list.
 *
 * `scripts/replay/page.js` drives the mock UI through these and nothing else.
 * Whoever renames a class or attribute named here updates this file in the
 * same change; the harness reads the list from the page
 * (`window.__tethraSelectors`), so it follows without an edit of its own.
 */
export const SELECTORS = {
  /** A saved host on the launcher; a click opens a session on it. */
  hostCard: "[data-tethra-host-card]",
  /** On the launcher: opens a terminal on this machine. */
  localTerminal: 'button[title="Open a terminal on this machine"]',
  /** The command input below the terminal. */
  promptInput: "textarea[data-tethra-prompt-input]",
  /** The element a terminal is drawn into. */
  terminalSurface: "[data-terminal-surface]",
  /** A question in front of the page, such as the one a paste can ask. */
  dialog: '[role="dialog"]',
  /** xterm.js: the box that is exactly the rows of the terminal. */
  xtermScreen: ".xterm-screen",
  /** The layer block chrome is drawn into, over the terminal. */
  overlayRoot: ".tethra-block-overlay-root",
  /** One block's chrome (header and what belongs to it). */
  blockGroup: ".tethra-block-chrome-group",
  /** The header drawn over a block's prompt row. */
  blockHeader: ".tethra-block-overlay-header",
  /** The command text inside a header. */
  blockHeaderCommand: ".tethra-block-header-cmd-text",
  /** Beside the command: exit status, directory, branch, duration, time. */
  blockHeaderMeta: ".tethra-block-header-meta-line",
  /** The header of a long command, kept at the top of the terminal. */
  blockSticky: ".tethra-block-sticky",
  /** An opaque cover over one terminal row. */
  blockBlank: ".tethra-block-overlay-blank",
  /** The line beside a command's rows; one of the classes below says how the
   * command ended. */
  blockRail: ".tethra-block-rail",
  /** The exit status of a failed command that has no header to say it. */
  blockStatusTag: ".tethra-block-status-tag",
  /** The list of the blocks; it has the keyboard while one is chosen. */
  blockList: ".tethra-block-list",
  /** One block in that list, over its rows. Chosen: `is-chosen`; where the
   * keyboard is: `is-current`. */
  blockOption: ".tethra-block-option",
  /** The prompt mark at the start of a header; one of the classes below says
   * what state its block is in. */
  blockHeaderMark: ".tethra-block-header-prompt",
  /** The block being typed, or still running. */
  markActiveClass: "is-active",
  /** A finished block whose command failed. */
  markFailedClass: "is-failed",
  /** A finished block whose command succeeded. */
  markOkClass: "is-ok",
} as const;

export type SelectorName = keyof typeof SELECTORS;
