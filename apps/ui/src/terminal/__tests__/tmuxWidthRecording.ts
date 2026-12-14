// What a real tmux 3.7b sent to the terminal around it, set up the way the app
// sets tmux up (no status line, no alternate screen), 40 columns by 40 rows.
//
// The program in the pane printed one row for every kind of emoji: an "A", the
// emoji, a bar and "tail". Then it asked tmux in which column the cursor was
// and wrote the number of columns to the bar at the end of the row, so every
// row says what tmux made of it. Six more rows have the emoji in the last
// columns.
//
// The data below was written out by the recorder, not typed.

/** The rows as the program printed them. */
export const PRINTED = `\u001b[?1h\u001b=\u001b[H\u001b[2J\u001b[?12l\u001b[?25h\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1005l\u001b[?2004h\u001b[?2031h\u001b[?996n\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[c\u001b[>c\u001b[>q\u001b]10;?\u001b\\\u001b]11;?\u001b\\\u001b[1;1H\u001b[?25l\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[18t\u001b[14t\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[?25l\u001b[1;1H\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[H\u001b[JAplain|tail \u001b[19C7\r\nA日本|tail \u001b[20C6\r\nA👍\u001b[2G👍🏽|tail \u001b[22C4\r\nA👍\u001b[2G👍🏽👋\b\b👋🏿|tail \u001b[20C6\r\nA✊🏽|\u001b[?25l\u001b[?12l\u001b[?25htail \u001b[20C6\r\nA🏃🏽\b\b🏽\u200d\b\b🏽\u200d♂\b\b🏽\u200d♂\ufe0f|tail \u001b[20C6\r\nA👨\u001b[2G👨\u200d\u001b[2G👨\u200d👩\u001b[2G👨\u200d👩\u200d\u001b[2G👨\u200d👩\u200d👧|tail \u001b[22C4\r\nA👩\u001b[2G👩🏽\u001b[2G👩🏽\u200d\u001b[2G👩🏽\u200d💻|tail \u001b[22C4\r\nA❤\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[9;2H❤\ufe0f\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[9;4H|tail \u001b[22C4\r\nA❤|tail \u001b[23C3\r\nA⚠\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[11;2H⚠\ufe0f\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[11;4H x|tail \u001b[20C6\r\nA1\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[12;2H1\ufe0f\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[12;2H1\ufe0f⃣|tail \u001b[22C4\r\nA🇺\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[13;2H🇺🇸\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[13;4H|tail \u001b[22C4\r\nA🇺\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[14;2H🇺🇸\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[14;4H🇫\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[14;4H🇫🇷\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[14;6H|tail \u001b[20C6\r\nA🏳\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[15;2H🏳\ufe0f\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[15;2H🏳\ufe0f\u200d\u001b[2G🏳\ufe0f\u200d🌈|tail \u001b[22C4\r\nA🏴\u001b[2G🏴\u200d\u001b[2G🏴\u200d☠\u001b[2G🏴\u200d☠\ufe0f|tail \u001b[22C4\r\nA🫡🪄|tail \u001b[20C6\r\nA🕵\u001b[2G🕵\ufe0f\u001b[2G🕵\ufe0f\u200d\u001b[2G🕵\ufe0f\u200d♀\u001b[2G🕵\ufe0f\u200d♀\ufe0f|tail \u001b[22C4\r\nAe\be\u0301|tail \u001b[23C3\r\nA☝|tail \u001b[22C4\r\nA🧑\u001b[2G🧑🏻\u001b[2G🧑🏻\u200d\u001b[2G🧑🏻\u200d🤝\u001b[2G🧑🏻\u200d🤝\u200d\u001b[2G🧑🏻\u200d🤝\u200d🧑\u001b[2G🧑🏻\u200d🤝\u200d🧑🏿|tail \u001b[22C4\r\nA日\u001b[2G日\ufe0f|tail \u001b[22C4\r\n......................................👍\u001b[23;39H👍🏽| 1\r\n.......................................\r\n👍\r👍🏽| 3\r\n.......................................❤| 1\r\n......................................🇺\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[29;39H🇺🇸\u001b(B\u001b[m\u001b[?12l\u001b[?25h\u001b[?1006l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[1;1H\u001b[1;40r\u001b[30;1H| 1\r\n.......................................🇺| 1\r\n.......................................\r\n👨\r👨\u200d\r👨\u200d👩\r👨\u200d👩\u200d\r👨\u200d👩\u200d👧| 3\r\nEND`;

