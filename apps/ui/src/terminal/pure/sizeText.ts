/**
 * Sizes and counts as they are written in the terminal's own messages:
 * "2.3 MB", "14 lines", "1,204 characters".
 */

const UNITS = ["KB", "MB", "GB"];

/**
 * A number of bytes for a reader: binary units, at most one decimal, and none
 * where it would be ".0" ("1 MB", "2.3 MB", "512 bytes").
 */
export function sizeText(bytes: number): string {
  const size = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  if (size < 1024) return countText(size, "byte");
  let value = size / 1024;
  let unit = 0;
  // 1023.96 KB would be written "1024 KB": it is 1 MB.
  while (unit < UNITS.length - 1 && Math.round(value * 10) / 10 >= 1024) {
    value /= 1024;
    unit += 1;
  }
  return `${String(Math.round(value * 10) / 10)} ${UNITS[unit]}`;
}

/** "1 line", "14 lines", "1,204 characters": the count with its noun. */
export function countText(count: number, noun: string): string {
  const grouped = String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${grouped} ${noun}${count === 1 ? "" : "s"}`;
}

/** How many characters `text` holds: code points, so a surrogate pair is one. */
export function characterCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** The size of `text` in UTF-8, without making the bytes. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
