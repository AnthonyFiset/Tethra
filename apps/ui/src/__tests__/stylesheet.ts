// Reads the app's stylesheet for tests that hold code and stylesheet together.
import { readFileSync } from "node:fs";

// The runner starts every test in the repository root.
export const STYLESHEET = "apps/ui/src/styles.css";

export function readStylesheet(): string {
  return readFileSync(STYLESHEET, "utf8");
}

function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * The custom properties declared in the stylesheet's `@theme` block, by name.
 * A value keeps its own spelling, with runs of white space folded to one space.
 */
export function themeTokens(css: string = readStylesheet()): Record<string, string> {
  const plain = withoutComments(css);
  const start = plain.indexOf("@theme");
  const open = plain.indexOf("{", start);
  const close = plain.indexOf("}", open);
  if (start < 0 || open < 0 || close < 0) {
    throw new Error(`${STYLESHEET} has no @theme block`);
  }
  const tokens: Record<string, string> = {};
  for (const match of plain.slice(open + 1, close).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim().replace(/\s+/g, " ");
  }
  return tokens;
}

/**
 * The declarations of the first rule whose selector is exactly `selector`, by
 * property. For rules without nested blocks only.
 */
export function ruleDeclarations(
  selector: string,
  css: string = readStylesheet(),
): Record<string, string> | undefined {
  const plain = withoutComments(css);
  for (const match of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].trim().replace(/\s+/g, " ") !== selector) continue;
    const declarations: Record<string, string> = {};
    for (const part of match[2].split(";")) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      declarations[part.slice(0, colon).trim()] = part.slice(colon + 1).trim().replace(/\s+/g, " ");
    }
    return declarations;
  }
  return undefined;
}

/** The colours of the light window, by name. They stand over the ones of `themeTokens`. */
export function lightTokens(css: string = readStylesheet()): Record<string, string> {
  const light = ruleDeclarations(':root[data-appearance="light"]', css);
  if (!light) throw new Error(`${STYLESHEET} has no light set`);
  return light;
}
