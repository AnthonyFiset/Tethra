/** Apply window material prefs (Track B). Chrome translucency; terminal stays opaque. */

import { currentTheme } from "../terminal/theme";
import {
  getChromeOpacity,
  getMaterialPref,
  type MaterialPref,
} from "./prefs";
import {
  windowApplyMaterial,
  windowMaterialCapabilities,
  type MaterialApplyResult,
  type MaterialCapabilities,
} from "./ipc";

/**
 * The chrome's surface steps as an opaque window shows them, light and dark:
 * the values of the stylesheet's `--color-<step>` tokens (a test holds the
 * lists together).
 */
export const SOLID = {
  dark: {
    base: "#0d0d0d",
    surface: "#141414",
    elevated: "#1b1b1b",
    hover: "#222222",
    active: "#2a2a2a",
  },
  light: {
    base: "#f3f4f6",
    surface: "#fafafb",
    elevated: "#ffffff",
    hover: "#e3e6eb",
    active: "#d8dce3",
  },
} as const;

type Appearance = keyof typeof SOLID;

const STEPS = ["base", "surface", "elevated", "hover", "active"] as const;

/**
 * How solid each step is at a chrome opacity of 0 to 1. The lowest lets the
 * most through. On the light side less comes through: dark text on a light
 * surface loses its contrast to a dark window behind it sooner than light text
 * loses it to a light one, and whatever is behind, text has to be readable.
 */
const ALPHA: Record<Appearance, Record<(typeof STEPS)[number], (opacity: number) => number>> = {
  dark: {
    base: (opacity) => opacity * 0.88,
    surface: (opacity) => opacity,
    elevated: (opacity) => Math.min(1, opacity + 0.04),
    hover: (opacity) => Math.min(1, opacity + 0.06),
    active: (opacity) => Math.min(1, opacity + 0.08),
  },
  light: {
    base: (opacity) => opacity * 0.96,
    surface: (opacity) => opacity,
    elevated: (opacity) => Math.min(1, opacity + 0.04),
    hover: (opacity) => Math.min(1, opacity + 0.06),
    active: (opacity) => Math.min(1, opacity + 0.1),
  },
};

function rgba(hex: string, alpha: number): string {
  const raw = hex.replace("#", "");
  const n = Number.parseInt(raw, 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * The custom properties a see-through window material sets on the root
 * element, by name: the chrome's surface steps at `chromeOpacity` percent.
 * None for an opaque window, whose colours are the stylesheet's.
 *
 * Only the chrome's. A value set on the root element beats every stylesheet,
 * so the terminal's background is left to the terminal theme, which is
 * always opaque.
 */
export function materialTokens(
  kind: MaterialPref,
  chromeOpacity: number,
  appearance: Appearance = "dark",
): Record<string, string> {
  if (kind === "opaque") return {};
  return Object.fromEntries(
    STEPS.map((step) => [
      `--color-${step}`,
      rgba(SOLID[appearance][step], ALPHA[appearance][step](chromeOpacity / 100)),
    ]),
  );
}

/** Sync CSS tokens for chrome translucency. The terminal keeps its theme's solid background. */
export function applyMaterialCss(
  kind: MaterialPref = getMaterialPref(),
  chromeOpacity: number = getChromeOpacity(),
): void {
  const root = document.documentElement;
  root.dataset.material = kind;

  const tokens = materialTokens(kind, chromeOpacity, currentTheme().def.appearance);
  for (const step of STEPS) {
    const name = `--color-${step}`;
    if (name in tokens) root.style.setProperty(name, tokens[name]);
    else root.style.removeProperty(name);
  }
  document.body.style.backgroundColor = kind === "opaque" ? "" : "transparent";
}

export async function applyWindowMaterial(
  kind: MaterialPref = getMaterialPref(),
): Promise<MaterialApplyResult | undefined> {
  applyMaterialCss(kind);
  try {
    return await windowApplyMaterial(kind);
  } catch (error) {
    console.warn("window_apply_material failed", error);
    return undefined;
  }
}

export async function loadMaterialCapabilities(): Promise<MaterialCapabilities | undefined> {
  try {
    return await windowMaterialCapabilities();
  } catch {
    return undefined;
  }
}
