/**
 * Opening Settings at a row, from anywhere in the app.
 *
 * A row has an address: its section, a dot, its name, as in
 * "terminal.clipboard". A section alone ("terminal") is the top of that
 * section. `openSettings` takes an address and passes the request on:
 *
 *   - to the Settings dialog when it is on screen (`attachSettingsDialog`),
 *     which goes to the row;
 *   - otherwise to the app shell (`onOpenSettings`), which opens the dialog.
 *     The dialog then finds the request waiting for it and goes to the row.
 *
 * The app shell stays the only owner of whether Settings is open. It has to
 * know: it hides the native terminal view behind a dialog and closes
 * everything when the vault locks.
 */

export const SETTINGS_SECTIONS = [
  "general",
  "appearance",
  "terminal",
  "shell",
  "keyboard",
  "advanced",
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number];

/** The address of a section, or of a row in it. */
export type SettingsRow = SettingsSectionId | `${SettingsSectionId}.${string}`;

export interface SettingsTarget {
  section: SettingsSectionId;
  /** The address of the row to go to; absent for the top of the section. */
  row?: SettingsRow;
}

const ADDRESS = /^([a-z]+)(?:\.([A-Za-z][A-Za-z0-9]*))?$/;

/**
 * Where an address leads. One that names no section leads to General, as an
 * unknown section always has.
 */
export function settingsTarget(address: string): SettingsTarget {
  const match = typeof address === "string" ? ADDRESS.exec(address) : null;
  const section = SETTINGS_SECTIONS.find((id) => id === match?.[1]);
  if (!match || !section) return { section: "general" };
  return match[2] === undefined ? { section } : { section, row: `${section}.${match[2]}` };
}

/**
 * Whether a request names a row that is not among the rows on screen
 * (`shown`, by address). Some rows come and go: the opacity rows are there
 * only for a translucent window. Such a request ends at its section. Kept
 * until the row appeared, it would take the focus at that moment from the
 * very control that made the row appear.
 */
export function missingRow(target: SettingsTarget, shown: Iterable<string>): boolean {
  if (target.row === undefined) return false;
  for (const row of shown) {
    if (row === target.row) return false;
  }
  return true;
}

/**
 * Opens Settings for a request; returns false when it cannot be shown now
 * (the vault is locked, for instance).
 */
type Opener = (target: SettingsTarget) => boolean | void;
type Navigate = (target: SettingsTarget) => void;

/**
 * How long a request waits for the dialog to appear. Past it the request is
 * dropped, so that Settings opened by hand later does not jump to a row
 * somebody asked for long before.
 */
const WAIT_MS = 2000;

const openers = new Set<Opener>();
let dialog: Navigate | undefined;
let waiting: { target: SettingsTarget; since: number } | undefined;

/**
 * Show Settings at `row`. Returns whether anything will show it: false means
 * nothing in the app is listening, and the caller's control did nothing.
 */
export function openSettings(row: SettingsRow = "general"): boolean {
  const target = settingsTarget(row);
  if (dialog) {
    dialog(target);
    return true;
  }
  let opening = false;
  for (const open of [...openers]) {
    if (open(target) !== false) opening = true;
  }
  waiting = opening ? { target, since: Date.now() } : undefined;
  return opening;
}

/**
 * For the app shell: `open` is called with each request made while Settings
 * is closed, and opens it on `target.section`. Returns the way to stop.
 */
export function onOpenSettings(open: Opener): () => void {
  openers.add(open);
  return () => {
    openers.delete(open);
  };
}

/**
 * For the Settings dialog, while it is on screen: `navigate` is called with
 * the request that opened it, if one did, and with every later one. Returns
 * the way to detach, for when the dialog closes.
 */
export function attachSettingsDialog(navigate: Navigate): () => void {
  dialog = navigate;
  const request = waiting;
  waiting = undefined;
  if (request && Date.now() - request.since <= WAIT_MS) navigate(request.target);
  return () => {
    if (dialog === navigate) dialog = undefined;
  };
}
