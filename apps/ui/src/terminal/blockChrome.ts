/** How block chrome words times and paths. */

export function formatBlockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (minutes < 60) return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mrem = minutes % 60;
  return mrem > 0 ? `${hours}h ${mrem}m` : `${hours}h`;
}

export function shortenPath(cwd: string | undefined): string {
  if (!cwd) return "";
  const home = cwd.replace(/^\/Users\/[^/]+/, "~");
  return home.replace(/^\/home\/[^/]+/, "~");
}

/** Room a path gets in a block header, in characters. */
const HEADER_PATH_MAX = 32;

/**
 * A directory for a block header. A long path loses its start, not its end:
 * the directory the shell is in is named last, and what follows the path on
 * the line (branch, exit status, times) must stay in view. The cut is made
 * at a separator where there is one.
 */
export function headerPath(cwd: string | undefined): string {
  const chars = Array.from(shortenPath(cwd));
  if (chars.length <= HEADER_PATH_MAX) return chars.join("");
  let tail = chars.slice(chars.length - (HEADER_PATH_MAX - 1));
  const separator = tail.indexOf("/");
  if (separator > 0 && separator < tail.length - 1) tail = tail.slice(separator);
  return `…${tail.join("")}`;
}
