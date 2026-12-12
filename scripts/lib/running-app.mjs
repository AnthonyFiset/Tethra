// The dev app that scripts/dev-app.mjs has started, as the other scripts see it.

import { readFileSync } from "node:fs";
import path from "node:path";

import { callApp } from "./app-driver.mjs";
import { appDirectory } from "./worktree.mjs";

/** The file that is there while the app can be driven: { bridge, ui, launcher, app }. */
export const RUN_FILE = "run.json";
export const TOKEN_FILE = "bridge-token";

/** Fails when no app is up in `dir`, by default the one of this checkout. */
export function connectApp(dir) {
  const root = appDirectory(dir);
  let port;
  let token;
  try {
    port = JSON.parse(readFileSync(path.join(root, RUN_FILE), "utf8")).bridge;
    token = readFileSync(path.join(root, TOKEN_FILE), "utf8");
  } catch {
    throw new Error(`no app is up in ${root}: node scripts/dev-app.mjs up`);
  }
  const call = async (name, js) => {
    const { ok, value } = await callApp({ port, token, name, js });
    if (!ok) throw new Error(value);
    return JSON.parse(value);
  };
  return {
    root,
    status: () => call("status"),
    /** Runs the body of an async function in the page; resolves to what it returns. */
    eval: (js) => call("eval", js),
    picture: async () => Buffer.from(await call("eval", "return dev.picture()"), "base64"),
  };
}
