// A real zsh 5.9 inside a real tmux 3.7, set up the way the app sets tmux up
// (no status line, no alternate screen, passthrough on; the terminal name
// given to the shell was screen-256color), under a pty of 100 columns by 30
// rows. A recording is the keys sent and every byte the terminal outside
// tmux received in answer; the only change to the bytes is the home
// directory inside the OSC 7 marks, which reads /home/rig. User and host are
// made up.
//
// The data below was written out by the recorder, not typed.

import { RECORDING_KEY } from "./blockRecordingsShell";
import type { MarkedRecording } from "./blockReplay";

const K = RECORDING_KEY;
const sp = (n: number): string => " ".repeat(n);

/** The hooks the app has installed so far. They know no key: before each
 * prompt they send command end, prompt start, end of prompt, directory and
 * branch in one envelope, ahead of the prompt's text. */
export const TMUX_FIRST_HOOKS: MarkedRecording = {
  shell: "zsh",
  cols: 100,
  rows: 30,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(100)}\u001b[1;1H\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b[K`],
    ["f", "f"],
    ["a", "\bfa"],
    ["l", "l"],
    ["s", "s"],
    ["e", "e"],
    ["\r", `\r\n\u001b]133;C\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[2;1H${sp(100)}\u001b[2;1H\r\n\u001b[J\u001b[A\u001b[K\u001b]133;D;1\u0007\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[2;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b[K`],
    ["e", "e"],
    ["c", "\bec"],
    ["h", "h"],
    ["o", "o"],
    [" ", " "],
    ["h", "h"],
    ["i", "i"],
    ["\r", `\r\n\u001b]133;C\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[3;1Hhi\r\n${sp(100)}\u001b[4;1H\r\n\u001b[J\u001b[A\u001b[K\u001b]133;D;0\u0007\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[4;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b[K`],
    ["l", "l"],
    ["s", "\bls"],
    ["\r", `\r\n\u001b]133;C\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[5;1HREADME.md       src\r\n${sp(100)}\u001b[6;1H\r\n\u001b[J\u001b[A\u001b[K\u001b]133;D;0\u0007\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[6;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b[K`],
    ["p", "p"],
    ["r", "\bpr"],
    ["i", "i"],
    ["n", "n"],
    ["t", "t"],
    ["f", "f"],
    [" ", " "],
    ["'", "'"],
    ["a", "a"],
    ["\\", "\\"],
    ["n", "n"],
    ["b", "b"],
    ["\\", "\\"],
    ["n", "n"],
    ["c", "c"],
    ["\\", "\\"],
    ["n", "n"],
    ["'", "'"],
    ["\r", `\r\n\u001b]133;C\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[7;1Ha\r\nb\r\nc\r\n${sp(100)}\u001b[10;1H\r\n\u001b[J\u001b[A\u001b[K\u001b]133;D;0\u0007\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[10;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b[K`],
    ["s", "s"],
    ["h", "\bsh"],
    [" ", " "],
    ["-", "-"],
    ["c", "c"],
    [" ", " "],
    ["'", "'"],
    ["e", "e\u001b[?1004h\u001b[?7727h\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[10;24H\u001b[?25l\u001b[Hrig@rig proj % false\u001b[K\r\nrig@rig proj % echo hi\u001b[K\r\nhi\u001b[K\r\nrig@rig proj % ls\u001b[K\r\nREADME.md       src\u001b[K\r\nrig@rig proj % printf 'a\\nb\\nc\\n'\u001b[K\r\na\u001b[K\r\nb\u001b[K\r\nc\u001b[K\r\nrig@rig proj % sh -c 'e\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[10;24H"],
    ["x", "x"],
    ["i", "i"],
    ["t", "t"],
    [" ", " "],
    ["3", "3"],
    ["'", "'"],
    ["\r", `\r\n\u001b]133;C\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[11;1H${sp(100)}\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[K\u001b]133;D;3\u0007\u001b]133;A\u0007\u001b]133;B\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b[K`],
  ],
};

/** The version 2 hooks: every mark carries the session's key, the command
 * start carries the command line, and the end of prompt follows the prompt's
 * text. */
export const TMUX_KEYED_HOOKS: MarkedRecording = {
  shell: "zsh",
  cols: 100,
  rows: 30,
  key: K,
  steps: [
    ["", `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H${sp(100)}\u001b[1;1H\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[1;1H\r\n\u001b[J\u001b[H\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[1;16H\u001b[K`],
    ["f", "f"],
    ["a", "\bfa"],
    ["l", "l"],
    ["s", "s"],
    ["e", "e"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=false;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[2;1H${sp(100)}\u001b[2;1H\u001b]133;D;1;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[2;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[2;16H\u001b[K`],
    ["e", "e"],
    ["c", "\bec"],
    ["h", "h"],
    ["o", "o"],
    [" ", " "],
    ["h", "h"],
    ["i", "i"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=echo hi;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[3;1Hhi\r\n${sp(100)}\u001b[4;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[4;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[4;16H\u001b[K`],
    ["l", "l"],
    ["s", "\bls"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=ls;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[5;1HREADME.md       src\r\n${sp(100)}\u001b[6;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[6;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[6;16H\u001b[K`],
    ["p", "p"],
    ["r", "\bpr"],
    ["i", "i"],
    ["n", "n"],
    ["t", "t"],
    ["f", "f"],
    [" ", " "],
    ["'", "'"],
    ["a", "a"],
    ["\\", "\\"],
    ["n", "n"],
    ["b", "b"],
    ["\\", "\\"],
    ["n", "n"],
    ["c", "c"],
    ["\\", "\\"],
    ["n", "n"],
    ["'", "'"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=printf 'a\\nb\\nc\\n';k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[7;1Ha\r\nb\r\nc\r\n${sp(100)}\u001b[10;1H\u001b]133;D;0;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[10;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[10;16H\u001b[K`],
    ["s", "s"],
    ["h", "\bsh"],
    [" ", " "],
    ["-", "-"],
    ["c", "c"],
    [" ", " "],
    ["'", "'"],
    ["e", "e\u001b[?1004h\u001b[?7727h\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[10;24H\u001b[?25l\u001b[Hrig@rig proj % false\u001b[K\r\nrig@rig proj % echo hi\u001b[K\r\nhi\u001b[K\r\nrig@rig proj % ls\u001b[K\r\nREADME.md       src\u001b[K\r\nrig@rig proj % printf 'a\\nb\\nc\\n'\u001b[K\r\na\u001b[K\r\nb\u001b[K\r\nc\u001b[K\r\nrig@rig proj % sh -c 'e\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[10;24H"],
    ["x", "x"],
    ["i", "i"],
    ["t", "t"],
    [" ", " "],
    ["3", "3"],
    ["'", "'"],
    ["\r", `\r\n\u001b]133;C;cmdline_url=sh -c 'exit 3';k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[11;1H${sp(100)}\u001b[11;1H\u001b]133;D;3;k=${K}\u0007\u001b]7;file://rig/home/rig/proj\u0007\u001b]133;G;main;k=${K}\u0007\u001b]133;A;v=2;sh=zsh;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[11;1H\r\n\u001b[J\u001b[A\u001b[Krig@rig proj % \u001b]133;B;k=${K}\u0007\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;30r\u001b[11;16H\u001b[K`],
  ],
};

