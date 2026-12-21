// Tests for strayCopy in tooling/scripts/lib/context.mjs: only the project's own
// copy of the template (.style/node_modules) may run its checks.
// node --test tooling/scripts/context.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { strayCopy } from "./lib/context.mjs";

const NAME = "style-template";

// A copy of the template's package.json at dir, as an install would leave it.
function copyAt(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: NAME }));
  return dir;
}

// A project set up by init: .style/ with its own installed copy.
function project({ installed = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "stray-"));
  const config = path.join(root, ".style");
  mkdirSync(config);
  if (installed) copyAt(path.join(config, "node_modules", NAME));
  return { root, config, layout: "style" };
}

test("the project's own copy runs", () => {
  const p = project();
  assert.equal(strayCopy(path.join(p.config, "node_modules", NAME), p), null);
});

test("a copy from the root node_modules is refused, naming the project's copy", () => {
  const p = project();
  const root = copyAt(path.join(p.root, "node_modules", NAME));
  const why = strayCopy(root, p);
  assert.match(why, /not the project's copy \(\.style\/node_modules\/style-template/);
  assert.match(why, /\.style\/node_modules\/\.bin\/style/);
});

test("with the project's copy not installed, any installed copy is refused", () => {
  const p = project({ installed: false });
  const root = copyAt(path.join(p.root, "node_modules", NAME));
  assert.match(strayCopy(root, p), /isn't installed: run `npm --prefix \.style ci`/);
});

test("a source checkout of the template runs anywhere", () => {
  const p = project();
  const checkout = copyAt(path.join(mkdtempSync(path.join(tmpdir(), "checkout-")), "style-template"));
  assert.equal(strayCopy(checkout, p), null);
});

test("the template's own repository has no project copy to compare", () => {
  const p = { ...project(), layout: "template" };
  assert.equal(strayCopy(copyAt(path.join(p.root, "node_modules", NAME)), p), null);
});
