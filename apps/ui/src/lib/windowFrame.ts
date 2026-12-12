/**
 * The parts of the window the page does not draw: its frame and buttons, the
 * native menus, the material behind a see-through window, and the colour that
 * shows while the window grows faster than the page.
 */
import { appearanceMode, currentTheme, onAppearanceChange } from "../terminal/theme";
import { setAppAppearance, setWindowBackground } from "./ipc";
import { applyMaterialCss, SOLID } from "./materials";
import { subscribePref } from "./prefs";

/**
 * Keep the frame of this window on the app's appearance from now on. Returns
 * the way to stop.
 *
 * While the app follows macOS the frame must not be set: it then has the
 * system's appearance, which is also where the page learns of a change.
 */
export function followAppearance(): () => void {
  let frame: "light" | "dark" | null | undefined;
  let ground: string | undefined;

  function follow(): void {
    const { appearance } = currentTheme().def;
    applyMaterialCss();

    const wanted = appearanceMode() === "system" ? null : appearance;
    if (wanted !== frame) {
      frame = wanted;
      setAppAppearance(wanted).catch((error: unknown) => {
        console.warn("the window frame did not take the appearance", error);
      });
    }
    const colour = SOLID[appearance].base;
    if (colour !== ground) {
      ground = colour;
      setWindowBackground(colour).catch((error: unknown) => {
        console.warn("the window did not take the background", error);
      });
    }
  }

  follow();
  const stops = [onAppearanceChange(follow), subscribePref("followSystemTheme", follow)];
  return () => {
    for (const stop of stops) stop();
  };
}
