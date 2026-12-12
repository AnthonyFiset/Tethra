#!/usr/bin/env node
// Drive the real app from the command line: run JavaScript in its page, read
// its terminals, take a picture.
//
//   node scripts/dev-app.mjs up                  start it first
//
//   node scripts/app-drive.mjs status            is the page connected?
//   node scripts/app-drive.mjs eval 'return dev.sessions()'
//   node scripts/app-drive.mjs snapshot [session] [rows of scrollback]
//   node scripts/app-drive.mjs shot [out.png]    the page as WebKit draws it
//
// --dir DIR (or TETHRA_APP_DIR) names the app when it is not this checkout's.
//
// `dev` is the object at the end of apps/ui/src/dev/bridge.ts.

import { writeFileSync } from "node:fs";

import { connectApp } from "./lib/running-app.mjs";

const USAGE = "usage: node scripts/app-drive.mjs [--dir DIR] status | eval <js> | snapshot [session] [rows] | shot [out.png]";

function usage(problem) {
  console.error(`app-drive: ${problem}\n\n${USAGE}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let dir;
if (args[0] === "--dir") {
  [, dir] = args.splice(0, 2);
  if (!dir) usage("--dir needs a directory");
}
const [command = "status", ...rest] = args;

if (command === "serve") {
  usage(
    "there is no separate driver any more. `node scripts/dev-app.mjs up` starts the app with its driver;\n" +
      "an app started in another way (`tauri dev`) cannot be driven.",
  );
}

try {
  const app = connectApp(dir);
  if (command === "status") {
    console.log(JSON.stringify(await app.status(), null, 2));
  } else if (command === "eval") {
    if (rest.length === 0) usage("eval needs JavaScript");
    console.log(JSON.stringify(await app.eval(rest.join(" ")), null, 2));
  } else if (command === "snapshot") {
    const [session, rows = "0"] = rest;
    const options = JSON.stringify({ scrollback: Number(rows) || 0 });
    const which = session ? `[${JSON.stringify(session)}]` : "dev.sessions()";
    console.log(JSON.stringify(await app.eval(`return ${which}.map((id) => dev.snapshot(id, ${options}))`), null, 2));
  } else if (command === "shot") {
    const file = rest[0] ?? "tethra.png";
    writeFileSync(file, await app.picture());
    console.log(file);
  } else usage(`unknown command ${JSON.stringify(command)}`);
} catch (error) {
  console.error(`app-drive: ${error.message}`);
  process.exit(1);
}
