// The page's half of the glyph rig: the body of an async function that the
// WebKit probe runs in the mock UI. `arg` is {sheet, ...what it needs}. It
// opens a local terminal, writes a sheet of glyphs into the app's own xterm,
// has the probe take pictures, and returns where each row stands in them.
//
// Nothing of the app's fonts, stylesheet or renderer is replaced: what is
// photographed is what ships.
const ask = JSON.parse(arg);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const snap = (name) => window.webkit.messageHandlers.snap.postMessage(name);
const E = "\x1b";
const P = (code) => String.fromCodePoint(code);

// The page's own copies of the app's modules: Vite serves one instance per URL.
const registry = await import("/src/terminal/registry.ts");
const prefs = await import("/src/lib/prefs.ts");

const until = async (what, test) => {
  for (let turn = 0; turn < 100; turn += 1) {
    const found = test();
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`waited 10 s for ${what}`);
};
(await until("the button that opens a local terminal", () => document.querySelector('button[title="Open a terminal on this machine"]'))).click();
const t = await until("the terminal", () => window.__tethraTerm?.element && window.__tethraTerm);
await sleep(1800);
t.options.cursorBlink = false;

const write = (text) => new Promise((resolve) => t.write(text, resolve));
const rowEls = () => [...document.querySelector(".xterm-rows").children];
const dims = () => t._core._renderService.dimensions;
const cell = () => [dims().css.cell.width, dims().css.cell.height];
const boxes = (count) =>
  rowEls().slice(0, count).map((el) => {
    const box = el.getBoundingClientRect();
    return { x: box.left, y: box.top, h: box.height };
  });
// What Settings does when a slider moves.
const setFont = async (size, lineHeight, wait) => {
  prefs.setTerminalFontSize(size);
  prefs.setTerminalLineHeight(lineHeight);
  registry.applyTerminalPrefs();
  await sleep(wait);
  if (t.options.fontSize !== size) throw new Error(`the font size stayed ${t.options.fontSize}: this is another copy of registry.ts`);
};
const clear = () => write(`${E}[0m${E}[2J${E}[H`);
const repeat = (count, part) => Array.from({ length: count }, (_, index) => part(index)).join("");
const strongest = (colour) => Math.max(...[1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16)));

// The alternate screen with the cursor hidden: no block chrome, no prompt.
await write(`${E}[?1049h${E}[?25l`);
await clear();
await document.fonts.ready;

const out = {
  dpr: window.devicePixelRatio,
  width: window.innerWidth,
  family: t.options.fontFamily,
  // The strongest channel of the background and of the text: ink 0 and ink 1.
  ink: [strongest(t.options.theme.background), strongest(t.options.theme.foreground)],
  shots: {},
};

