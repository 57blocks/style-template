#!/usr/bin/env node
// BE-026: a recorded test is never removed or skipped silently.
//
// A suite with a deleted or skipped test still passes, so "never loosen or
// delete a test" needs a check. The tests lock (rules/tests.lock, or
// .style/locks/tests.lock in a project) lists every test that runs, per stack,
// and whoever adds or removes a test updates it in the same change.
// After a test run, each stack's report (project.json testReports) is compared
// with it:
//   a locked test the report shows skipped  → BE-026 finding (skipped)
//   a locked test missing from the report   → BE-026 finding (removed), when
//     its suite ran (its file, package or class has tests in the report). A
//     suite that didn't run here is left alone: a local run covers what the
//     change touched, not every suite.
//   a test not in the lock                  → fine locally; --update records it
// With --ci the run is the full one: every locked test must be there, and a
// test that runs but isn't locked is a finding too (the change didn't record
// it). CI runs that, so a lock that was left behind fails the pull request.
// A missing report is an environment problem (the tests didn't run), not a
// code finding: the message says so and the gate treats it as infra.
//
//   --update            add the tests that ran to the lock; refused while there
//                       are findings, so it never hides a removed test
//   --remove <id>...    take tests out of the lock on purpose: an id, or a
//                       suite (every test whose id starts with `<suite>::`);
//                       the lock's diff is what review sees
//
// Usage: node tooling/scripts/check-tests.mjs [--ci | --update | --remove <id>...]
//          [--json] [--lock=<file>] [--report=<stack>=<path> ...] [--all-rules]
//   (without --report, the reports come from project.json testReports)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PROJECT, testsLockFile } from "./lib/context.mjs";
import { report } from "./lib/levels.mjs";
import { loadProject } from "./lib/project.mjs";
import { readReports } from "./lib/test-reports.mjs";

const args = process.argv.slice(2);
const ci = args.includes("--ci");
const update = args.includes("--update");
const removeAt = args.indexOf("--remove");
const toRemove = removeAt < 0 ? [] : args.slice(removeAt + 1).filter((a) => !a.startsWith("--"));
const json = args.includes("--json");
const lockArg = args.find((a) => a.startsWith("--lock="));
const lockPath = lockArg ? path.resolve(lockArg.slice("--lock=".length)) : testsLockFile();
const COMMENT = "Every test that runs, per stack (BE-026). A change that adds tests records them with `style tests --update`; one that removes a test on purpose takes it out with `style tests --remove <id>`, in a reviewed change.";

const lockText = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
const lock = lockText ? JSON.parse(lockText) : null;

if (removeAt >= 0) process.exit(remove());

const given = args
  .filter((a) => a.startsWith("--report="))
  .map((a) => a.slice("--report=".length))
  .map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]);
const reportPaths = given.length
  ? Object.fromEntries(given.map(([stack, p]) => [stack, path.resolve(p)]))
  : Object.fromEntries(Object.entries(loadProject().testReports).map(([stack, p]) => [stack, Array.isArray(p) ? p.map((q) => path.join(PROJECT.root, q)) : path.join(PROJECT.root, p)]));

