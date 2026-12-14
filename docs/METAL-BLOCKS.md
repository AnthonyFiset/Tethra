# Command blocks on the native Metal engine

Design only. Nothing in this document is implemented.

The owner decided on 2026-12-08 that the native Metal engine runs only when command blocks are off. Auto on macOS follows that: blocks on (the default) uses xterm.js. This note is the plan for lifting that limit. It does not change the decision. Shipping blocks on Metal still needs the owner to say so.

Done means the recorded sessions in `apps/ui/tests/replay` produce the same blocks on both engines, and `scripts/app-qa.mjs` passes on the native engine with blocks on. Until both are true, Auto keeps using xterm.js whenever blocks are on.

## What has to move

Today the page owns the blocks and the prompt box, and xterm.js owns the cells.

- A block starts at the first row of its prompt. Only the row that holds the typed command is covered by a header. The prompt rows above it stay readable. `apps/ui/src/terminal/blocks.ts` and `blockModel.ts` decide that. `headerText` breaks the command into rows, starting at column 2, so a cell of the terminal is a character of the header. Selection and find read that (`shownRows.ts`, `selectedText.ts`, `find.ts`), not `terminal.getSelection()`.
- The prompt box (`apps/ui/src/terminal/input/`) shows the shell's line. The shell owns the line and the cursor. Typed text goes through `inputLane.ts` in order.
- The native engine (`crates/terminal-metal`) draws cells with Metal and Core Text. It is not an `NSTextInputClient`. Keys are read from key events, so a dead key or an input method never reaches it. The view sits above the web content by default (`tethra.terminal.metalLayer` is `above`).

Two ways to put headers on that view:

1. **Draw them in the native renderer**, from a plan the page already computed.
2. **Draw them in the page**, over the native view.

## Draw the headers in the renderer

The page keeps the block model. When the set of visible headers changes, it sends a plan: for each covered row, the row index in the grid, the header text, the exit status, and the directory and branch if they fit. The renderer draws that text in those cells with the same atlas and the same cell size as the rest of the grid. The cells underneath stay in the terminal buffer, as they do for xterm, so copy and find keep asking `selectedText`.

A header is a row of the grid, so it scrolls when the grid scrolls. No second coordinate system.

The sticky header is the one exception. It is one extra band, drawn in the top row of the viewport, for the block that owns the first visible row. It is rebuilt when the viewport origin changes, not on every frame.

On a resize the page reflows the command with `headerText` at the new width and sends a new plan. The renderer does not wrap command text itself.

This matches the default stacking. The native view is above the web content, so the page cannot paint on the cells without putting the view behind the page.

## Draw the headers in the page

The block overlay (`blockOverlay.ts`) already does this for xterm. Doing it for Metal means the web content has to be above the native view (`metalLayer` `below`), transparent everywhere except the chrome, and scrolled in lockstep with the grid.

That is two layouts of the same cells. The v0.5 terminal bugs were about the page and the glyph grid disagreeing by a fraction of a pixel. A Retina scale makes that worse: the view's cells are in points times `backingScaleFactor`, and the page's overlay is in CSS pixels. They would have to be the same rectangle every frame, including while the user scrolls.

Hit testing splits too. A click on a header is the page. A click on a cell is AppKit. The seam moves when the sticky header moves.

This is the wrong first slice. It stays available if a later header needs something the atlas cannot draw (a menu, a tooltip). Those can be page UI anchored to a rectangle the engine reports, without the page drawing the header text.

## The prompt box

The prompt box stays the page's text field. The native view's frame is the grid only and stops above the box, the way the xterm viewport stops above it. The shell still owns the line. What is typed still goes through `inputLane.ts`.

The completion list and the command list stay in the page, opened against the box.

Putting the line inside the Metal view would mean a second editor and an `NSTextInputClient` on the view. That duplicates the box that already works, and it is a larger change than docking the existing box under the view.

## Input methods

The engine has none, and the grid does not gain them in these slices. Dead keys and Japanese, Chinese or Korean composition belong to the prompt box, which is a real text field in the web view. When that field is focused, the native view is not the key view.

When a full-screen program has the screen, the view takes keys as it does now. Composition in vim or less is not part of this work. Making the view an `NSTextInputClient` for that case is a separate change, after the box is in place, because it affects every key the program sees.

## tmux

Host and project tabs run in tmux. The shell's marks already arrive there, and the block model already draws no header when it cannot tell which rows a command owns. The native engine follows the same rule. `set_multiplexed` stays: bracketed paste and the widths tmux uses do not change because the headers moved.

