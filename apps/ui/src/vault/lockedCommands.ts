/**
 * The commands of the menu bar that work while the vault is locked.
 *
 * The bar is the system's, and it is there above the lock screen too, with its
 * shortcuts. A command that is not on this list does nothing then: it would
 * open the settings or the palette over the lock screen, start a terminal
 * behind it, or type into one. New commands are therefore refused until
 * somebody puts them here.
 *
 * Copy, Paste and Select All are for the fields of the lock screen. On the Mac
 * the menu takes Cmd+V before the page does, so a master password from a
 * password manager gets into its field in no other way. The handler gives them
 * nothing else to work on.
 */
const WORKS_WHILE_LOCKED: ReadonlySet<string> = new Set([
  "app.check_updates",
  "edit.copy",
  "edit.paste",
  "edit.select_all",
  "file.new_window",
  "help.docs",
  "help.issue",
  "help.release_notes",
]);

/** Whether a menu command may do its work while the vault is locked. */
export function worksWhileLocked(commandId: string): boolean {
  return WORKS_WHILE_LOCKED.has(commandId);
}