if (!lock && !update) {
  // A project with no tests yet has nothing to lock: --ci passes until the
  // first test runs, and from then on the change that added it must record it.
  const anyRan = Object.values(reportPaths).some((at) => (readReports(at, PROJECT.root) ?? []).some((t) => t.status === "run"));
  if (ci && anyRan) {
    console.error(`check-tests: tests ran but there is no tests lock. Record it with ${hint("--update")} after a full test run, and commit it.`);
    process.exit(1);
  }
  console.error(`check-tests: no tests lock yet; nothing to check.${anyRan ? ` Record one with ${hint("--update")} after a full test run.` : ""}`);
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
let notRun = 0;
for (const stack of stacks) {
  const at = reportPaths[stack];
  const tests = at ? readReports(at, PROJECT.root) : null;
  if (!tests) {
    missing.push(`${stack} (${at ? [at].flat().map((a) => path.relative(process.cwd(), a)).join(", ") : "no testReports entry"})`);
    continue;
  }
  const status = new Map(tests.map((t) => [t.id, t.status]));
  const suites = new Set(tests.map((t) => suiteOf(t.id)));
  ran[stack] = tests.filter((t) => t.status === "run").map((t) => t.id);
  const locked = new Set(lock?.[stack] ?? []);
  for (const id of locked) {
    const where = { file: lockRel, line: lineOf(id), native: "test-lock" };
    if (!status.has(id)) {
      if (!ci && !suites.has(suiteOf(id))) {
        notRun++;
        continue;
      }
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock but no longer runs. Restore it; if it must go, take it out of the lock on purpose (${hint(`--remove ${JSON.stringify(id)}`)}): removing a test is a reviewed change.` });
    } else if (status.get(id) === "skipped")
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock and is now skipped. Make it run again; a skipped test still lets the suite pass.` });
  }
  if (ci)
    for (const id of ran[stack].filter((t) => !locked.has(t)))
      findings.push({ file: lockRel, line: 1, native: "test-lock", message: `BE-026: ${stack} test ${id} runs but isn't in the tests lock. Record it with ${hint("--update")} after running its tests, and commit the lock with the change.` });
}

if (missing.length && !update) {
  // Not a finding: the tests didn't produce a report, so there is nothing to compare.
  console.error(`check-tests: no test report for ${missing.join(", ")}. Run the tests first (make test-db); this is not a code problem.`);
  process.exit(2);
}
if (notRun) console.error(`check-tests: ${String(notRun)} locked test(s) in suites that didn't run here are not checked; CI checks them all.`);

if (update && findings.length === 0) {
  const next = { $comment: COMMENT };
  // Only additions: a locked test that didn't run here stays, and one that
  // is gone leaves the lock only through --remove.
  for (const stack of stacks) next[stack] = [...new Set([...(lock?.[stack] ?? []), ...(ran[stack] ?? [])])].sort();
  const added = stacks.reduce((n, st) => n + next[st].length - (lock?.[st]?.length ?? 0), 0);
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.error(`check-tests: recorded ${String(added)} new test(s) in ${lockRel}.`);
}

report(findings, { json });

// Takes the given tests, or every test of the given suites, out of the lock.
function remove() {
  if (!lock || toRemove.length === 0) {
    console.error(lock ? "check-tests: --remove needs test ids or suites (as the lock spells them)." : "check-tests: no tests lock; nothing to remove.");
    return 2;
  }
  const next = { ...lock, $comment: COMMENT };
  const gone = [];
  for (const [stack, ids] of Object.entries(lock)) {
    if (stack.startsWith("$")) continue;
    next[stack] = ids.filter((id) => {
      const hit = toRemove.some((r) => id === r || id.startsWith(`${r}::`));
      if (hit) gone.push(id);
      return !hit;
    });
  }
  const unmatched = toRemove.filter((r) => !gone.some((id) => id === r || id.startsWith(`${r}::`)));
  if (unmatched.length) {
    console.error(`check-tests: not in the lock: ${unmatched.join(", ")}. Nothing removed.`);
    return 1;
  }
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.error(`check-tests: removed ${String(gone.length)} test(s) from ${path.relative(process.cwd(), lockPath)}:\n${gone.map((id) => `  ${id}`).join("\n")}`);
  return 0;
}

// The suite a test belongs to: the first part of its id (a test file, a Go
// package, a Python module, a JVM class).
function suiteOf(id) {
  const i = id.indexOf("::");
  return i < 0 ? id : id.slice(0, i);
}

// The command to run, as a project spells it (`style tests …`) or the template.
function hint(flag) {
  return `\`style tests ${flag}\``;
}

// The line of the lock that records a test id, so a finding points at it.
function lineOf(id) {
  const i = (lockText ?? "").split("\n").findIndex((l) => l.includes(JSON.stringify(id)));
  return i < 0 ? 1 : i + 1;
}