The native engine does not fill the holes in fast tmux output. That is a separate problem (control mode, or the filler the xterm path has). Headers must not be drawn across a hole. If the block model says the rows are missing, the plan has no header there, on both engines.

## Cost per frame

The plan is tens of rows, not the grid. Upload it when the plan, the viewport origin, or the size changes. A frame in which the grid did not change draws no extra glyphs. The sticky header is one band. Header glyphs come from the atlas the cells already use.

Measure in the dev harness before and after: a quiet prompt, and a fling through a few thousand rows. The extra work has to be in the frames where the plan changed.

## Slices

Each slice keeps the 2026-12-08 default. A tab uses the native engine with blocks only when a test or a developer asks for that pair. Auto does not.

1. **Headers of finished commands on a local tab.** The plan covers finished blocks only. No sticky header, no menu, no prompt box. A local tab has no tmux holes.
2. **The sticky header and the block menu.** The menu stays in the page, anchored to the header rectangle the engine reports.
3. **The prompt box.** The view's frame shrinks. The existing box, completion list and command list dock under it. Input methods work in the box.
4. **Host tabs.** The same plan, with the multiplexed rules the xterm path already uses. Missing rows still get no header.

## Effort

The block model, header text, selection and the prompt box stay where they are. The new work is a plan sent to the engine, drawing that plan in the existing cell pipeline, shrinking the view's frame for the box, and a way for tests to open the native engine with blocks on without changing Auto.

The invasive part is the frame. The view's rectangle, the scrollbar and the page's layout of the box have to describe one pane. Getting that wrong clips a row or leaves a gap, which is the class of bug the padding rules in `geometry.rs` already exist to prevent.

Drawing the header text is smaller: it is more instances of the same glyphs, gated on the plan. The sticky header is one more of those, tied to the viewport origin the renderer already tracks.

Input methods are not a Metal change in these slices. They come from leaving the box in the web view.

## Risks

- **The default flips by accident.** Auto must keep returning xterm while blocks are on until the owner says otherwise. A test that wants both has to ask for that pair by name.
- **Header glyphs drift from the cells.** They have to use the cell size and the atlas, not a second font pass. The check is a pixel crop of a header against the row under it, the same way glyph work is judged now.
- **Copy reads the GPU.** It must keep reading `selectedText`. The header is a cover, not a different buffer.
- **People will expect an input method in vim.** These slices do not add one. The prompt box is the place composition works.
- **The sticky header on the alternate screen.** A full-screen program has no block header. The plan is empty while the other screen is up, on both engines.
- **tmux holes.** A header across rows the engine never received is a lie. The plan omits those rows.
- **The overlay as a shortcut.** Putting the web content above the view to reuse `blockOverlay.ts` reopens the pixel-jog bugs and splits clicks. Do not do it for the header text.
- **Two engines, two block lists.** The recorded sessions have to be applied to the native grid as well as to xterm. A difference in a header row fails that check. It is the same idea as the mark-parity step: one parser, two consumers.

## Test plan

- **Plan against the recordings.** For each scenario in `apps/ui/tests/replay`, feed the bytes to the native grid and to xterm, run the same block model, and compare the plan (command text, exit, covered row). They match, or the scenario names a known defect the same way the xterm replay does.
- **Selection.** A header row copies the command text from `selectedText`, including a selection that starts in the header and ends in the output.
- **Scroll.** A finished header moves with its row. The sticky header is the block that owns the top of the viewport, and it goes away when that block scrolls fully off.
- **Resize.** A wrapped command reflows at the new width and still starts at column 2. No row of the grid is clipped and none is doubled. Check a narrow window and a wide one.
- **Prompt box.** With the box docked, typing, a multi-line command, and an input method (a composed character, not only ASCII) arrive once, through the input lane. A full-screen program still gets keys from the view, and the box is out of the way.
- **Host tab.** A command whose rows the model cannot place has no header. A command it can place has the same header as xterm.
- **Frame time.** The dev harness shows no extra work on a frame where the plan did not change, and a fling through a long scrollback stays in the same band as the engine without headers.
- **The real app.** `scripts/app-qa.mjs` on a Mac, with the native engine and blocks asked for together: a command gets a block with its text, status and output; vim gives the screen back; a paste of two lines does not run unasked. The owner still has to use it before Auto changes. This document does not.
