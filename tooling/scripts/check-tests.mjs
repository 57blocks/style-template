#!/usr/bin/env node
// BE-026: a recorded test is never removed or skipped silently.
//
// A suite with a deleted or skipped test still passes, so "never loosen or
// delete a test" needs a check. The tests lock (rules/tests.lock, or
// .style/locks/tests.lock in a project) lists every test that runs, per stack,
// and the change that adds or removes a test updates it.
// After a test run, each stack's report (project.json testReports) is compared
// with it:
//   a locked test the report shows skipped  → BE-026 finding (skipped)
//   a locked test missing from the report   → BE-026 finding (removed), when
//     its suite ran (its file, package or class has tests in the report) or
//     its test file is gone. A suite that didn't run here is left alone: a
//     local run covers what the change touched, not every suite.
//   a test not in the lock                  → fine locally; --update records it
// With --ci the run is the full one: every locked test must be there, and a
// test that runs but isn't locked is a finding too (the change didn't record
// it). CI runs that, so a lock that was left behind fails the pull request.
// A missing report is an environment problem (the tests didn't run), not a
// code finding: the message says so and the gate treats it as infra.
//
//   --update            add the tests that ran to the lock (`style lock`).
//                       Refused while a locked test is skipped or removed:
//                       adding only tightens the check, so an agent may run it.
//   --accept-removals   with --update: also take the removed tests out. That
//                       loosens the check, so it is a person's call: the
//                       protect hook refuses it to agents, and the lock's diff
//                       is what review sees. A skipped test is never taken out.
//
// Usage: node tooling/scripts/check-tests.mjs [--ci | --update [--accept-removals]]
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
const acceptRemovals = args.includes("--accept-removals");
const json = args.includes("--json");
const lockArg = args.find((a) => a.startsWith("--lock="));
const lockPath = lockArg ? path.resolve(lockArg.slice("--lock=".length)) : testsLockFile();
const COMMENT = "Every test that runs, per stack (BE-026). `style lock` adds the tests a change brings; a person takes out a test removed on purpose with `style lock --accept-removals`, in a reviewed change.";
const LOCK = "`style lock`";
// Where a project learns how to make its tests write their reports.
const HOW_TO_REPORT = PROJECT.layout === "style" ? "Make the tests write their reports (.style/ADOPTION.md, step 7)" : "Make the tests write their reports (testReports in project.json)";
const ACCEPT = "`style lock --accept-removals`";

const lockText = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
const lock = lockText ? JSON.parse(lockText) : null;

const given = args
  .filter((a) => a.startsWith("--report="))
  .map((a) => a.slice("--report=".length))
  .map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]);
const reportPaths = given.length
  ? Object.fromEntries(given.map(([stack, p]) => [stack, path.resolve(p)]))
  : Object.fromEntries(Object.entries(loadProject().testReports).map(([stack, p]) => [stack, Array.isArray(p) ? p.map((q) => path.join(PROJECT.root, q)) : path.join(PROJECT.root, p)]));

