// What a shell and the stand-in of an agent wrote on a real terminal (macOS,
// bash 3.2 and zsh 5.9 with the app's start-up files), while the app started the
// agent by a line that reads the script from a file. First what came before that
// line, then what it gave, then what `echo normal` gave at the next prompt.
// Directories have been renamed, with as many characters.

import type { MarkedRecording } from "../../terminal/__tests__/blockReplay";

const KEY = "000102030405060708090a0b0c0d0e0f";

/** The line the app typed. */
export const LINE = " . '/Users/someone/work/work/work/work/work/work/work/work/work/work/work/workx/tmp/tethra-launch-0192f0c1-aaaa-7bbb-8ccc-0123456789ab'\n";

export const LAUNCHES: Record<string, MarkedRecording> = {
  "zsh, agent in tmux": {
    shell: "zsh",
    cols: 120,
    rows: 30,
    key: KEY,
    steps: [
      ["", `\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007\u001b[K`],
      ["", `\u001b[?2004h \b . '/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa- \r\u001b[K7\r7bbb-8ccc-0123456789ab'\u001b[?2004l\r\r\n\u001b]133;C;k=${KEY};n=000152;k=${KEY};cmdline_url=%20.%20'/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa-7bbb-8ccc-0123456789ab';k=${KEY}\u0007\u001b[2J\u001b[3J\u001b[HAGENT-OUTPUT\r\n\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b7\u001b[r\u001b8\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007\u001b[K\u001b[?2004h`],
      ["echo normal\r", `e\becho normal\u001b[?2004l\r\r\n\u001b]133;C;k=${KEY};n=000025;k=${KEY};cmdline_url=echo%20normal;k=${KEY}\u0007normal\r\n\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b7\u001b[r\u001b8\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007`],
    ],
  },
  "zsh, line kept out of the history, agent alone": {
    shell: "zsh",
    cols: 120,
    rows: 30,
    key: KEY,
    steps: [
      ["", `\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007\u001b[K`],
      ["", `\u001b[?2004h \b . '/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa- \r\u001b[K7\r7bbb-8ccc-0123456789ab'\u001b[?2004l\r\r\n\u001b]133;C;k=${KEY};n=000152;k=${KEY};cmdline_url=%20.%20'/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa-7bbb-8ccc-0123456789ab';k=${KEY}\u0007AGENT-OUTPUT\r\n\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b7\u001b[r\u001b8\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007\u001b[K\u001b[?2004h`],
      ["echo normal\r", `e\becho normal\u001b[?2004l\r\r\n\u001b]133;C;k=${KEY};n=000025;k=${KEY};cmdline_url=echo%20normal;k=${KEY}\u0007normal\r\n\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m                                                                                                                       \r \r\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b7\u001b[r\u001b8\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=zsh;bp=1;k=${KEY}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jready> \u001b]133;B;k=${KEY}\u0007`],
    ],
  },
  "bash, line kept out of the history, agent in tmux": {
    shell: "bash",
    cols: 120,
    rows: 30,
    key: KEY,
    steps: [
      ["", `\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b[?1034h\u001b[?1034h\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
      ["", ` . '/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa- \r7bbb-8ccc-0123456789ab'\r\n\u001b]133;C;k=${KEY};n=000153;k=${KEY};cmdline_url=.%20'/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa-7bbb-8ccc-0123456789ab';p=1;k=${KEY}\u0007\u001b[2J\u001b[3J\u001b[HAGENT-OUTPUT\r\n\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
      ["echo normal\r", `echo normal\r\n\u001b]133;C;k=${KEY};n=000025;k=${KEY};cmdline_url=echo%20normal;k=${KEY}\u0007normal\r\n\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
    ],
  },
  "bash, agent alone": {
    shell: "bash",
    cols: 120,
    rows: 30,
    key: KEY,
    steps: [
      ["", `\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b[?1034h\u001b[?1034h\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
      ["", ` . '/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa- \r7bbb-8ccc-0123456789ab'\r\n\u001b]133;C;k=${KEY};n=000152;k=${KEY};cmdline_url=%20.%20'/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/tmp/tethra-launch-0192f0c1-aaaa-7bbb-8ccc-0123456789ab';k=${KEY}\u0007AGENT-OUTPUT\r\n\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
      ["echo normal\r", `echo normal\r\n\u001b]133;C;k=${KEY};n=000025;k=${KEY};cmdline_url=echo%20normal;k=${KEY}\u0007normal\r\n\u001b[0m\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l\u001b[?1004l\u001b[?2004l\u001b[>4m\u001b[<u\u001b[?2026l\u001b]133;D;0;k=${KEY}\u0007\u001b]7;file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj\u0007\u001b]133;G;k=${KEY};n=000119;k=${KEY};;cwd=file://mmmmmmmmmmmmmmmmmmmmmmmmmm/Users/someone/work/work/work/work/work/work/work/work/work/work/work/work/x/proj;k=${KEY}\u0007\u001b]133;A;v=2;sh=bash;bp=0;k=${KEY}\u0007ready> \u001b7\u001b[r\u001b8\u001b]133;B;k=${KEY}\u0007`],
    ],
  },
};
