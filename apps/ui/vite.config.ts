import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const root = path.dirname(fileURLToPath(import.meta.url));
const useMock = process.env.VITE_TETHRA_MOCK === "1";
const mockIpc = path.resolve(root, "src/lib/ipc.mock.ts");
/**
 * The backend module, src/lib/ipc.ts, without its extension: under the
 * project's path as given and as it really is on disk, which differ when the
 * project is reached through a symlink.
 */
const backend = new Set(
  [root, realpathSync(root)].map((dir) => normalizePath(path.join(dir, "src/lib/ipc"))),
);

/**
 * Whether `source` names the backend module: as a relative import written in
 * `importer`, as its path on disk, or as the address the dev server gives the
 * file (its path from the project root, asked for with no importer).
 */
function namesBackend(source: string, importer: string | undefined): boolean {
  let files: string[] = [];
  if (source.startsWith(".")) {
    if (importer) files = [path.resolve(path.dirname(importer), source)];
  } else if (source.startsWith("/") || path.isAbsolute(source)) {
    files = [source, path.join(root, source)];
  }
  return files.some((file) =>
    backend.has(normalizePath(file).replace(/\.(?:ts|js|tsx|jsx|mjs)$/, "")),
  );
}

/**
 * Swap `lib/ipc` → mock when `VITE_TETHRA_MOCK=1` (browser harness).
 *
 * The module is swapped under every name it goes by: "../lib/ipc" from any
 * folder, "./ipc" inside lib, and the dev server's own address for the file.
 * Miss one and a page holds two backends, the mock twice or the mock beside
 * the real bridge, and the hooks the mock puts on `window` belong to
 * whichever copy happened to load last.
 */
function mockIpcPlugin(): Plugin {
  return {
    name: "tethra-mock-ipc",
    enforce: "pre",
    resolveId(source, importer) {
      return useMock && namesBackend(source, importer) ? mockIpc : null;
    },
  };
}

export default defineConfig({
  plugins: [mockIpcPlugin(), tailwindcss(), react()],
  clearScreen: false,
  server: {
    port: useMock ? 5173 : 1420,
    strictPort: true,
  },
  // Not "TAURI_" as well: whatever has the prefix is served to everybody who
  // asks, and the key that signs updates is in TAURI_SIGNING_PRIVATE_KEY.
  envPrefix: ["VITE_"],
  build: {
    target: "es2022",
    minify: process.env.TAURI_DEBUG ? false : "esbuild",
    sourcemap: Boolean(process.env.TAURI_DEBUG),
  },
});
