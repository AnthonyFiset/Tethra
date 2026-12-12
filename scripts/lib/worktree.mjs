// Where the dev app of this checkout lives: its directory and its ports.
// Every checkout has its own, so that two of them do not meet.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));

/** From 50 to 949, always the same for a checkout; scripts/host-rig.sh has the same. */
export function checkoutSlot(repo = REPO) {
  return (parseInt(createHash("sha256").update(repo).digest("hex").slice(0, 8), 16) % 900) + 50;
}

/**
 * The one way to write the address of a server on this computer. Never the
 * name localhost: it stands for [::1] first, and another process may listen
 * there and be taken for ours.
 */
export const localUrl = (port) => `http://127.0.0.1:${port}`;

/**
 * The port of the page and that of the bridge. With a first port they are that
 * one and the next.
 */
export function appPorts(first = process.env.TETHRA_APP_FIRST_PORT) {
  if (first === undefined || first === "") {
    const slot = checkoutSlot();
    return { ui: 14000 + slot, bridge: 16000 + slot };
  }
  const port = Number(first);
  if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error(`not a port: ${first}`);
  return { ui: port, bridge: port + 1 };
}

/** The directory of the dev app: data, home, logs, and what its programs leave. */
export function appDirectory(dir = process.env.TETHRA_APP_DIR) {
  return dir ? path.resolve(dir) : path.join(realpathSync(os.tmpdir()), `tethra-app-${checkoutSlot()}`);
}
