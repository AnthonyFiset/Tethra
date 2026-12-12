/**
 * `colour` as the ink of a letter or a glyph. A host's colour is chosen on
 * one appearance and has to be seen on both: on the light one the text colour
 * is mixed in (`--tint-share` in styles.css), or a yellow letter would vanish.
 */
export function tintInk(colour: string): string {
  return `color-mix(in srgb, ${colour} var(--tint-share), var(--color-fg))`;
}

/** The colour of a host that has none of its own. */
export const DEFAULT_TINT = "var(--color-accent)";

/**
 * Stable hue from a tag string — for the glyph only.
 * Tile backgrounds stay neutral (`--color-elevated`).
 */
export function tagHue(tag: string): number {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

export function tagGroupColors(tag: string): { bg: string; fg: string } {
  const hue = tagHue(tag);
  return {
    bg: "var(--color-elevated)",
    fg: tintInk(`hsl(${hue} 55% 62%)`),
  };
}

/** Neutral tile + host accent on the letter (v0.5 home tiles). */
export function hostTileAvatarStyle(color: string | null | undefined): {
  backgroundColor: string;
  color: string;
} {
  return {
    backgroundColor: "var(--color-elevated)",
    color: tintInk(color ?? DEFAULT_TINT),
  };
}
