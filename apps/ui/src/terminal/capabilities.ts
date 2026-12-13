/**
 * Which terminal behaviours the app implements.
 *
 * Several preferences (lib/prefs.ts) describe behaviour that lives in other
 * parts of the app. Settings shows the control for such a preference only
 * while its flag here is true, so a control never does nothing. The change
 * that makes the app honour a preference sets the flag, on the flag's own
 * line and nowhere else, and from then on the control appears.
 */
export interface TerminalCaps {
  /** The Option key does what `optionKey` says. */
  optionKey: boolean;
  /** A program's use of the clipboard (OSC 52) is limited by `osc52`. */
  osc52: boolean;
  /** A paste of several lines asks first when `confirmMultilinePaste` is on. */
  confirmPaste: boolean;
  /** Links open on the gesture `linkOpen` names. */
  linkOpen: boolean;
  /** A file whose path is clicked opens in what `fileEditor` says. */
  fileEditor: boolean;
  /** The terminal bell flashes or sounds as `bellMode` says. */
  bell: boolean;
  /** `screenReaderMode` turns the accessible text of the terminal on. */
  screenReaderMode: boolean;
  /** `kittyKeyboard` lets programs ask for the extended keyboard protocol. */
  kittyKeyboard: boolean;

  /** The caret of the command editor follows `cursorStyle` and `cursorBlink`. */
  promptCaretStyle: boolean;
  /** The command editor offers a suggestion while typing when `inputSuggestions` is on. */
  inputSuggestions: boolean;
  /** The command editor opens its completion menu when `inputCompletionMenu` is on. */
  inputCompletionMenu: boolean;

  /** A new tab and a split start in the folder that `newTabFolder` says. */
  newTabFolder: boolean;
  /** A tab whose shell ends closes as `closeTabOnExit` says. */
  closeTabOnExit: boolean;
  /** Closing a tab with a running program follows `closeRunning`. */
  closeRunning: boolean;
  /** The tabs of the last run come back at start when `restoreWorkspace` is on. */
  restoreWorkspace: boolean;
  /** A restored tab asks the host for `restoreHistoryRows` rows of history. */
  restoreHistoryRows: boolean;
  /** Locking the vault clears the terminals when `clearTerminalsOnLock` is on. */
  clearTerminalsOnLock: boolean;

  /** The header of a long command block stays in view when `blockStickyHeader` is on. */
  blockStickyHeader: boolean;
  /** The shell leaves an empty row between commands as `blockSpacing` says. */
  blockSpacing: boolean;
  /** Output that does not fill the window stands where `outputPlace` says. */
  outputPlace: boolean;
}

export const TERMINAL_CAPS: Readonly<TerminalCaps> = {
  // The terminal itself
  optionKey: true,
  osc52: true,
  confirmPaste: true,
  linkOpen: true,
  fileEditor: true,
  bell: false,
  screenReaderMode: true,
  kittyKeyboard: false,

  // The command editor
  promptCaretStyle: true,
  inputSuggestions: true,
  inputCompletionMenu: true,

  // Tabs and sessions
  newTabFolder: true,
  closeTabOnExit: true,
  closeRunning: true,
  restoreWorkspace: true,
  restoreHistoryRows: true,
  clearTerminalsOnLock: false,

  // Command blocks
  blockStickyHeader: true,
  blockSpacing: true,
  outputPlace: true,
};
