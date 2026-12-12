/**
 * What the Option key does for one key event. Pure: the caller keeps track of
 * which Option keys are down and applies the answer.
 */

export type OptionKeyPref = "meta" | "compose" | "leftMeta" | "rightMeta";

export interface OptionState {
  left: boolean;
  right: boolean;
}

/**
 * Update the state from every keydown and keyup the terminal sees,
 * modifier-only events included.
 */
export function trackOption(
  state: OptionState,
  ev: { type: string; code: string; altKey: boolean },
): void {
  if (ev.code === "AltLeft") state.left = ev.type === "keydown";
  else if (ev.code === "AltRight") state.right = ev.type === "keydown";
  if (!ev.altKey && ev.code !== "AltLeft" && ev.code !== "AltRight") {
    // The event itself says no Option is held: a keyup was missed, for example
    // because the window lost focus.
    state.left = false;
    state.right = false;
  }
}

export type OptionAction =
  /** Not an Option chord: leave the event to xterm unchanged. */
  | { kind: "none" }
  /**
   * Let macOS compose the character, dead keys included. xterm must run with
   * `macOptionIsMeta` off for this key.
   */
  | { kind: "compose" }
  /**
   * Send ESC followed by the base key. xterm must run with `macOptionIsMeta`
   * on for this key.
   */
  | { kind: "meta" }
  /** The layout puts an ASCII character on this Option chord: type it. */
  | { kind: "ascii"; char: string };

function metaWanted(pref: OptionKeyPref, state: OptionState): boolean {
  switch (pref) {
    case "meta":
      return true;
    case "compose":
      return false;
    case "leftMeta":
      // An unknown side (neither key seen) counts as left, the common key.
      return state.left || !state.right;
    case "rightMeta":
      return state.right && !state.left;
  }
}

export function optionAction(
  ev: {
    key: string;
    code: string;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
  },
  pref: OptionKeyPref,
  state: OptionState,
): OptionAction {
  if (!ev.altKey || ev.metaKey) return { kind: "none" };
  if (ev.code === "AltLeft" || ev.code === "AltRight") return { kind: "none" };
  if (!metaWanted(pref, state)) return { kind: "compose" };
  // Meta is wanted. On layouts that reach ASCII punctuation only through
  // Option (German @ [ ] { } | \ ~, UK #, ...) the composed key is one
  // printable ASCII character. A US layout never produces ASCII on the Option
  // layer, so this rule costs US users nothing.
  if (!ev.ctrlKey && ev.key.length === 1) {
    const c = ev.key.charCodeAt(0);
    if (c > 0x20 && c < 0x7f) return { kind: "ascii", char: ev.key };
  }
  return { kind: "meta" };
}
