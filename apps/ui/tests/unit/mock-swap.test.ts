// The browser harness swaps the app's backend module, src/lib/ipc.ts, for the
// mock. A page must end up with exactly one backend: were the module swapped
// under one of its names and not under another, the page would load the mock
// twice, or the mock beside the real bridge, and the hooks the mock puts on
// `window` would belong to whichever copy happened to load last.
//
// This asks Vite's own resolver, loaded from the real vite.config.ts, what
// each way of naming the module comes to. It opens no port.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

const UI = path.resolve("apps", "ui");

/** Every way the UI or the dev server names a module: [what is written, in which file]. */
const NAMES: [source: string, importer: string | null][] = [
  ["../lib/ipc", "src/terminal/any.ts"],
  ["./lib/ipc", "src/App.tsx"],
  ["./ipc", "src/lib/accent.ts"],
  ["./ipc.ts", "src/lib/accent.ts"],
  // The address the dev server gives the file, asked for with no importer.
  ["/src/lib/ipc.ts", null],
  // The file's path on disk.
  [path.join(UI, "src", "lib", "ipc.ts"), null],
];

/** Runs in apps/ui, so that `vite` is the one installed there. */
const ASK = `
import path from "node:path";
import { createServer } from "vite";
const [cacheDir, names] = [process.argv[1], JSON.parse(process.argv[2])];
const root = process.cwd();
const server = await createServer({
  configFile: path.join(root, "vite.config.ts"),
  logLevel: "silent",
  cacheDir,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
});
const found = [];
for (const [source, importer] of names) {
  const id = await server.pluginContainer.resolveId(source, importer ? path.join(root, importer) : undefined);
  found.push(id ? path.relative(root, id.id).split(path.sep).join("/") : null);
}
await server.close();
console.log(JSON.stringify(found));
`;

function resolved(t: TestContext, mock: boolean, names: [string, string | null][]): (string | null)[] {
  const cache = mkdtempSync(path.join(os.tmpdir(), "tethra-mock-swap-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", ASK, cache, JSON.stringify(names)], {
    cwd: UI,
    encoding: "utf8",
    env: { ...process.env, VITE_TETHRA_MOCK: mock ? "1" : "" },
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as (string | null)[];
}

describe("the mock swap of the browser harness", () => {
  test("with the switch on, every name of the backend module leads to the mock", (t) => {
    const found = resolved(t, true, NAMES);
    assert.deepEqual(
      NAMES.map(([source, importer], i) => `${source} in ${importer ?? "(asked of the server)"} -> ${found[i]}`),
      NAMES.map(([source, importer]) => `${source} in ${importer ?? "(asked of the server)"} -> src/lib/ipc.mock.ts`),
    );
  });

  test("with the switch off, every name leads to the real module", (t) => {
    assert.deepEqual(resolved(t, false, NAMES), NAMES.map(() => "src/lib/ipc.ts"));
  });

  test("only that one file is swapped", (t) => {
    const others: [string, string | null][] = [
      // A neighbour of the backend module, and a file of the same name elsewhere.
      ["../lib/prefs", "src/terminal/any.ts"],
      ["./lib/ipc", "node_modules/some-package/index.js"],
      ["./ipc", "src/dev/any.ts"],
    ];
    assert.deepEqual(resolved(t, true, others), ["src/lib/prefs.ts", null, null]);
  });
});
