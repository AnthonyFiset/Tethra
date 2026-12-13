/**
 * The signs of what can be done with a block, for the overlay, which makes its
 * elements itself, and for the menu. Both draw from this one list, so an action
 * has the same sign wherever it is offered.
 *
 * Lines of 1.4 in a box of 14 by 14, in the colour of the text around them.
 */

export type BlockIconName = "copyCommand" | "copyOutput" | "copyBlock" | "rerun" | "more" | "toStart" | "toEnd";

export const BLOCK_ICON_BOX = 14;

export const BLOCK_ICONS: Record<BlockIconName, string> = {
  // The prompt's chevron and the line typed at it, on a sheet.
  copyCommand: "M2.5 2h9v10h-9z M5 5l2 2-2 2 M7.8 9.2h1.7",
  // Lines of text on a sheet.
  copyOutput: "M2.5 2h9v10h-9z M5 4.9h4 M5 7h4 M5 9.1h2.4",
  // Two sheets.
  copyBlock: "M4.8 4.8h7v7.2h-7z M9.2 4.8V2H2.2v7.2h2.6",
  // Around, and once more.
  rerun: "M11.6 7a4.6 4.6 0 1 1-1.5-3.4 M11.7 1.6v2.7H9",
  more: "M3 7h.01 M7 7h.01 M11 7h.01",
  // Up, to a line.
  toStart: "M2.8 2.2h8.4 M7 12V5 M3.9 7.9L7 4.8l3.1 3.1",
  // Down, to a line.
  toEnd: "M2.8 11.8h8.4 M7 2v7 M3.9 6.1L7 9.2l3.1-3.1",
};

/** Dots are drawn as points with round ends, and have to be wider than lines. */
export const blockIconWidth = (name: BlockIconName): number => (name === "more" ? 2 : 1.4);

const SVG = "http://www.w3.org/2000/svg";

/** The sign as an element, for chrome that makes its elements itself. */
export function drawBlockIcon(name: BlockIconName): SVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${BLOCK_ICON_BOX} ${BLOCK_ICON_BOX}`);
  svg.setAttribute("class", "tethra-block-icon");
  svg.setAttribute("stroke-width", String(blockIconWidth(name)));
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", BLOCK_ICONS[name]);
  svg.appendChild(path);
  return svg;
}
