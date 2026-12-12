// What localStorage can hold after Tethra 0.5.1 has been used with every
// control in Settings moved off its default: each preference key that version
// wrote, in the spelling it wrote, and the app shell's own keys. Font size 13
// and line height 1.25 are the two values that version stored and then read
// as 12.5 and 1.

export const SHIPPED_PROFILE: Readonly<Record<string, string>> = {
  "tethra.landing": "workspace",
  "tethra.terminal.fontSize": "13",
  "tethra.terminal.fontFamily": "Cascadia Code",
  "tethra.terminal.lineHeight": "1.25",
  "tethra.terminal.ligatures": "1",
  "tethra.terminal.cursorBlink": "0",
  "tethra.terminal.cursorStyle": "underline",
  "tethra.terminal.scrollback": "50000",
  "tethra.terminal.copyOnSelect": "1",
  "tethra.terminal.blocksUi": "0",
  "tethra.terminal.engine": "native-metal",
  "tethra.terminal.bell": "1",
  "tethra.notify.waiting": "0",
  "tethra.notify.done": "1",
  "tethra.notify.failed": "0",
  "tethra.vault.idleLockSecs": "3600",
  "tethra.chrome.material": "vibrant",
  "tethra.chrome.opacity": "88",
  "tethra.terminal.opacity": "100",
  "tethra.shell.default": "/opt/homebrew/bin/fish",
  "tethra.shell.login": "0",
  // Not preferences: the app shell keeps these itself.
  "tethra.railHidden": "1",
  "tethra.openTabs": '[{"kind":"local"}]',
  "tethra.ptySize": '{"cols":120,"rows":40}',
};

/** The same profile after its first start on a version with the migration. */
export const SHIPPED_PROFILE_MIGRATED: Readonly<Record<string, string>> = {
  ...SHIPPED_PROFILE,
  "tethra.terminal.fontSize": "12.5",
  "tethra.terminal.lineHeight": "1",
  "tethra.terminal.bellMode": "sound",
  "tethra.prefs.version": "1",
};

/** Every key of `storage` with its value, sorted by key. */
export function contents(storage: Storage): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== null) entries.push([key, storage.getItem(key) ?? ""]);
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}
