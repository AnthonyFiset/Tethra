import assert from "node:assert/strict";
import test from "node:test";

import { promptSays } from "../promptSays";

const PROJ = { cwd: "~/code/proj", branch: "main", host: "box" };

test("a prompt that says what the box says has nothing to add", () => {
  for (const lines of [
    ["~/code/proj %"],
    ["rig@box:~/code/proj$"],
    ["[rig@box proj]$"],
    ["rig@box proj %"],
    ["➜  proj git:(main)"],
    [" ~/code/proj   main ", "❯"],
    ["╭─ ~/c/proj  on  main ─────╮", "╰─ ❯"],
    ["", "…/proj (main)", "$"],
    ["~ $"],
    ["box:proj rig$"],
    [],
  ]) {
    assert.equal(promptSays(lines, PROJ), "", lines.join(" | "));
  }
});

test("what the box does not say is left, word for word", () => {
  const says = (...lines: string[]) => promptSays(lines, PROJ);
  assert.equal(says("(venv) rig@box proj %"), "(venv)");
  assert.equal(says("~/code/proj on main via v22.1.0 took 3s", "❯"), "via v22.1.0 took 3s");
  assert.equal(says("~/code/proj main !1 ?2", "❯"), "!1 ?2");
  assert.equal(says(" ⎈ prod-eu/billing  14:02:11 ", "❯"), "prod-eu/billing 14:02:11");
  assert.equal(says("~/code/proj on other-branch"), "on other-branch");
  const spaced = { cwd: "~/My Files", branch: "main" };
  assert.equal(promptSays(["(venv) ~/My Files main %"], spaced), "(venv)");
  // Another directory than the box has is not the same.
  assert.equal(says("~/elsewhere/lib %"), "~/elsewhere/lib");
});
