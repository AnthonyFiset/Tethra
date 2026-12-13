// The names in the file browser are chosen by whoever can write to the host.
// Each is shown as it is, and not as what its characters make of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";

import { TooltipProvider } from "../../components/ui/Tooltip";
import type { FileEntryDto } from "../../lib/generated/FileEntryDto";
import { DISPLAY_MARK } from "../../terminal/pure/displaySafe";
import { sizeText } from "../../terminal/pure/sizeText";
import { FilePane } from "../FilePane";
import { formatBytes } from "../path";
import { TransferQueuePanel } from "../TransferQueuePanel";

const nothing = (): void => undefined;
/** Reads "holidaydnammoc.jpg" to the eye. */
const NAME = "holiday\u202egpj.command";
const SEEN = `holiday${DISPLAY_MARK}gpj.command`;

function folder(names: string[], path = "/home/rig"): string {
  const entries = names.map(
    (name): FileEntryDto => ({ name, path: `${path}/${name}`, fileType: "file", size: 12n, modifiedUnix: null, permissions: null }) as FileEntryDto,
  );
  const pane = createElement(FilePane, {
    title: "Remote", side: "remote", path, parentPath: "/home", entries, loading: false,
    onNavigate: nothing, onRefresh: nothing, onSelect: nothing, onCreateFolder: nothing,
    onRename: nothing, onDelete: nothing, onDropPayload: nothing,
  });
  return renderToStaticMarkup(createElement(TooltipProvider, null, pane));
}

test("a name that turns its own letters round is shown in the order it has", () => {
  const html = folder([NAME, "line1\nline2", "a\u200bb", "漢字 👩\u200d👧.txt"], `/home/rig/${NAME}`);
  assert.doesNotMatch(html, /[\u202a-\u202e\u2066-\u2069\u200b]/);
  // In its row, on the two buttons for it, and the folder twice in the header.
  assert.equal(html.split(SEEN).length - 1, 5);
  for (const label of [`Rename ${SEEN}`, `Delete ${SEEN}`, "漢字 👩\u200d👧.txt"]) {
    assert.ok(html.includes(label), label);
  }
  assert.ok(html.includes(`>a${DISPLAY_MARK}b<`));
});

test("no two names read as the same one", () => {
  // In a sentence a line break is a space and a control character is nothing.
  const html = folder(["two lines", "two\nlines", "two\tlines", "end", "end\u0001", "end\u0085"]);
  for (const [seen, times] of [["two lines", 1], [`two${DISPLAY_MARK}lines`, 2], ["end", 1], [`end${DISPLAY_MARK}`, 2]] as const) {
    assert.equal(html.split(`>${seen}<`).length - 1, times, seen);
  }
});

test("so it is in the list of transfers, with the file that is under way and what went wrong", () => {
  const item = { direction: "download", localPath: "", remotePath: "", bytesTransferred: 0, totalBytes: 0 } as const;
  const html = renderToStaticMarkup(
    createElement(TransferQueuePanel, {
      items: [
        { ...item, id: "1", label: NAME, status: "running", currentFile: `a/${NAME}` },
        { ...item, id: "2", label: "b", status: "failed", error: `Left out:\n${NAME}` },
      ] as never,
      onPause: nothing, onResume: nothing, onCancel: nothing, onRetry: nothing, onClearCompleted: nothing,
    }),
  );
  assert.doesNotMatch(html, /\u202e/);
  for (const text of [`>${SEEN}<`, `a/${SEEN}`, `Left out:\n${SEEN}`]) assert.ok(html.includes(text), text);
});

test("a size is written as in the rest of the app", () => {
  assert.match(folder(["notes.txt"]), />12 bytes</);
  for (const size of [0, 1, 512, 1024, 1536, 1024 * 1024 - 40, 5 * 1024 ** 3]) {
    assert.equal(formatBytes(BigInt(size)), sizeText(size));
  }
  // Where the host does not say it.
  assert.equal(formatBytes(null), "—");
  assert.equal(formatBytes(undefined), "—");
});