const reports = Object.fromEntries(Object.entries(reportPaths).map(([stack, at]) => [stack, readReports(at, PROJECT.root)]));
const anyRan = Object.values(reports).some((tests) => (tests ?? []).some((t) => t.status === "run"));
if (!lock && (!update || !anyRan)) {
  // A project with no tests yet has nothing to lock: --ci passes until the
  // first test runs, and from then on the change that added it must record it.
  if (ci && anyRan) {
    console.error(`check-tests: tests ran but there is no tests lock. Record it with ${LOCK} after a full test run, and commit it.`);
    process.exit(1);
  }
  const noReport = Object.keys(reportPaths).filter((st) => !reports[st]);
  if (update && noReport.length === Object.keys(reportPaths).length)
    console.error(`check-tests: no test report yet (${noReport.map((st) => [reportPaths[st]].flat().map((p) => path.relative(process.cwd(), p)).join(", ")).join("; ")}), so no tests to record. ${HOW_TO_REPORT}, run the tests, then ${LOCK} again.`);
  else console.error(`check-tests: no tests lock yet; nothing to ${update ? "record: no test ran in the reports" : "check"}.${anyRan ? ` Record one with ${LOCK} after a full test run.` : ""}`);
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
const removed = {};
const missing = [];
let skipped = 0;
let notRun = 0;
for (const stack of stacks) {
  const at = reportPaths[stack];
  const tests = reports[stack] ?? [];
  if (!reports[stack]) missing.push(`${stack} (${at ? [at].flat().map((a) => path.relative(process.cwd(), a)).join(", ") : "no testReports entry"})`);
  const status = new Map(tests.map((t) => [t.id, t.status]));
  const suites = new Set(tests.map((t) => suiteOf(t.id)));
  ran[stack] = tests.filter((t) => t.status === "run").map((t) => t.id);
  removed[stack] = [];
  const locked = new Set(lock?.[stack] ?? []);
  for (const id of locked) {
    const where = { file: lockRel, line: lineOf(id), native: "test-lock" };
    if (!status.has(id)) {
      if (!ci && !suites.has(suiteOf(id)) && !fileGone(id)) {
        notRun++;
        continue;
      }
      removed[stack].push(id);
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock but no longer runs. Restore it. Removing a test is a person's call: they run ${ACCEPT}, and review sees the lock change.` });
    } else if (status.get(id) === "skipped") {
      skipped++;
      findings.push({ ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock and is now skipped. Make it run again; a skipped test still lets the suite pass.` });
    }
  }
  if (ci)
    for (const id of ran[stack].filter((t) => !locked.has(t)))
      findings.push({ file: lockRel, line: 1, native: "test-lock", message: `BE-026: ${stack} test ${id} runs but isn't in the tests lock. Record it with ${LOCK} after running its tests, and commit the lock with the change.` });
}

if (missing.length && !update) {
  // Not a finding: the tests didn't produce a report, so there is nothing to compare.
  console.error(`check-tests: no test report for ${missing.join(", ")}. Run the tests first (make test-db); this is not a code problem.`);
  process.exit(2);
}
if (notRun) console.error(`check-tests: ${String(notRun)} locked test(s) in suites that didn't run here are not checked; CI checks them all.`);

if (update && missing.length) console.error(`check-tests: no test report for ${missing.join(", ")}: those tests aren't recorded this time. ${HOW_TO_REPORT}, and run them before ${LOCK}.`);
if (update) process.exit(record());
report(findings, { json });

// --update: the lock gains the tests that ran and, with --accept-removals,
// loses the removed ones. Nothing is written while a locked test is skipped,
// or removed without --accept-removals.
function record() {
  const gone = stacks.flatMap((st) => removed[st]);
  if (skipped || (gone.length && !acceptRemovals)) {
    if (gone.length && !acceptRemovals) {
      const bySuite = Map.groupBy(gone, suiteOf);
      console.error(`check-tests: ${String(gone.length)} locked test(s) no longer run:\n${[...bySuite].map(([suite, ids]) => `  ${suite}${fileGone(ids[0]) ? " (file deleted)" : ""}: ${names(ids.map((id) => id.slice(suite.length + 2)))}`).join("\n")}\nThe lock is unchanged. Restore them, or, if removing them is intended, a person runs ${ACCEPT}.`);
    }
    report(findings, { json });
    return 1;
  }
  const next = { $comment: COMMENT };
  for (const st of stacks) {
    const keep = (lock?.[st] ?? []).filter((id) => !removed[st].includes(id));
    next[st] = [...new Set([...keep, ...(ran[st] ?? [])])].sort();
  }
  const added = stacks.reduce((n, st) => n + next[st].filter((id) => !(lock?.[st] ?? []).includes(id)).length, 0);
  if (added === 0 && gone.length === 0 && lock) {
    console.error(`check-tests: ${lockRel} is up to date.`);
    return 0;
  }
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.error(`check-tests: ${lockRel}: ${String(added)} test(s) added${gone.length ? `, ${String(gone.length)} removed:\n${gone.map((id) => `  - ${id}`).join("\n")}` : "."}`);
  return 0;
}

// The names of a suite's removed tests, a few of them when there are many.
function names(list) {
  return list.length <= 5 ? list.join("; ") : `${String(list.length)} tests (${list.slice(0, 3).join("; ")}; …)`;
}

// A test whose file is gone: the suite part of its id is a path in the project
// (TypeScript and Python test files) that no longer exists. A Go package or a
// JVM class isn't a path; it counts as removed only when its suite ran.
function fileGone(id) {
  const suite = suiteOf(id);
  return /\.[cm]?[jt]sx?$|\.py$/.test(suite) && !existsSync(path.join(PROJECT.root, suite));
}

// The suite a test belongs to: the first part of its id (a test file, a Go
// package, a Python module, a JVM class).
function suiteOf(id) {
  const i = id.indexOf("::");
  return i < 0 ? id : id.slice(0, i);
}

// The line of the lock that records a test id, so a finding points at it.
function lineOf(id) {
  const i = (lockText ?? "").split("\n").findIndex((l) => l.includes(JSON.stringify(id)));
  return i < 0 ? 1 : i + 1;
}
