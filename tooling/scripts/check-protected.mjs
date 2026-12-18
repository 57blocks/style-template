#!/usr/bin/env node
// Lists the protected files (rules/protected.json) a change touches, so the
// reviewer of a pull request sees at once that it changes what passing means.
// Exit 1 when any is touched. In CI run it on the pull request's diff; the
// approval itself comes from CODEOWNERS review, not from this script.
//
// Usage: node tooling/scripts/check-protected.mjs [--base <git ref>] [--files f1 f2 ...]

import { execFileSync } from "node:child_process";
import path from "node:path";

import { resolveBase } from "./lib/base.mjs";
import { PROJECT } from "./lib/context.mjs";
import { loadProtected } from "./lib/protected.mjs";

const ROOT = PROJECT.root;
const args = process.argv.slice(2);
const match = loadProtected(ROOT);

let files;
const fi = args.indexOf("--files");
if (fi >= 0) files = args.slice(fi + 1);
else {
  const bi = args.indexOf("--base");
  const { mergeBase, error } = resolveBase(ROOT, bi >= 0 ? args[bi + 1] : undefined);
  if (error) {
    console.error(`check-protected: ${error} (--base <ref>, or make check-protected BASE=<ref>)`);
    process.exit(2);
  }
  const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  files = git("diff", "--name-only", mergeBase).split("\n").filter(Boolean);
}

const hits = files.map((f) => [f, match(f)]).filter(([, g]) => g);
if (hits.length === 0) {
  console.log("check-protected: no protected file changed");
  process.exit(0);
}
console.log(`check-protected: ${String(hits.length)} protected file(s) changed; this is a rule change and needs a CODEOWNERS review:`);
for (const [f, g] of hits) console.log(`  ${f}   (${g})`);
process.exit(1);