/** The same screen, drawn afresh: what a terminal gets that attaches. */
export const DRAWN_AGAIN = `\u001b[?25l\u001b[HAplain|tail\u001b[20X\u001b[20C7        \u001b[2;1HA日本|tail\u001b[21X\u001b[21C6        \u001b[3;1HA👍🏽|tail\u001b[23X\u001b[23C4        \u001b[4;1HA👍🏽👋🏿|tail\u001b[21X\u001b[21C6        \u001b[5;1HA✊🏽|tail\u001b[21X\u001b[21C6        \u001b[6;1HA🏃🏽\u200d♂\ufe0f|tail\u001b[21X\u001b[21C6        \u001b[7;1HA👨\u200d👩\u200d👧|tail\u001b[23X\u001b[23C4        \u001b[8;1HA👩🏽\u200d💻|tail\u001b[23X\u001b[23C4        \u001b[9;1HA❤\ufe0f|tail\u001b[23X\u001b[23C4        \u001b[10;1HA❤|tail\u001b[24X\u001b[24C3        \u001b[11;1HA⚠\ufe0f x|tail\u001b[21X\u001b[21C6        \u001b[12;1HA1\ufe0f⃣|tail\u001b[23X\u001b[23C4        \u001b[13;1HA🇺🇸|tail\u001b[23X\u001b[23C4        \u001b[14;1HA🇺🇸🇫🇷|tail\u001b[21X\u001b[21C6        \u001b[15;1HA🏳\ufe0f\u200d🌈|tail\u001b[23X\u001b[23C4        \u001b[16;1HA🏴\u200d☠\ufe0f|tail\u001b[23X\u001b[23C4        \u001b[17;1HA🫡🪄|tail\u001b[21X\u001b[21C6        \u001b[18;1HA🕵\ufe0f\u200d♀\ufe0f|tail\u001b[23X\u001b[23C4        \u001b[19;1HAe\u0301|tail\u001b[24X\u001b[24C3        \u001b[20;1HA☝|tail\u001b[23X\u001b[23C4        \u001b[21;1HA🧑🏻\u200d🤝\u200d🧑🏿|tail\u001b[23X\u001b[23C4        \u001b[22;1HA日\ufe0f|tail\u001b[23X\u001b[23C4        \u001b[23;1H......................................👍🏽| 1\u001b[K\r\n....................................... 👍🏽| 3\u001b[K\r\n....................................... | 1\u001b[K\r\n......................................🇺🇸| 1\u001b[K\r\n....................................... | 1\u001b[K\r\n....................................... 👨\u200d👩\u200d👧| 3\u001b[K\r\nEND\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[?12l\u001b[?25h\u001b[35;4H`;

/** The screen as tmux has it (capture-pane). */
export const SCREEN = `Aplain|tail                    7
A日本|tail                     6
A👍🏽|tail                       4
A👍🏽👋🏿|tail                     6
A✊🏽|tail                     6
A🏃🏽\u200d♂\ufe0f|tail                     6
A👨\u200d👩\u200d👧|tail                       4
A👩🏽\u200d💻|tail                       4
A❤\ufe0f|tail                       4
A❤|tail                        3
A⚠\ufe0f x|tail                     6
A1\ufe0f⃣|tail                       4
A🇺🇸|tail                       4
A🇺🇸🇫🇷|tail                     6
A🏳\ufe0f\u200d🌈|tail                       4
A🏴\u200d☠\ufe0f|tail                       4
A🫡🪄|tail                     6
A🕵\ufe0f\u200d♀\ufe0f|tail                       4
Ae\u0301|tail                        3
A☝|tail                       4
A🧑🏻\u200d🤝\u200d🧑🏿|tail                       4
A日\ufe0f|tail                       4
......................................👍🏽
| 1
.......................................
👍🏽| 3
.......................................❤\ufe0f
| 1
......................................🇺🇸
| 1
.......................................🇺🇸
| 1
.......................................
👨\u200d👩\u200d👧| 3
END`;
