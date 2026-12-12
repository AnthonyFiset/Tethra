#!/usr/bin/env node
// Stands in for Chrome in the tests of `node scripts/replay.mjs run`: it speaks
// the few commands of the DevTools protocol that the run uses, on descriptors
// 3 and 4 as Chrome does with --remote-debugging-pipe, and opens no page.
//
// FAKE_CHROME is JSON:
//   reports   what the page script "returns", one per replay; the last repeats
//   silentAt  a command it leaves without an answer, and everything after it
//   pidFile   where it writes its process id

import { createReadStream, createWriteStream, writeFileSync } from "node:fs";

const { reports, silentAt = null, pidFile = null } = JSON.parse(process.env.FAKE_CHROME);
if (pidFile) writeFileSync(pidFile, String(process.pid));

const answers = createWriteStream("", { fd: 4 });
const say = (message) => answers.write(`${JSON.stringify(message)}\0`);
let replays = 0;
let silent = false;

function answer({ id, method, sessionId }) {
  if (method === silentAt) silent = true;
  if (silent) return;
  const result = {};
  if (method === "Target.createBrowserContext") result.browserContextId = "context";
  if (method === "Target.createTarget") result.targetId = "target";
  if (method === "Target.attachToTarget") result.sessionId = "session";
  if (method === "Page.captureScreenshot") result.data = "";
  if (method === "Runtime.evaluate") {
    result.result = { value: JSON.stringify(reports[Math.min(replays, reports.length - 1)]) };
    replays += 1;
  }
  say({ id, result });
  if (method === "Page.navigate") say({ method: "Page.loadEventFired", params: {}, sessionId });
  if (method === "Browser.close") process.exit(0);
}

let rest = "";
createReadStream("", { fd: 3 })
  .on("data", (chunk) => {
    const messages = (rest + chunk.toString("utf8")).split("\0");
    rest = messages.pop();
    messages.forEach((message) => answer(JSON.parse(message)));
  })
  .on("end", () => process.exit(0));
