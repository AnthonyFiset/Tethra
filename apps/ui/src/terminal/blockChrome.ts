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
