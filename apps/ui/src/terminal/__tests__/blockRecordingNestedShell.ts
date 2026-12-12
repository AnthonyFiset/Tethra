// A real terminal session, recorded byte for byte: zsh 5.9 with the app's zsh
// integration loaded and PROMPT='rig@rig %1~ %# ', in a terminal 156 columns
// by 41 rows. Each entry is one typed line and everything the terminal
// received in answer.
//
// The session prints text that looks like a prompt without being one:
//   - `cat` of a file that holds a pasted transcript of another machine,
//   - `dirs`, which prints a bare path,
//   - a nested shell that does not carry the integration: bash 3.2 started
//     with PS1='root@web1:~# ', the rows a root shell leaves behind after
//     `sudo -i`, `docker exec` or an onward `ssh`.
// The last entry retypes the first command at the prompt without running it.
//
// The login name, the host name and the directories are made up. The one edit
// to the recorded bytes is the directory in the OSC 7 marks, which now reads
// /home/rig/proj.

import type { Recording } from "./blockReplay";

export const NESTED_SHELL_SESSION: Recording = {
  cols: 156,
  rows: 41,
  startup:
    "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
    " ".repeat(155) +
    "\r \r\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
  lines: [
    {
      typed: "echo before\r",
      into: "box",
      output:
        "e\x08echo before\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07before\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "cat notes.txt\r",
      into: "box",
      output:
        "c\x08cat notes.txt\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07Steps we ran on the server:\r\n" +
        "root@web1:~# apt update\r\n" +
        "deploy@web1:/srv/app$ git pull\r\n" +
        "user@host:~$ ls\r\n" +
        "Done.\r\n" +
        "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" +
        " ".repeat(155) +
        "\r \r\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[>4m\x1b[<u\x1b7\x1b[r\x1b8\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jrig@rig proj % \x1b[K\x1b[?2004h",
    },
    {
      typed: "dirs\r",
      into: "box",
      output:
        "d\x08dirs\x1b[?2004l\r\r\n" +
        "\x1b]133;C\x07~/proj\r\n" +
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
      typed: "echo step one\r",
      into: "program",
      output:
        "echo step one\r\n" +
        "step one\r\n" +
        "root@web1:~# ",
    },
    {
      typed: "ls\r",
      into: "program",
      output:
        "ls\r\n" +
        "notes.txt\tREADME.md\r\n" +
        "root@web1:~# ",
    },
    {
      typed: "id -un >/dev/null\r",
      into: "program",
      output:
        "id -un >/dev/null\r\n" +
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
      typed: "echo before",
      into: "box",
      output:
        "e\x08echo before",
    },
  ],
};
