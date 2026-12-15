import assert from "node:assert/strict";
import { test } from "node:test";
import { assistRequestFromLine } from "../requestLine";

test("a leading hash and a request is Assist", () => {
  assert.equal(
    assistRequestFromLine("# find the 10 biggest files"),
    "find the 10 biggest files",
  );
  assert.equal(assistRequestFromLine("  #   restart nginx  "), "restart nginx");
});

test("a shell comment without a space, and a hash later in the line, stay with the shell", () => {
  assert.equal(assistRequestFromLine("#comment"), null);
  assert.equal(assistRequestFromLine("echo hi # note"), null);
  assert.equal(assistRequestFromLine("#"), null);
  assert.equal(assistRequestFromLine("#   "), null);
});
