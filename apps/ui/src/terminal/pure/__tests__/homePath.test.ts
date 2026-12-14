import assert from "node:assert/strict";
import { test } from "node:test";

import { directoryName, homesOf, tildePath } from "../homePath";

test("only the account's own home becomes a tilde", () => {
  const homes = homesOf("dev");
  assert.equal(tildePath("/home/dev", homes), "~");
  assert.equal(tildePath("/home/dev/", homes), "~/");
  assert.equal(tildePath("/Users/dev/src/app", homes), "~/src/app");
  assert.equal(tildePath("/home/developer/src", homes), "/home/developer/src");
  assert.equal(tildePath("/home/other/src", homes), "/home/other/src");
  assert.equal(tildePath("/srv/home/dev", homes), "/srv/home/dev");
  assert.equal(tildePath("/root/x", homes), "/root/x");
  assert.equal(tildePath("/root/x", homesOf("root")), "~/x");
  // Nothing is known of an account without a name.
  assert.equal(tildePath("/home/dev", homesOf("")), "/home/dev");
  assert.deepEqual(homesOf("../dev"), []);
  // A home that is given is taken as it is, and the top is nobody's home.
  assert.equal(tildePath("C:/Users/dev/src", ["C:/Users/dev/"]), "~/src");
  assert.equal(tildePath("/srv", ["/"]), "/srv");
});

test("a directory is named by its last part", () => {
  assert.equal(directoryName("~/src/app"), "app");
  assert.equal(directoryName("/srv/www/"), "www");
  assert.equal(directoryName("~"), "~");
  assert.equal(directoryName("/"), "/");
  assert.equal(directoryName(""), "");
});
