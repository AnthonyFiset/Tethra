/**
 * The home directory in a path, for display.
 *
 * No computer says which directory is the home of the account a shell runs
 * as, but on macOS and Linux it has the account's name. Only that directory
 * becomes `~`: the home of somebody else is written out.
 */

/** Where the account `user` of another computer can have its home. */
export function homesOf(user: string): readonly string[] {
  if (!user || user.includes("/")) return [];
  return user === "root" ? ["/root", "/var/root"] : [`/home/${user}`, `/Users/${user}`];
}

/** `path` with `~` for the home directory it lies in. */
export function tildePath(path: string, homes: readonly string[]): string {
  for (const home of homes) {
    const base = home.replace(/\/+$/, "");
    if (base && (path === base || path.startsWith(`${base}/`))) return `~${path.slice(base.length)}`;
  }
  return path;
}

/** The name of a directory: the last part of its path. */
export function directoryName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? (path ? "/" : "");
}
