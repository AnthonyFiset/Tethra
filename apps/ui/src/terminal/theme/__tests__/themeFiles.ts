// Theme files in the public formats of other terminals, with colours made up
// for these tests.

/** Dark, with the keys in the order Warp's own documentation gives them. */
export const WARP_DARK = `# a comment
name: Harbour Night
accent: "#4fb3d9"
cursor: "#ffd166"
background: "#10202b"
foreground: '#dfe9ee'
details: darker
terminal_colors:
  bright:
    black: "#4c6472"
    blue: "#7cc4ff"
    cyan: "#8be8e5"
    green: "#a5e887"
    magenta: "#e3a6f5"
    red: "#ff8f87"
    white: "#ffffff"
    yellow: "#ffe08a"
  normal:
    black: "#0a151c"
    blue: "#4d9de0"
    cyan: "#4bc0c8"
    green: "#7bc96f"
    magenta: "#c678dd"
    red: "#ef5b5b"
    white: "#c8d6de"
    yellow: "#e9c46a"
`;

/** Light, with a gradient for its background and a picture. */
export const WARP_LIGHT = `background_image:
  path: shore.jpg
  opacity: 60
accent: { left: "#0b7285", right: "#1971c2" }
background:
  top: "#fdfaf3"
  bottom: "#f3ead7"
foreground: "#2b3a42"
details: lighter
terminal_colors:
  normal:
    black: "#2b3a42"
    red: "#c92a2a"
    green: "#2b8a3e"
    yellow: "#b36b00"
    blue: "#1864ab"
    magenta: "#862e9c"
    cyan: "#0b7285"
    white: "#d8cfbd"
  bright:
    black: "#68757c"
    red: "#e03131"
    green: "#2f9e44"
    yellow: "#c77700"
    blue: "#1971c2"
    magenta: "#9c36b5"
    cyan: "#0c8599"
    white: "#fffdf8"
`;

const part = (hex: string, at: number) =>
  (Number.parseInt(hex.slice(1 + 2 * at, 3 + 2 * at), 16) / 255).toFixed(10);

/** A colour preset as iTerm2 exports it. */
export function iTermPreset(
  colours: Readonly<Record<string, string>>,
  space = "sRGB",
): string {
  const entries = Object.entries(colours).map(
    ([name, hex]) => `	<key>${name}</key>
	<dict>
		<key>Alpha Component</key>
		<real>1</real>
		<key>Blue Component</key>
		<real>${part(hex, 2)}</real>
		<key>Color Space</key>
		<string>${space}</string>
		<key>Green Component</key>
		<real>${part(hex, 1)}</real>
		<key>Red Component</key>
		<real>${part(hex, 0)}</real>
	</dict>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries.join("\n")}
</dict>
</plist>
`;
}

const sixteen = (colours: readonly string[]) =>
  Object.fromEntries(colours.map((hex, index) => [`Ansi ${index} Color`, hex]));

export const ITERM_LIGHT_COLOURS = {
  ...sixteen([
    "#3b3a36", "#b3261e", "#2f7d32", "#8a6100", "#1f5fa8", "#8b3a8f", "#17727a", "#cfcabd",
    "#77736a", "#d0342c", "#3a9440", "#a87400", "#2c74c7", "#a64bab", "#1d8a94", "#ffffff",
  ]),
  "Background Color": "#f7f4ec",
  "Foreground Color": "#3b3a36",
  "Cursor Color": "#b3261e",
  "Cursor Text Color": "#ffffff",
  "Selection Color": "#d9e4f2",
  "Selected Text Color": "#000000",
};

export const ITERM_DARK_COLOURS = {
  ...sixteen([
    "#14120f", "#e5564a", "#8fb573", "#e0a84a", "#6f9fd8", "#c58ad0", "#6cc0b8", "#d8d2c4",
    "#625c50", "#ff7d70", "#a9d48a", "#f7c469", "#8fbcf2", "#dfa6ea", "#8adbd2", "#ffffff",
  ]),
  "Background Color": "#1d1a16",
  "Foreground Color": "#e4ded0",
  "Cursor Color": "#f7c469",
  "Selection Color": "#473d2c",
};

/** `palette` as kitty and as Ghostty write a theme. */
export function keyValueThemes(
  background: string,
  foreground: string,
  ansi: readonly string[],
): { kitty: string; ghostty: string } {
  return {
    kitty: [
      "## name: made up for a test",
      `background            ${background}`,
      `foreground            ${foreground}`,
      "selection_foreground  none",
      "cursor                none",
      ...ansi.map((hex, index) => `color${index}   ${hex}`),
    ].join("\n"),
    ghostty: [
      ...ansi.map((hex, index) => `palette = ${index}=${hex}`),
      `background = ${background.slice(1)}`,
      `foreground = ${foreground.slice(1)}`,
      "cursor-color = #ff00aa",
      "font-family = Some Font",
    ].join("\n"),
  };
}
