#!/usr/bin/env node
// BE-026: a recorded test is never removed or skipped silently.
//
// A suite with a deleted or skipped test still passes, so "never loosen or
// delete a test" needs a check. The tests lock (rules/tests.lock, or
// .style/locks/tests.lock in a project) lists every test that ran, per stack.
// After a test run, each stack's report (project.json testReports) is compared
// with it:
//   a locked test missing from the report   → BE-026 finding (removed)
//   a locked test the report shows skipped  → BE-026 finding (skipped)
//   a test not in the lock                  → fine: new tests are welcome
// A missing report is an environment problem (the tests didn't run), not a
// code finding: the message says so and the gate treats it as infra.
//
// `--update` records the tests that ran, and only when nothing is missing or
// skipped. A change commits the updated lock with its new tests, like the
// migration lock, and CI fails while it is stale. Removing a test on purpose is a reviewed change to the lock itself.
//
// Usage: node tooling/scripts/check-tests.mjs [--update] [--json]
//          [--lock=<file>] [--report=<stack>=<path> ...] [--all-rules]
//   (without --report, the reports come from project.json testReports)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PROJECT, testsLockFile } from "./lib/context.mjs";
import { report } from "./lib/levels.mjs";
import { loadProject } from "./lib/project.mjs";
import { readReports } from "./lib/test-reports.mjs";

const args = process.argv.slice(2);
const update = args.includes("--update");
const json = args.includes("--json");
const lockArg = args.find((a) => a.startsWith("--lock="));
const lockPath = lockArg ? path.resolve(lockArg.slice("--lock=".length)) : testsLockFile();
const given = args
  .filter((a) => a.startsWith("--report="))
  .map((a) => a.slice("--report=".length))
  .map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]);
const reportPaths = given.length
  ? Object.fromEntries(given.map(([stack, p]) => [stack, path.resolve(p)]))
  : Object.fromEntries(Object.entries(loadProject().testReports).map(([stack, p]) => [stack, Array.isArray(p) ? p.map((q) => path.join(PROJECT.root, q)) : path.join(PROJECT.root, p)]));

const lockText = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
const lock = lockText ? JSON.parse(lockText) : null;
if (!lock && !update) {
  console.error("check-tests: no tests lock yet; nothing to check.");
  process.exit(0);
}
const stacks = [...new Set([...Object.keys(lock ?? {}).filter((k) => !k.startsWith("$")), ...Object.keys(reportPaths)])].sort();
if (stacks.length === 0) {
  console.error("check-tests: no test reports in project.json (testReports); nothing to check.");
  process.exit(0);
}

const lockRel = path.relative(process.cwd(), lockPath);
const findings = [];
const ran = {};
const missing = [];
for (const stack of stacks) {
  const at = reportPaths[stack];
  const tests = at ? readReports(at, PROJECT.root) : null;
  if (!tests) {
    missing.push(`${stack} (${at ? [at].flat().map((a) => path.relative(process.cwd(), a)).join(", ") : "no testReports entry"})`);
    continue;
  }
  const status = new Map(tests.map((t) => [t.id, t.status]));
  ran[stack] = tests.filter((t) => t.status === "run").map((t) => t.id);
  for (const id of lock?.[stack] ?? []) {
    const where = { file: lockRel, line: lineOf(id), native: "test-lock" };
    if (!status.has(id))
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock but no longer runs. Restore it; if it must go, say so: removing a test is a reviewed change to the lock.` });
    else if (status.get(id) === "skipped")
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock and is now skipped. Make it run again; a skipped test still lets the suite pass.` });
  }
}

if (missing.length) {
  // Not a finding: the tests didn't produce a report, so there is nothing to compare.
  console.error(`check-tests: no test report for ${missing.join(", ")}. Run the tests first (make test-db); this is not a code problem.`);
  process.exit(2);
}

if (update && findings.length === 0) {
  const next = { $comment: lock?.$comment ?? "Every test that ran, per stack (BE-026). Written by `check-tests.mjs --update` and committed with each change; edited by hand only to remove a test on purpose, in a reviewed change." };
  // With no findings every locked test ran, so the tests that ran are the whole new lock.
  for (const stack of stacks) next[stack] = [...new Set(ran[stack])].sort();
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
}

report(findings, { json });

// The line of the lock that records a test id, so a finding points at it.
function lineOf(id) {
  const i = lockText.split("\n").findIndex((l) => l.includes(JSON.stringify(id)));
  return i < 0 ? 1 : i + 1;
}
