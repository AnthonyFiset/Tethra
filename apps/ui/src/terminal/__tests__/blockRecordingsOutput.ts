// Sessions recorded like those of ./blockRecordingsShell.ts and
// ./blockRecordingsTmux.ts (a real zsh 5.9 and bash 3.2 with the version 2
// hooks; one inside a real tmux 3.7), in a window of 80 columns by 24 rows.
// They are about a command's output and about commands that are used again.
//
// The data below was written out by the recorder, not typed.

import { RECORDING_KEY } from "./blockRecordingsShell";
import type { MarkedRecording } from "./blockReplay";

const sp = (n: number): string => " ".repeat(n);
const K = `;k=${RECORDING_KEY}\x07`;
const RESET =
  "\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b[?2026l";
const EOL = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m";
/** What `seq 1 n` makes the terminal receive. */
const numbers = (n: number): string =>
  Array.from({ length: n }, (_, i) => `${i + 1}\r\n`).join("");

/** Five lines: the second and third are longer than the window, the third has a
 * character two cells wide where one cell is left, the fourth is exactly as
 * wide as the window. */
export const LONG_FILE: string[] = [
  "five lines, two of them longer than the window",
  "https://example.test/build/segment-00/segment-01/segment-02/segment-03/segment-04/segment-05/segment-06/segment-07/segment-08/segment-09/segment-10/segment-11/artifact.tar.gz?sha=0123456789abcdef",
  "{\"name\": \"demo\", \"note\": \"wide characters fall on the edge of this window, just\u{6f22}\u{5b57} and on\", \"list\": [1, 2, 3], \"tail\": \"" + "y".repeat(44) + "\"}",
  "exactly as wide as the window -------------------------------------------------|",
  "last line",
];

/** The same without wide characters: where one does not fit, tmux ends the row
 * itself and the terminal cannot tell that from the end of a line. */
export const LONG_FILE_PLAIN: string[] = [
  "five lines, two of them longer than the window",
  "https://example.test/build/segment-00/segment-01/segment-02/segment-03/segment-04/segment-05/segment-06/segment-07/segment-08/segment-09/segment-10/segment-11/artifact.tar.gz?sha=0123456789abcdef",
  "{\"name\": \"demo\", \"note\": \"nothing here is wider than one cell, so every row is full up to its last one\", \"list\": [1, 2, 3], \"tail\": \"" + "y".repeat(44) + "\"}",
  "exactly as wide as the window -------------------------------------------------|",
  "last line",
];

/** `cat long.txt` (the text is `LONG_FILE`), `seq 1 300`, and a `printf` that
 * does not end its last line. */
