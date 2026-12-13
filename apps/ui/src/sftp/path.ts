import { DISPLAY_MARK, displaySafe } from "../terminal/pure/displaySafe";
import { sizeText } from "../terminal/pure/sizeText";

/**
 * A name or a path as it is shown. Whoever made the file has chosen it, and a
 * name can hold characters that make it read like another one. For the host
 * and the disk it stays what it is.
 */
export function shownName(name: string): string {
  // Of a control character a sentence shows nothing, or a space; in a name it
  // is a difference.
  return displaySafe(name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, DISPLAY_MARK), 4096);
}

export function parentPath(path: string): string {
  if (!path || path === "." || path === "/") {
    return path || ".";
  }
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return normalized.startsWith("/") ? "/" : ".";
  }
  return normalized.slice(0, index);
}

export function joinPath(parent: string, name: string): string {
  if (!parent || parent === ".") {
    return name;
  }
  if (parent.endsWith("/")) {
    return `${parent}${name}`;
  }
  return `${parent}/${name}`;
}

/** A size as the rest of the app writes it, and a dash where there is none. */
export function formatBytes(value: number | bigint | null | undefined): string {
  return value === null || value === undefined ? "—" : sizeText(Number(value));
}

export function formatUnixTime(value: number | bigint | null | undefined): string {
  if (value === null || value === undefined) {
    return "—";
  }
  return new Date(Number(value) * 1000).toLocaleString();
}
