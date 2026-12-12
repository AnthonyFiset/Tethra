// A real zsh 5.9 inside a real tmux 3.7, set up the way the app sets tmux up,
// whose only client is cut off and comes back: what tmux draws for the new one
// is in here. A recording is the keys sent and every byte the terminal outside
// tmux received in answer. The only change to the bytes is the home directory
// inside the OSC 7 marks, which reads /home/rig. User and host are made up.
//
// A few shell functions were defined: `n` prints "run <number>", `w` waits for
// a line of input after it. `late3` prints "begun", and 3 more lines while
// nobody is connected, `late60` does the same with 60, and `stream` prints all
// the time. `lateless` opens a pager while nobody is connected.
//
// The data below was written out by the recorder, not typed.

import { RECORDING_KEY } from "../../terminal/__tests__/blockRecordingsShell";
import type { MarkedRecording } from "../../terminal/__tests__/blockReplay";

const K = RECORDING_KEY;
const sp = (n: number): string => " ".repeat(n);
/** What tmux sends whenever it has drawn something. */
const R =
  "\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H";

/** Up to the cut a recording like any other, and then what came after it. */
export interface CutRecording extends MarkedRecording {
  /** What the new client was sent at once. */
  drawn: string;
  /** The size of the new client, if it has another one. */
  size?: { cols: number; rows: number };
  /** What the host said about the pane then. */
  pane: "prompt" | "running" | "tui" | "noTmux";
  after: readonly (readonly [keys: string, output: string])[];
}

