/** Apply window material prefs (Track B). Chrome translucency; terminal stays opaque. */

import {
  getChromeOpacity,
  getMaterialPref,
  getTerminalOpacity,
  type MaterialPref,
} from "./prefs";
import {
  windowApplyMaterial,
  windowMaterialCapabilities,
  type MaterialApplyResult,
  type MaterialCapabilities,
} from "./ipc";

/**
 * The chrome's surface steps as an opaque window shows them: the values of
 * the stylesheet's `--color-<step>` tokens (a test holds the two together).
 */
const SOLID = {
  base: "#0d0d0d",
  surface: "#141414",
  elevated: "#1b1b1b",
  hover: "#222222",
  active: "#2a2a2a",
} as const;

function rgba(hex: string, alpha: number): string {
  const raw = hex.replace("#", "");
  const n = Number.parseInt(raw, 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * The custom properties a window material sets on the root element, by name:
 * the chrome's surface steps, solid for an opaque window and see-through at
 * `chromeOpacity` percent for the others.
 *
 * Only the chrome's. A value set on the root element beats every stylesheet,
 * so the terminal's background is left to the terminal theme, which is
 * always opaque.
 */
export function materialTokens(
  kind: MaterialPref,
  chromeOpacity: number,
): Record<string, string> {
  if (kind === "opaque") {
    return {
      "--color-base": SOLID.base,
      "--color-surface": SOLID.surface,
      "--color-elevated": SOLID.elevated,
      "--color-hover": SOLID.hover,
      "--color-active": SOLID.active,
    };
  }
  const chromeA = chromeOpacity / 100;
  return {
    "--color-base": rgba(SOLID.base, chromeA * 0.88),
    "--color-surface": rgba(SOLID.surface, chromeA),
    "--color-elevated": rgba(SOLID.elevated, Math.min(1, chromeA + 0.04)),
    "--color-hover": rgba(SOLID.hover, Math.min(1, chromeA + 0.06)),
    "--color-active": rgba(SOLID.active, Math.min(1, chromeA + 0.08)),
  };
}

/** Sync CSS tokens for chrome translucency. The terminal keeps its theme's solid background. */
export function applyMaterialCss(
  kind: MaterialPref = getMaterialPref(),
  chromeOpacity: number = getChromeOpacity(),
  terminalOpacity: number = getTerminalOpacity(),
): void {
  const root = document.documentElement;
  root.dataset.material = kind;

  const translucent = kind !== "opaque";
  const chromeA = translucent ? chromeOpacity / 100 : 1;
  // Terminal stays fully opaque by default (WebGL-safe); slider reserved for later.
  const termA = translucent ? Math.max(chromeA, terminalOpacity / 100) : 1;
  void termA;

  for (const [name, value] of Object.entries(materialTokens(kind, chromeOpacity))) {
    root.style.setProperty(name, value);
  }
  document.body.style.backgroundColor = translucent ? "transparent" : SOLID.base;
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
