// What a file opens in whose path is clicked in a terminal. Only what is
// installed is offered, so the row is there once the app has said what is.
import { useEffect, useSyncExternalStore } from "react";

import { PREFS, setPref, usePref, type FileEditorPref } from "../../lib/prefs";
import {
  EDITOR_NAMES,
  editorInUse,
  knownEditors,
  refreshEditors,
  subscribeEditors,
} from "../../terminal/fileLinks";
import { PrefRow, SELECT } from "./rows";

const TITLE = "Open files with";

export function FileEditorRow(): React.JSX.Element | null {
  const chosen = usePref("fileEditor");
  const editors = useSyncExternalStore(subscribeEditors, knownEditors, knownEditors);
  // One can have been installed since the app started.
  useEffect(() => void refreshEditors(), []);
  if (editors.length === 0) return null;
  const standard = PREFS.fileEditor.def;
  return (
    <PrefRow
      row="terminal.files"
      title={TITLE}
      detail="Command-click a file path in the output of a local tab. Files open as text. Folders, and files that are not text, are shown in the Finder."
      defaultLabel={EDITOR_NAMES[standard]}
      atDefault={chosen === standard}
      onReset={() => setPref("fileEditor", standard)}
    >
      <select
        aria-label={TITLE}
        className={SELECT}
        // Where the chosen one has been removed, the one that takes its place.
        value={editorInUse()}
        onChange={(event) => setPref("fileEditor", event.target.value as FileEditorPref)}
      >
        {editors.map((editor) => (
          <option key={editor} value={editor}>
            {EDITOR_NAMES[editor]}
          </option>
        ))}
      </select>
    </PrefRow>
  );
}