/** Half a line is typed, and nothing happens while nobody is connected. */
export const TYPED: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["echo half", "echo half"],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[11;25H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % echo half\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[11;25H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[11;25H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % echo half\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[11;25H`,
  pane: "prompt",
  after: [
    ["\r", `\r\n\u001b]133;C;cmdline_url=echo half;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hhalf\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 6\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** `late3` prints its lines and ends. */
export const BY3: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["late3", "late3"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=late3;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Abegun\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;16H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % late3\u001b[K\r\nbegun\u001b[K\r\nlate 1\u001b[K\r\nlate 2\u001b[K\r\nlate 3\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % late3\u001b[K\r\nbegun\u001b[K\r\nlate 1\u001b[K\r\nlate 2\u001b[K\r\nlate 3\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`,
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** `late60` prints its lines and ends. */
export const MUCH: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["late60", "late60"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=late60;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Abegun\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;16H\u001b[?25l\u001b[Hline 48\u001b[K\r\nline 49\u001b[K\r\nline 50\u001b[K\r\nline 51\u001b[K\r\nline 52\u001b[K\r\nline 53\u001b[K\r\nline 54\u001b[K\r\nline 55\u001b[K\r\nline 56\u001b[K\r\nline 57\u001b[K\r\nline 58\u001b[K\r\nline 59\u001b[K\r\nline 60\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hline 48\u001b[K\r\nline 49\u001b[K\r\nline 50\u001b[K\r\nline 51\u001b[K\r\nline 52\u001b[K\r\nline 53\u001b[K\r\nline 54\u001b[K\r\nline 55\u001b[K\r\nline 56\u001b[K\r\nline 57\u001b[K\r\nline 58\u001b[K\r\nline 59\u001b[K\r\nline 60\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`,
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** `stream` prints all the time, and goes on while tmux draws. */
export const STREAM: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["stream", "s\bstream"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=stream;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Aline 1\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 2\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 3\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 4\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 5\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 6\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 9\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 10\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 11\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 12\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 13\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 14\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 15\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 16\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 17\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 18\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 19\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 20\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 21\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 22\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 23\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 24\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 25\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 26\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 27\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 28\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 29\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 30\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 31\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 32\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 33\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 34\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 35\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 36\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 37\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 38\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 39\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 40\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 41\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 42\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 43\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 44\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 45\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 46\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 47\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 48\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 49\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b[?1004h\u001b[?7727h${R}\u001b[1;14r\u001b[14;1H\u001b[?25l\u001b[Hline 37\u001b[K\r\nline 38\u001b[K\r\nline 39\u001b[K\r\nline 40\u001b[K\r\nline 41\u001b[K\r\nline 42\u001b[K\r\nline 43\u001b[K\r\nline 44\u001b[K\r\nline 45\u001b[K\r\nline 46\u001b[K\r\nline 47\u001b[K\r\nline 48\u001b[K\r\nline 49\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\n\u001b[Aline 50\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 51\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 52\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 53\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 54\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 55\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 56\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 57\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 58\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 59\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 60\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 61\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 62\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 63\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 64\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 65\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 66\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 67\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 68\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 69\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 70\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 71\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 72\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 73\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 74\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 75\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 76\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 77\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 78\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 79\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 80\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 81\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 82\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 83\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 84\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 85\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 86\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 87\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 88\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 89\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 90\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 91\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 92\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 93\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 94\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 95\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 96\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 97\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 98\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 99\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 100\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 101\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 102\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 103\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 104\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 105\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 106\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 107\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 108\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 109\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 110\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 111\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 112\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 113\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 114\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 115\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 116\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;1H\u001b[?25l\u001b[Hline 170\u001b[K\r\nline 171\u001b[K\r\nline 172\u001b[K\r\nline 173\u001b[K\r\nline 174\u001b[K\r\nline 175\u001b[K\r\nline 176\u001b[K\r\nline 177\u001b[K\r\nline 178\u001b[K\r\nline 179\u001b[K\r\nline 180\u001b[K\r\nline 181\u001b[K\r\nline 182\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hline 170\u001b[K\r\nline 171\u001b[K\r\nline 172\u001b[K\r\nline 173\u001b[K\r\nline 174\u001b[K\r\nline 175\u001b[K\r\nline 176\u001b[K\r\nline 177\u001b[K\r\nline 178\u001b[K\r\nline 179\u001b[K\r\nline 180\u001b[K\r\nline 181\u001b[K\r\nline 182\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\n\u001b[Aline 183\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 184\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 185\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 186\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 187\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 188\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 189\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 190\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 191\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 192\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 193\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 194\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 195\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 196\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 197\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 198\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 199\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 200\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 201\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 202\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 203\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 204\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 205\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 206\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 207\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 208\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 209\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 210\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 211\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 212\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 213\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 214\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 215\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 216\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 217\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 218\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 219\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 220\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 221\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 222\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 223\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 224\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 225\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 226\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 227\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 228\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 229\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 230\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 231\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 232\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 233\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 234\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 235\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 236\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 237\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 238\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 239\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 240\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 241\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 242\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 243\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 244\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 245\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 246\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 247\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 248\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 249\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 250\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 251\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 252\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 253\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 254\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 255\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 256\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 257\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 258\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 259\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Aline 260\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K\u001b[?1004h\u001b[?7727h${R}\u001b[1;14r\u001b[14;16H\u001b[?25l\u001b[Hline 248\u001b[K\r\nline 249\u001b[K\r\nline 250\u001b[K\r\nline 251\u001b[K\r\nline 252\u001b[K\r\nline 253\u001b[K\r\nline 254\u001b[K\r\nline 255\u001b[K\r\nline 256\u001b[K\r\nline 257\u001b[K\r\nline 258\u001b[K\r\nline 259\u001b[K\r\nline 260\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`,
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** The new client is narrower, and a long line takes three rows instead of two. */
export const NARROW: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["print ${(l:100::ab:)}", `print \${(l:100::ab:)}`],
    ["\r", `\r\n\u001b]133;C;cmdline_url=print \${(l:100::ab:)};k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\n\u001b[2Aabababababababababababababababababababababababababababababababababababababababababababababababababab\u001b[K\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K\u001b[?1004h\u001b[?7727h${R}\u001b[1;14r\u001b[14;16H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % print \${(l:100::ab:)}\u001b[K\r\nabababababababababababababababababababababababababababababababababababababababababababababababababab\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 7\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 8\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;16H\u001b[?25l\u001b[Hrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % print \${(l:100::ab:)}        \u001b[7;1Habababababababababababababababababababababababababababababababababababababababababababababababababab\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 7\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 8\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % print \${(l:100::ab:)}        \u001b[7;1Habababababababababababababababababababababababababababababababababababababababababababababababababab\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 7\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 8\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\r\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H`,
  size: { cols: 44, rows: 14 },
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 9\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(44)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 10\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(44)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** `late3` prints its lines and ends, and the new client has fewer rows. */
export const LOWERMORE: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["late3", "l\blate3"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=late3;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Abegun\r\n\u001b[K`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;10r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[10;16H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % late3\u001b[K\r\nbegun\u001b[K\r\nlate 1\u001b[K\r\nlate 2\u001b[K\r\nlate 3\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;10r\u001b[?25l\u001b[1;1Hrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % late3\u001b[K\r\nbegun\u001b[K\r\nlate 1\u001b[K\r\nlate 2\u001b[K\r\nlate 3\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\r\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;10r\u001b[10;16H`,
  size: { cols: 60, rows: 10 },
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;10r\u001b[10;1H\n\u001b[Arun 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[10;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;10r\u001b[10;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;10r\u001b[10;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;10r\u001b[10;1H\n\u001b[Arun 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[10;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;10r\u001b[10;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;10r\u001b[10;16H\u001b[K`],
  ],
};

/** Somebody else runs two commands at the prompt. */
export const OTHER: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;15H\u001b[?25l\u001b[Hrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % print one; print two\u001b[K\r\none\u001b[K\r\ntwo\u001b[K\r\nrig@rig proj % cd src\u001b[K\r\nrig@rig src % print three\u001b[K\r\nthree\u001b[K\r\nrig@rig src %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % print one; print two\u001b[K\r\none\u001b[K\r\ntwo\u001b[K\r\nrig@rig proj % cd src\u001b[K\r\nrig@rig src % print three\u001b[K\r\nthree\u001b[K\r\nrig@rig src %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`,
  pane: "prompt",
  after: [
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj/src\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig src % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;15H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 8\r\n${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj/src\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig src % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;15H\u001b[K`],
  ],
};

/** A typed `w` is entered by somebody else, and waits. */
export const OTHERRUN: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["w", "w"],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;1H\u001b[?25l\u001b[Hrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % w\u001b[K\r\nrun 7\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[14;1H\u001b[?25l\u001b[Hrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % w\u001b[K\r\nrun 7\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h`,
  pane: "running",
  after: [
    ["z\r", `\n\u001b[Agot z\r\n\u001b[K${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 8\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** A pager before and after. */
export const TUI: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["less nums", "l\bless nums"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=less nums;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[?25l\u001b[H\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\n\n\n\n\n\n\n\n\n\n\n\n\n\u001b[Hnum 1\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\r\n\u001b[7mnums\u001b(B\u001b[m\u001b[K`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;5H\u001b[?25l\u001b[Hnum 1\u001b[K\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\u001b[7m\r\nnums\u001b(B\u001b[m\u001b[K\u001b[?12l\u001b[?25h\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1Hnum 1\u001b[K\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\u001b[7m\r\nnums\u001b(B\u001b[m\u001b[K\u001b[?12l\u001b[?25h`,
  pane: "tui",
  after: [
    ["q", `\r\u001b[K\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % less nums\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\u001b[?25l\u001b[?12l\u001b[?25h\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** A pager before, and it is ended by somebody else. */
export const TUIBEFORE: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["less nums", "less nums"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=less nums;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[?25l\u001b[Hnum 1\u001b[K\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\u001b[7m\r\nnums\u001b(B\u001b[m\u001b[K\u001b[?12l\u001b[?25h`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;16H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % less nums\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[14;16H\u001b[?25l\u001b[Hrig@rig proj % n\u001b[K\r\nrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % less nums\u001b[K\r\nrig@rig proj %\u001b[K\u001b[?12l\u001b[?25h\u001b[C`,
  pane: "prompt",
  after: [
    ["n", "\u001b[?25l\u001b[?12l\u001b[?25hn"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n\u001b[K${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\n\u001b[Arun 8\r\n\u001b[K${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** A pager after: `lateless` has opened it. */
export const TUIAFTER: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[12;1Hrun 6\r\n${sp(60)}\u001b[13;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[13;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[13;16H\u001b[K`],
    ["lateless", "l\blateless"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=lateless;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Abegun\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[14;5H\u001b[?25l\u001b[Hnum 1\u001b[K\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\u001b[7m\r\nnums\u001b(B\u001b[m\u001b[K\u001b[?12l\u001b[?25h\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[14;5H\u001b[?25l\u001b[Hnum 1\u001b[K\r\nnum 2\u001b[K\r\nnum 3\u001b[K\r\nnum 4\u001b[K\r\nnum 5\u001b[K\r\nnum 6\u001b[K\r\nnum 7\u001b[K\r\nnum 8\u001b[K\r\nnum 9\u001b[K\r\nnum 10\u001b[K\r\nnum 11\u001b[K\r\nnum 12\u001b[K\r\nnum 13\u001b[K\u001b[7m\r\nnums\u001b(B\u001b[m\u001b[K\u001b[?12l\u001b[?25h`,
  pane: "tui",
  after: [
    ["q", `\r\u001b[K\u001b[?25l\u001b[Hrun 1\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 2\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 3\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 4\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 5\u001b[K\r\nrig@rig proj % n\u001b[K\r\nrun 6\u001b[K\r\nrig@rig proj % lateless\u001b[K\r\nbegun\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h${sp(60)}\u001b[14;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b[K\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\n\u001b[Arun 7\r\n${sp(60)}\u001b[14;1H\u001b[?25l\u001b[?12l\u001b[?25h\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[14;1H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[14;16H\u001b[K`],
  ],
};

/** The session is gone, and the new client has started another. */
export const GONE: CutRecording = {
  shell: "zsh",
  cols: 60,
  rows: 14,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[6;1Hrun 3\r\n${sp(60)}\u001b[7;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[7;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[7;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[8;1Hrun 4\r\n${sp(60)}\u001b[9;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[9;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[9;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[10;1Hrun 5\r\n${sp(60)}\u001b[11;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[11;16H\u001b[K`],
  ],
  drawn: `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n${R}\u001b[1;14r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t${R}\u001b[1;14r\u001b[?25l\u001b[1;1H\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(60)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[1;16H\u001b[K`,
  pane: "prompt",
  after: [
    ["n", "\u001b[?25l\u001b[?12l\u001b[?25hn"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[2;1Hrun 1\r\n${sp(60)}\u001b[3;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[3;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[3;16H\u001b[K`],
    ["n", "n"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=n;k=${K}\u0007${R}\u001b[1;14r\u001b[4;1Hrun 2\r\n${sp(60)}\u001b[5;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007${R}\u001b[1;14r\u001b[5;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007${R}\u001b[1;14r\u001b[5;16H\u001b[K`],
  ],
};