export const OUTPUT_ZSH: MarkedRecording = {
  shell: "zsh",
  cols: 80,
  rows: 24,
  key: RECORDING_KEY,
  steps: [
    ["", EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["cat long.txt", "c\x08cat long.txt"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=cat long.txt" + K + "five lines, two of them longer than the window\r\nhttps://example.test/build/segment-00/segment-01/segment-02/segment-03/segment-04/segment-05/segment-06/segment-07/segment-08/segment-09/segment-10/segment-11/artifact.tar.gz?sha=0123456789abcdef\r\n{\"name\": \"demo\", \"note\": \"wide characters fall on the edge of this window, just\u{6f22}\u{5b57} and on\", \"list\": [1, 2, 3], \"tail\": \"" + "y".repeat(44) + "\"}\r\nexactly as wide as the window -------------------------------------------------|\r\nlast line\r\n" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["seq 1 300", "s\x08seq 1 300"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=seq 1 300" + K + numbers(300) + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["printf 'one\\nno end'", "p\x08printf 'one\\nno end'"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=printf 'one\\nno end'" + K + "one\r\nno end" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
  ],
};

/** The same in bash 3.2, which starts its prompt behind an unfinished line. */
export const OUTPUT_BASH: MarkedRecording = {
  shell: "bash",
  cols: 80,
  rows: 24,
  key: RECORDING_KEY,
  steps: [
    ["", RESET + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=bash" + K + "\x1b[?1034hrig@box:~/proj$ \x1b7\x1b[r\x1b8\x1b]133;B" + K],
    ["cat long.txt", "cat long.txt"],
    ["\r", "\r\n\x1b]133;C;cmdline_url=cat long.txt" + K + "five lines, two of them longer than the window\r\nhttps://example.test/build/segment-00/segment-01/segment-02/segment-03/segment-04/segment-05/segment-06/segment-07/segment-08/segment-09/segment-10/segment-11/artifact.tar.gz?sha=0123456789abcdef\r\n{\"name\": \"demo\", \"note\": \"wide characters fall on the edge of this window, just\u{6f22}\u{5b57} and on\", \"list\": [1, 2, 3], \"tail\": \"" + "y".repeat(44) + "\"}\r\nexactly as wide as the window -------------------------------------------------|\r\nlast line\r\n" + RESET + "\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=bash" + K + "rig@box:~/proj$ \x1b7\x1b[r\x1b8\x1b]133;B" + K],
    ["seq 1 300", "seq 1 300"],
    ["\r", "\r\n\x1b]133;C;cmdline_url=seq 1 300" + K + numbers(300) + RESET + "\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=bash" + K + "rig@box:~/proj$ \x1b7\x1b[r\x1b8\x1b]133;B" + K],
    ["printf 'one\\nno end'", "printf 'one\\nno end'"],
    ["\r", "\r\n\x1b]133;C;cmdline_url=printf 'one\\nno end'" + K + "one\r\nno end" + RESET + "\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=bash" + K + "rig@box:~/proj$ \x1b7\x1b[r\x1b8\x1b]133;B" + K],
  ],
};

/** zsh inside tmux: `cat long.txt` (the text is `LONG_FILE_PLAIN`) and `printf foo`. */
export const OUTPUT_TMUX: MarkedRecording = {
  shell: "zsh",
  cols: 80,
  rows: 24,
  key: RECORDING_KEY,
  steps: [
    ["", "\x1b[?1h\x1b=\x1b[H\x1b[2J\x1b[?12l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1005l\x1b[?2004h\x1b[?2031h\x1b[?996n\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[c\x1b[>c\x1b[>q\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b[1;1H\x1b[?25l\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\x1b[?12l\x1b[?25h\x1b[H\x1b[18t\x1b[14t\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[?25l\x1b[1;1H\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\x1b[?12l\x1b[?25h\x1b[H" + sp(80) + "\x1b[1;1H\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;main" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[1;1H\r\n\x1b[J\x1b[H\x1b[Krig@rig proj % \x1b]133;B" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[1;16H\x1b[K"],
    ["c", "c"],
    ["a", "\x08ca"],
    ["t", "t"],
    [" ", " "],
    ["l", "l"],
    ["o", "o"],
    ["n", "n"],
    ["g", "g"],
    [".", "."],
    ["t", "t"],
    ["x", "x"],
    ["t", "t"],
    ["\r", "\r\n\x1b]133;C;cmdline_url=cat long.txt" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[2;1Hfive lines, two of them longer than the window\r\nhttps://example.test/build/segment-00/segment-01/segment-02/segment-03/segment-04/segment-05/segment-06/segment-07/segment-08/segment-09/segment-10/segment-11/artifact.tar.gz?sha=0123456789abcdef\r\n{\"name\": \"demo\", \"note\": \"nothing here is wider than one cell, so every row is full up to its last one\", \"list\": [1, 2, 3], \"tail\": \"" + "y".repeat(44) + "\"}\r\nexactly as wide as the window -------------------------------------------------|\x1b[10;1Hlast line\r\n" + sp(80) + "\x1b[11;1H\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;main" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[11;1H\r\n\x1b[J\x1b[A\x1b[Krig@rig proj % \x1b]133;B" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[11;16H\x1b[K"],
    ["p", "p"],
    ["r", "\x08pr"],
    ["i", "i"],
    ["n", "n"],
    ["t", "t"],
    ["f", "f"],
    [" ", " "],
    ["f", "f"],
    ["o", "o"],
    ["o", "o"],
    ["\r", "\r\n\x1b]133;C;cmdline_url=printf foo" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[12;1Hfoo\x1b[1m\x1b[7m%\x1b(B\x1b[m" + sp(76) + "\x1b[13;1H   \r\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;main" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[13;1H\r\n\x1b[J\x1b[A\x1b[Krig@rig proj % \x1b]133;B" + K + "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[1;1H\x1b[1;24r\x1b[13;16H\x1b[K"],
  ],
};

/** Four commands whose ends look like a terminal's own reports. */
export const EXACT_COMMANDS: MarkedRecording = {
  shell: "zsh",
  cols: 80,
  rows: 24,
  key: RECORDING_KEY,
  steps: [
    ["", EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["echo hi >copy.txt", "e\x08echo hi >copy.txt"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=echo hi >copy.txt" + K + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["echo https://example.test/cb?code=42", "e\x08echo https://example.test/cb?code=42"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=echo https://example.test/cb?code=42" + K + "zsh: no matches found: https://example.test/cb?code=42\r\n" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;1" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["sleep 1;cat README.md", "s\x08sleep 1;cat README.md"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=sleep 1%3Bcat README.md" + K + "read me\r\n" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["ls -la 2>cmd.err", "l\x08ls -la 2>cmd.err"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=ls -la 2>cmd.err" + K + "a listing\r\n" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
  ],
};

/** Two lines pasted at the prompt; the second one begins as the prompt does. */
export const PASTED_LINES: MarkedRecording = {
  shell: "zsh",
  cols: 80,
  rows: 24,
  key: RECORDING_KEY,
  steps: [
    ["", EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["echo first", "e\x08echo first"],
    ["\r", "\x1b[?2004l\r\r\n\x1b]133;C;cmdline_url=echo first" + K + "first\r\n" + EOL + sp(79) + "\r \r" + RESET + "\x1b7\x1b[r\x1b8\x1b]133;D;0" + K + "\x1b]7;file://rig/home/rig/proj\x07\x1b]133;G;" + K + "\x1b]133;A;v=2;sh=zsh" + K + "\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b]133;B" + K + "\x1b[K\x1b[?2004h"],
    ["\x1b[200~echo one\rrig@rig proj % echo two\x1b[201~", "\x1b[7mecho one\x1b[27m\r\r\n\x1b[7mrig@rig proj % echo two\x1b[27m\x1b[K"],
  ],
};
