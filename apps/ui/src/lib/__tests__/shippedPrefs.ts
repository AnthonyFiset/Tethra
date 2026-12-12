// What the preference getters and setters of Tethra 0.5.1 did, recorded by
// running that version's lib/prefs.ts against an in-memory storage. It is the
// record of what shipped: it is never regenerated from newer code. A profile
// written by 0.5.1 must keep reading the same way, and what a setter stores
// must stay readable by 0.5.1 in a window that is still running it.
//
// `reads`: [the stored string, or null when the key is absent; what the
// getter returned]. `writes`: [the argument; the string the setter stored].
// The odd rows are deliberate: they are what that code did with a value no
// control could produce (an empty string, a hexadecimal number, stray spaces).

type Value = string | number | boolean;

export interface ShippedGetter {
  getter: string;
  key: string;
  reads: ReadonlyArray<readonly [raw: string | null, value: Value]>;
}

export interface ShippedSetter {
  setter: string;
  key: string;
  writes: ReadonlyArray<readonly [argument: Value, stored: string]>;
}

export const SHIPPED_GETTERS: readonly ShippedGetter[] = [
  {
    getter: "getLandingPref",
    key: "tethra.landing",
    reads: [
      [null, "launcher"], ["", "launcher"], ["launcher", "launcher"], ["workspace", "workspace"],
      ["Workspace", "launcher"], ["other", "launcher"],
    ],
  },
  {
    getter: "getTerminalFontSize",
    key: "tethra.terminal.fontSize",
    reads: [
      [null, 12.5], ["", 12.5], ["9", 12.5], ["9.5", 12.5], ["10", 10], ["10.5", 10.5], ["11", 11],
      ["12", 12], ["12.5", 12.5], ["12.7", 12.7], ["13", 12.5], ["13.0", 12.5], [" 13 ", 12.5],
      ["1.3e1", 12.5], ["13.5", 13.5], ["14", 14], ["20", 20], ["23.5", 23.5], ["24", 24],
      ["24.5", 12.5], ["25", 12.5], ["abc", 12.5], ["12.5px", 12.5], ["NaN", 12.5],
      ["Infinity", 12.5], ["-12", 12.5], ["0x10", 16], ["true", 12.5],
    ],
  },
  {
    getter: "getTerminalLigatures",
    key: "tethra.terminal.ligatures",
    reads: [
      [null, false], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getTerminalCursorBlink",
    key: "tethra.terminal.cursorBlink",
    reads: [
      [null, true], ["", true], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", true], ["TRUE", true], [" 1", true], ["2", true],
    ],
  },
  {
    getter: "getTerminalCopyOnSelect",
    key: "tethra.terminal.copyOnSelect",
    reads: [
      [null, false], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getTerminalBlocksUi",
    key: "tethra.terminal.blocksUi",
    reads: [
      [null, true], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getTerminalEnginePref",
    key: "tethra.terminal.engine",
    reads: [
      [null, "auto"], ["", "auto"], ["auto", "auto"], ["native-metal", "native-metal"],
      ["xterm", "xterm"], ["metal", "auto"], ["AUTO", "auto"],
    ],
  },
  {
    getter: "getTerminalFontFamily",
    key: "tethra.terminal.fontFamily",
    reads: [
      [null, "JetBrains Mono Variable"], ["", "JetBrains Mono Variable"],
      ["JetBrains Mono Variable", "JetBrains Mono Variable"], ["SF Mono", "SF Mono"],
      ["Menlo", "Menlo"], ["Cascadia Code", "Cascadia Code"], ["Consolas", "Consolas"],
      ["Fira Code", "Fira Code"], ["  Menlo  ", "  Menlo  "],
      ["A \"quoted\" name", "A \"quoted\" name"],
    ],
  },
  {
    getter: "getTerminalLineHeight",
    key: "tethra.terminal.lineHeight",
    reads: [
      [null, 1], ["", 1], ["0", 1], ["0.99", 1], ["0.996", 1], ["1", 1], ["1.0", 1], ["1.05", 1.05],
      ["1.1", 1.1], ["1.13", 1.13], ["1.2", 1.2], ["1.25", 1], ["1.250", 1], ["1.25 ", 1],
      ["1.251", 1.25], ["1.254", 1.25], ["1.255", 1.25], ["1.3", 1.3], ["1.6", 1.6], ["1.999", 2],
      ["2", 2], ["2.004", 1], ["2.01", 1], ["abc", 1], ["NaN", 1],
    ],
  },
  {
    getter: "getTerminalCursorStyle",
    key: "tethra.terminal.cursorStyle",
    reads: [
      [null, "bar"], ["", "bar"], ["bar", "bar"], ["block", "block"], ["underline", "underline"],
      ["Bar", "bar"], ["beam", "bar"],
    ],
  },
  {
    getter: "getTerminalScrollback",
    key: "tethra.terminal.scrollback",
    reads: [
      [null, 10000], ["", 10000], ["-5", 10000], ["999", 10000], ["999.6", 10000], ["1000", 1000],
      ["1000.4", 1000], ["5000", 5000], ["10000", 10000], ["25000", 25000], ["50000", 50000],
      ["100000", 100000], ["100000.4", 10000], ["100001", 10000], ["1e4", 10000], ["abc", 10000],
    ],
  },
  {
    getter: "getTerminalBell",
    key: "tethra.terminal.bell",
    reads: [
      [null, false], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getNotifyWaiting",
    key: "tethra.notify.waiting",
    reads: [
      [null, true], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getNotifyDone",
    key: "tethra.notify.done",
    reads: [
      [null, false], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getNotifyFailed",
    key: "tethra.notify.failed",
    reads: [
      [null, true], ["", false], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", false], ["TRUE", false], [" 1", false], ["2", false],
    ],
  },
  {
    getter: "getDefaultShell",
    key: "tethra.shell.default",
    reads: [
      [null, ""], ["", ""], ["/bin/zsh", "/bin/zsh"],
      ["/opt/homebrew/bin/fish", "/opt/homebrew/bin/fish"], ["  ", "  "], ["zsh -l", "zsh -l"],
    ],
  },
  {
    getter: "getLoginShell",
    key: "tethra.shell.login",
    reads: [
      [null, true], ["", true], ["1", true], ["0", false], ["true", true], ["false", false],
      ["yes", true], ["TRUE", true], [" 1", true], ["2", true],
    ],
  },
  {
    getter: "getIdleLockSecs",
    key: "tethra.vault.idleLockSecs",
    reads: [
      [null, 900], ["", 0], ["0", 0], ["-0", 0], ["300", 300], [" 300 ", 300], ["600", 900],
      ["900", 900], ["900.0", 900], ["9e2", 900], ["1800", 1800], ["3600", 3600], ["14400", 14400],
      ["14401", 900], ["-1", 900], ["abc", 900], ["Infinity", 900],
    ],
  },
  {
    getter: "getMaterialPref",
    key: "tethra.chrome.material",
    reads: [
      [null, "opaque"], ["", "opaque"], ["opaque", "opaque"], ["vibrant", "vibrant"],
      ["custom", "custom"], ["acrylic", "acrylic"], ["glass", "opaque"],
    ],
  },
  {
    getter: "getChromeOpacity",
    key: "tethra.chrome.opacity",
    reads: [
      [null, 92], ["", 85], ["92", 92], ["85", 85], ["84", 85], ["100", 100], ["101", 100],
      ["91.6", 92], ["91.4", 91], ["abc", 92], ["0", 85], ["1e2", 100], ["NaN", 92],
    ],
  },
  {
    getter: "getTerminalOpacity",
    key: "tethra.terminal.opacity",
    reads: [
      [null, 100], ["", 85], ["92", 92], ["85", 85], ["84", 85], ["100", 100], ["101", 100],
      ["91.6", 92], ["91.4", 91], ["abc", 100], ["0", 85], ["1e2", 100], ["NaN", 100],
    ],
  },
];

export const SHIPPED_SETTERS: readonly ShippedSetter[] = [
  {
    setter: "setLandingPref",
    key: "tethra.landing",
    writes: [
      ["launcher", "launcher"], ["workspace", "workspace"],
    ],
  },
  {
    setter: "setTerminalFontSize",
    key: "tethra.terminal.fontSize",
    writes: [
      [9, "10"], [10, "10"], [10.5, "10.5"], [12, "12"], [12.5, "12.5"], [12.7, "12.7"],
      [12.74, "12.74"], [12.75, "12.75"], [13, "13"], [13.5, "13.5"], [20, "20"], [23.5, "23.5"],
      [24, "24"], [25, "24"],
    ],
  },
  {
    setter: "setTerminalLigatures",
    key: "tethra.terminal.ligatures",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setTerminalCursorBlink",
    key: "tethra.terminal.cursorBlink",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setTerminalCopyOnSelect",
    key: "tethra.terminal.copyOnSelect",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setTerminalBlocksUi",
    key: "tethra.terminal.blocksUi",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setTerminalEnginePref",
    key: "tethra.terminal.engine",
    writes: [
      ["auto", "auto"], ["native-metal", "native-metal"], ["xterm", "xterm"],
    ],
  },
  {
    setter: "setTerminalFontFamily",
    key: "tethra.terminal.fontFamily",
    writes: [
      ["Menlo", "Menlo"], ["  Menlo ", "Menlo"], ["", "JetBrains Mono Variable"],
      ["   ", "JetBrains Mono Variable"], ["JetBrains Mono Variable", "JetBrains Mono Variable"],
      ["SF Mono", "SF Mono"],
    ],
  },
  {
    setter: "setTerminalLineHeight",
    key: "tethra.terminal.lineHeight",
    writes: [
      [0.5, "1"], [1, "1"], [1.004, "1"], [1.05, "1.05"], [1.13, "1.13"], [1.149, "1.15"],
      [1.2, "1.2"], [1.25, "1.25"], [1.6, "1.6"], [2, "2"], [2.5, "2"],
    ],
  },
  {
    setter: "setTerminalCursorStyle",
    key: "tethra.terminal.cursorStyle",
    writes: [
      ["bar", "bar"], ["block", "block"], ["underline", "underline"],
    ],
  },
  {
    setter: "setTerminalScrollback",
    key: "tethra.terminal.scrollback",
    writes: [
      [500, "1000"], [1234.6, "1235"], [5000, "5000"], [10000, "10000"], [25000, "25000"],
      [50000, "50000"], [200000, "100000"],
    ],
  },
  {
    setter: "setTerminalBell",
    key: "tethra.terminal.bell",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setNotifyWaiting",
    key: "tethra.notify.waiting",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setNotifyDone",
    key: "tethra.notify.done",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setNotifyFailed",
    key: "tethra.notify.failed",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setDefaultShell",
    key: "tethra.shell.default",
    writes: [
      ["", ""], ["/bin/zsh", "/bin/zsh"], [" zsh ", " zsh "],
    ],
  },
  {
    setter: "setLoginShell",
    key: "tethra.shell.login",
    writes: [
      [true, "1"], [false, "0"],
    ],
  },
  {
    setter: "setIdleLockSecs",
    key: "tethra.vault.idleLockSecs",
    writes: [
      [-5, "0"], [0, "0"], [299.6, "300"], [300, "300"], [600, "600"], [900, "900"], [1800, "1800"],
      [3600, "3600"], [14400, "14400"],
    ],
  },
  {
    setter: "setMaterialPref",
    key: "tethra.chrome.material",
    writes: [
      ["opaque", "opaque"], ["vibrant", "vibrant"], ["custom", "custom"], ["acrylic", "acrylic"],
    ],
  },
  {
    setter: "setChromeOpacity",
    key: "tethra.chrome.opacity",
    writes: [
      [50, "85"], [85, "85"], [91.6, "92"], [92, "92"], [100, "100"], [120, "100"],
    ],
  },
  {
    setter: "setTerminalOpacity",
    key: "tethra.terminal.opacity",
    writes: [
      [50, "85"], [85, "85"], [91.6, "92"], [92, "92"], [100, "100"], [120, "100"],
    ],
  },
];
