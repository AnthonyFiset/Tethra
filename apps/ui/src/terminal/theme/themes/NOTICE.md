# Where the terminal themes come from

Tethra Dark and Tethra Light are Tethra's own and fall under the licence of this
repository.

The palettes below are other people's work. The files in this folder hold their
colour values and nothing else of theirs. Each value was compared with the
colours its author publishes for editors and terminals, as packed unchanged in
the npm package `@shikijs/themes` 3.23.0 (MIT). Solarized was also compared with
the presets that iTerm2 ships, which is where its cursor and selection are from.

| Theme | Author | Published at | Licence |
|---|---|---|---|
| Catppuccin Latte, Catppuccin Mocha | Catppuccin | https://github.com/catppuccin/vscode | MIT |
| Dracula | Dracula Theme | https://github.com/dracula/visual-studio-code | MIT |
| Gruvbox Dark, Gruvbox Light | Pavel Pertsev; editor theme by jdinhify | https://github.com/jdinhify/vscode-theme-gruvbox | MIT |
| Nord | Sven Greb | https://github.com/nordtheme/visual-studio-code | MIT |
| Solarized Dark, Solarized Light | Ethan Schoonover | https://github.com/altercation/solarized | MIT |
| Tokyo Night | enkia | https://github.com/enkia/tokyo-night-vscode-theme | MIT |

Two things differ from the originals:

- Where a selection is translucent in the original, the file has the opaque
  colour it makes on the theme's background.
- A cursor an author gives no colour for has the text's colour.

Colours that would be hard to read are adjusted when they are drawn
(`../textColours.ts`, `../resolve.ts`), never in these files.

To add a theme, compare every value with its author's own published file, give
its `source` in the file, and add it to the table above. A test holds the two
together.

## The MIT licence

The palettes are used under these terms, with the copyright of the authors
named above:

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
