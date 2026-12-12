// A real terminal session, recorded byte for byte: zsh 5.9 with the app's zsh
// integration loaded and PROMPT='rig@rig %1~ %# ', in a terminal 156 columns
// by 41 rows. Each entry is one typed line and everything the terminal
// received in answer.
//
// In this session the early prompt rows scroll out of view, and commands they
// hold show up again further down:
//   - `ls nosuch` fails, `touch nosuch` creates the file, `seq 1 44` pushes
//     both off the screen, and `ls nosuch` is run again and succeeds,
//   - a nested shell that does not carry the integration (bash 3.2 started
//     with PS1='root@web1:~# ') runs `ls`, a command the outer shell also ran
//     on a row that is no longer on screen.
// The last entry retypes `touch nosuch` at the prompt without running it.
//
// The login name, the host name and the directories are made up. The one edit
// to the recorded bytes is the directory in the OSC 7 marks, which now reads
// /home/rig/proj.

import type { Recording } from "./blockReplay";

export const RERUN_SESSION: Recording = {
  cols: 156,
  rows: 41,
  startup:
    "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
    " ".repeat(155) +
    "\r \r\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
  lines: [
    {
      typed: "ls nosuch\r",
      into: "box",
      output:
        "l\x08ls nosuch\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07ls: nosuch: No such file or directory\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;1\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "ls\r",
      into: "box",
      output:
        "l\x08ls\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07notes.txt\tREADME.md\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "touch nosuch\r",
      into: "box",
      output:
        "t\x08touch nosuch\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "seq 1 44\r",
      into: "box",
      output:
        "s\x08seq 1 44\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x071\r\n" +
        "2\r\n" +
        "3\r\n" +
        "4\r\n" +
        "5\r\n" +
        "6\r\n" +
        "7\r\n" +
        "8\r\n" +
        "9\r\n" +
        "10\r\n" +
        "11\r\n" +
        "12\r\n" +
        "13\r\n" +
        "14\r\n" +
        "15\r\n" +
        "16\r\n" +
        "17\r\n" +
        "18\r\n" +
        "19\r\n" +
        "20\r\n" +
        "21\r\n" +
        "22\r\n" +
        "23\r\n" +
        "24\r\n" +
        "25\r\n" +
        "26\r\n" +
        "27\r\n" +
        "28\r\n" +
        "29\r\n" +
        "30\r\n" +
        "31\r\n" +
        "32\r\n" +
        "33\r\n" +
        "34\r\n" +
        "35\r\n" +
        "36\r\n" +
        "37\r\n" +
        "38\r\n" +
        "39\r\n" +
        "40\r\n" +
        "41\r\n" +
        "42\r\n" +
        "43\r\n" +
        "44\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "ls nosuch\r",
      into: "box",
      output:
        "l\x08ls nosuch\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07nosuch\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "PS1='root@web1:~# ' bash --norc --noprofile -i\r",
      into: "box",
      output:
        "P\x08PS1='root@web1:~# ' bash --norc --noprofile -i\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07\x1b[?1034hroot@web1:~# ",
    },
    {
      typed: "ls\r",
      into: "program",
      output:
        "ls\r\n" +
        "nosuch\t\tnotes.txt\tREADME.md\r\n" +
        "root@web1:~# ",
    },
    {
      typed: "exit\r",
      into: "program",
      output:
        "exit\r\n" +
        "exit\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "touch nosuch",
      into: "box",
      output:
        "t\x08touch nosuch",
    },
  ],
};