const SHEETS = {
  // Boxes in four styles, trees, junctions, blocks and shades, at every size
  // and line height asked for. The same strings are the replay scenario
  // "appearance-glyphs".
  async joins() {
    await write(ask.lines.join("\r\n"));
    for (const size of ask.sizes) {
      for (const lineHeight of ask.lineHeights) {
        await setFont(size, lineHeight, 450);
        const name = `${size}px-${lineHeight}`;
        out.shots[name] = { size, lineHeight, cell: cell(), rows: boxes(ask.lines.length) };
        await snap(name);
      }
    }
    await setFont(12.5, 1, 300);
    out.loaded = document.fonts.check('12.5px "Tethra Blocks"', P(0x2502) + P(0xe0b0));
    const context = document.createElement("canvas").getContext("2d");
    context.font = '12.5px "Tethra Blocks"';
    out.separator = context.measureText(P(0xe0b0)).width;
  },

  // Filled separators against the segments they belong to, at many fractions
  // of a pixel: lozenges in one colour on the background, chains of two.
  async caps() {
    const [right, left] = [P(0xe0b0), P(0xe0b2)];
    const lozenges = (colour) => repeat(22, () => `${E}[0;3${colour}m${left}${E}[4${colour}m  ${E}[0;3${colour}m${right}${E}[0m `);
    await write(
      [
        lozenges(2),
        lozenges(5),
        `${repeat(18, () => `${E}[44m  ${E}[0;34;100m${right}${E}[100m  ${E}[0;90;44m${right}`)}${E}[0m`,
        `${repeat(18, () => `${E}[44m  ${E}[0;90;44m${left}${E}[100m  ${E}[0;34;100m${left}`)}${E}[0m`,
      ].join("\r\n"),
    );
    for (const size of ask.sizes) {
      await setFont(size, 1, 400);
      const name = `${size}px`;
      out.shots[name] = { size, cell: cell(), cols: t.cols, rows: boxes(4) };
      await snap(name);
    }
  },

  // Vertical lines in every second column, the same in rows that the renderer
  // builds from one element and from many: plain, with text between, in
  // alternating colours, with bold text and with underlined gaps between.
  async columns() {
    for (const size of ask.sizes) {
      t.options.fontSize = size;
      t.options.lineHeight = 1;
      await sleep(120);
      let cols = Math.floor(1170 / t._core._charSizeService.width);
      cols -= (cols + ask.oddCount) % 2;
      t.resize(cols, 12);
      await sleep(150);
      const count = Math.floor(cols / 2) - 1;
      const indent = " ".repeat(ask.firstColumn);
      await clear();
      await write(
        [
          repeat(count, () => "│ "),
          repeat(count, () => "│o"),
          `${repeat(count, (i) => `${E}[${i % 2 ? 97 : 37}m│ `)}${E}[0m`,
          repeat(count, (i) => (i % 3 ? "│ " : `│${E}[1me${E}[0m`)),
          repeat(count, (i) => (i % 5 ? "│." : `${E}[4m│ ${E}[0m`)),
        ].map((row) => indent + row).join("\r\n"),
      );
      await sleep(200);
      const name = `${size}px`;
      out.shots[name] = { size, cell: cell(), cols, count, first: ask.firstColumn, rows: boxes(5) };
      await snap(name);
    }
  },

  // Two boxes as wide as the terminal, a file tree beside code in many
  // colours: do the corners stand over the sides? The same text in every run.
  async boxes() {
    if (ask.family) prefs.setTerminalFontFamily(ask.family);
    await setFont(ask.size, 1, 500);
    out.family = t.options.fontFamily;
    const WORDS = ["const", "let", "return", "await", "fn", "self", "match", "=>", "{", "}", "(", ")", "value", "index", '"text"', "42", "//", "Some", "None", "if", "else", "for", "in", "0..10", "|x|", "map", "&mut"];
    const COLOURS = [31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96];
    const ROWS = 30;
    for (const cols of ask.columns) {
      t.resize(cols, ROWS);
      await sleep(60);
      let seed = 7;
      const pick = (list) => list[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % list.length];
      const code = (width) => {
        let text = "";
        let used = 0;
        for (;;) {
          const word = pick(WORDS);
          if (used + word.length + 1 > width) return text + " ".repeat(width - used);
          text += `${E}[${pick(COLOURS)}m${word}${E}[0m `;
          used += word.length + 1;
        }
      };
      const left = Math.floor(cols * 0.28);
      const right = cols - left - 4;
      const grey = (text) => `${E}[90m${text}${E}[0m`;
      const lines = [grey(`╭${"─".repeat(left)}╮╭${"─".repeat(right)}╮`)];
      for (let row = 1; row < ROWS - 1; row += 1) {
        const name = `${"  ".repeat(row % 4)}${row % 4 ? "├── " : "> "}file_${row}.rs`.slice(0, left - 2);
        lines.push(`${grey("│")} ${name.padEnd(left - 1)}${grey("││")}${row % 3 === 0 ? " ".repeat(right) : code(right)}${grey("│")}`);
      }
      lines.push(grey(`╰${"─".repeat(left)}╯╰${"─".repeat(right)}╯`));
      await clear();
      await write(lines.join("\r\n"));
      await sleep(150);
      const name = `${ask.size}px-${cols}`;
      out.shots[name] = { size: ask.size, cell: cell(), sides: [0, left + 1, left + 2, cols - 1], rows: boxes(ROWS) };
      await snap(name);
    }
  },

  // Tables whose cells hold text that runs from right to left: the borders
  // stay in their columns whatever stands between them.
  async directions() {
    const HE = ["דניאל", "חיפה"];
    const AR = ["مريم", "القاهرة"];
    const DATA = [["name", "city", "42"], [...HE, "42"], [...AR, "37"], ["Anna", "Bern", "29"], [AR[0], "Bern", "31"], ["Bern", HE[1], "7"]];
    const at = (row, col) => `${E}[${row + 1};${col + 1}H`;
    const table = (row, cells, bar, style = "") =>
      `${at(row, 0)}${style}${[0, 12, 24, 32].map((col, i) => `${at(row, col)}${bar}${i < 3 ? `${at(row, col + 2)}${cells[i]}` : ""}`).join("")}${E}[0m`;
    const filled = (bar, background) => (cells, row) =>
      `${at(row, 0)}${cells.map((text) => `${E}[0m${bar}${E}[${background}m ${text}${" ".repeat(10 - text.length)}`).join("")}${E}[0m${bar}`;
    const dim = (gap) => (cells, row) =>
      `${at(row, 0)}${cells.map((text) => `${E}[0;2m│${E}[0m${gap}${text}${gap && " ".repeat(10 - text.length)}`).join("")}${E}[0;2m│${E}[0m`;
    const stacked = (...kinds) => kinds.flatMap((kind, k) => DATA.map((cells, i) => kind(cells, k * DATA.length + i))).join("");
    const MIX = ["\u{1f44d}", "e\u0301", "\u65e5\u672c", "\u{1f468}\u200d\u{1f469}", "\u2764\ufe0f", "a\u0308\u0301b"];
    const tables = {
      styles: stacked(
        (cells, row) => table(row, cells, "│"),
        (cells, row) => table(row, cells, "┃", `${E}[1m`),
        (cells, row) => table(row, cells, "█", `${E}[3m`),
        (cells, row) => table(row, cells, P(0xe0b0), `${E}[4m`),
      ) + `${at(24, 0)}├── ${HE[0]} ─── 12 ──┤`,
      mixed: MIX.flatMap((mark) => [[mark, HE[0]], [HE[1], mark], [`${mark} ${AR[0]}`, "42"], [mark, mark]])
        .map(([a, b], row) => table(row, [a, b, "42"], "│"))
        .join("") + table(24, [HE[0], HE[1], "7"], "│"),
      backgrounds: stacked(filled("│", 44), filled("│", 100), filled("││", 44), dim(" "), dim("")),
    };
    const LINE = /[─-▟\ue0a0-\ue0d4]/; // and the separators of Powerline
    // Where every line character is drawn, against the column it is stored in.
    // A place comes from the box of an element that holds line characters
    // alone; the characters inside a longer element WebKit places to a whole
    // pixel only, so one that is a pixel aside there is in its place.
    const misplaced = () => {
      const x0 = rowEls()[0].getBoundingClientRect().left;
      const width = cell()[0];
      let lines = 0;
      const wrong = [];
      for (let row = 0; row < 30; row += 1) {
        const line = t.buffer.active.getLine(t.buffer.active.baseY + row);
        const stored = [];
        for (let col = 0; col < line.length; col += 1) if (LINE.test(line.getCell(col).getChars())) stored.push(col);
        const drawn = [];
        const walk = document.createTreeWalker(rowEls()[row], NodeFilter.SHOW_TEXT);
        for (let node = walk.nextNode(); node; node = walk.nextNode()) {
          const alone = [...node.data].every((char) => LINE.test(char)) && node.parentElement.childNodes.length === 1;
          const left = node.parentElement.getBoundingClientRect().left;
          for (let i = 0; i < node.length; i += 1) {
            if (!LINE.test(node.data[i])) continue;
            const range = document.createRange();
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            drawn.push(
              alone
                ? { at: (left - x0) / width + i, slack: 0.15 }
                : { at: (range.getBoundingClientRect().left - x0) / width, slack: Math.max(0.15, 1.05 / width) },
            );
          }
        }
        drawn.sort((a, b) => a.at - b.at);
        lines += stored.length;
        stored.forEach((col, i) => {
          const { at, slack } = drawn[i] ?? { at: 999, slack: 0 };
          if (Math.abs(at - col) > slack) wrong.push(`row ${row}: the line of column ${col} is drawn at ${at.toFixed(2)}`);
        });
      }
      return { lines, wrong };
    };
    out.tables = [];
    for (const size of ask.sizes) {
      await setFont(size, 1, 400);
      for (const [name, text] of Object.entries(tables)) {
        await clear();
        await write(text);
        await sleep(350);
        out.tables.push({ name, size, state: "plain", ...misplaced() });
        t.select(0, 0, t.cols * 30);
        await sleep(250);
        out.tables.push({ name, size, state: "selected", ...misplaced() });
        t.clearSelection();
        await snap(`${name}-${size}px`);
      }
    }
  },

  // Text behind a border has the colour of text without one, also where the
  // terminal raises the contrast of a colour that is hard to read.
  async colours() {
    await write(`${E}[30mblack text${E}[0m\r\n${E}[30m│ black text │${E}[0m\r\n${E}[30m├── black text${E}[0m`);
    const read = () =>
      [0, 1, 2].map((row) => [...rowEls()[row].querySelectorAll("span")].filter((el) => /[a-z]/.test(el.textContent)).map((el) => getComputedStyle(el).color).join(" "));
    out.colours = {};
    for (const contrast of [1, 4.5]) {
      t.options.minimumContrastRatio = contrast;
      await sleep(400);
      out.colours[contrast] = read();
    }
    await snap("colours");
  },
};

await SHEETS[ask.sheet]();
return JSON.stringify(out);
