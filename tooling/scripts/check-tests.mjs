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
//   --replace=<old id> --by=<new id>
//                       with --update: a recorded test was renamed, moved or
//                       merged into another. The old id leaves the lock and
//                       the new one joins it, when the old one no longer runs
//                       and the new one ran and wasn't recorded before (a
//                       test this change adds). Several --replace may name one
//                       --by. The count of recorded tests behind a behaviour
//                       can only shrink through a test that takes its place,
//                       so an agent may run it; the lock's diff shows review
//                       which test stands in for which.
//   --accept-removals   with --update: also take the removed tests out. That
//                       loosens the check, so it is a person's call: the
//                       protect hook refuses it to agents, and the lock's diff
//                       is what review sees. A skipped test is never taken out.
//
// Usage: node tooling/scripts/check-tests.mjs [--ci | --update [--replace=<old> --by=<new> ...] [--accept-removals]]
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
// --replace=<old id> --by=<new id>, in pairs: [[old, new], ...].
const replacements = [];
for (const [i, a] of args.entries()) {
  if (a.startsWith("--by=") && !(args[i - 1] ?? "").startsWith("--replace=")) usage(`--by must follow the --replace it answers: ${a}`);
  if (!a.startsWith("--replace=")) continue;
  const by = args[i + 1] ?? "";
  if (!by.startsWith("--by=")) usage(`${a} needs the test that takes its place: --replace=<old id> --by=<new id>`);
  replacements.push([a.slice("--replace=".length), by.slice("--by=".length)]);
}
if (replacements.length && !update) usage("--replace records a change to the lock: use it with --update (`style lock --replace=… --by=…`)");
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
const removedFinding = new Map(); // a removed test's id → its finding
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
      removedFinding.set(id, { ...where, message: `BE-026: ${stack} test ${id} is recorded in the tests lock but no longer runs. Restore it, or, if it was renamed, moved or merged into a new test, record that: ${LOCK} --replace=<old id> --by=<new id>. Removing a test with nothing in its place is a person's call: they run ${ACCEPT}, and review sees the lock change.` });
      findings.push(removedFinding.get(id));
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

// --update: the lock gains the tests that ran, loses the ones a --replace
// names and, with --accept-removals, the other removed ones. Nothing is
// written while a locked test is skipped, a --replace doesn't hold, or a test
// is removed without either.
function record() {
  const replaced = replace();
  if (!replaced) return 1;
  // A replaced test is accounted for: it is neither removed nor a finding.
  for (const st of stacks) removed[st] = removed[st].filter((id) => !replaced.has(id));
  for (const id of replaced.keys()) findings.splice(findings.indexOf(removedFinding.get(id)), 1);
  const gone = stacks.flatMap((st) => removed[st]);
  if (skipped || (gone.length && !acceptRemovals)) {
    if (gone.length && !acceptRemovals) {
      const bySuite = Map.groupBy(gone, suiteOf);
      console.error(`check-tests: ${String(gone.length)} locked test(s) no longer run:\n${[...bySuite].map(([suite, ids]) => `  ${suite}${fileGone(ids[0]) ? " (file deleted)" : ""}: ${names(ids.map((id) => id.slice(suite.length + 2)))}`).join("\n")}\nThe lock is unchanged. Restore them; for one that was renamed, moved or merged into a new test, ${LOCK} --replace=<old id> --by=<new id>; if removing them is intended, a person runs ${ACCEPT}.`);
    }
    report(findings, { json });
    return 1;
  }
  const next = { $comment: COMMENT };
  for (const st of stacks) {
    const keep = (lock?.[st] ?? []).filter((id) => !removed[st].includes(id) && !replaced.has(id));
    next[st] = [...new Set([...keep, ...(ran[st] ?? [])])].sort();
  }
  const added = stacks.reduce((n, st) => n + next[st].filter((id) => !(lock?.[st] ?? []).includes(id)).length, 0);
  if (added === 0 && gone.length === 0 && replaced.size === 0 && lock) {
    console.error(`check-tests: ${lockRel} is up to date.`);
    return 0;
  }
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.error(`check-tests: ${lockRel}: ${String(added)} test(s) added${replaced.size ? `, ${String(replaced.size)} replaced:\n${[...replaced].map(([old, by]) => `  - ${old}\n    → ${by}`).join("\n")}` : ""}${gone.length ? `${replaced.size ? "\n" : ", "}${String(gone.length)} removed:\n${gone.map((id) => `  - ${id}`).join("\n")}` : replaced.size ? "" : "."}`);
  return 0;
}

// The --replace pairs that hold, old id → new id; null (after saying why) when
// one doesn't. The old test must be recorded and gone from a run that would
// show it, and the new one must have run and be new to the lock: an existing
// test can't be named as the stand-in for one that was simply deleted.
function replace() {
  const out = new Map();
  const errors = [];
  for (const [old, by] of replacements) {
    const st = stacks.find((x) => (lock?.[x] ?? []).includes(old));
    const status = st ? new Map((reports[st] ?? []).map((t) => [t.id, t.status])) : new Map();
    if (!st) errors.push(`${old} isn't in the tests lock: copy the id from ${lockRel}.`);
    else if (status.has(old)) errors.push(`${old} still runs: nothing replaces it.`);
    else if (!removed[st].includes(old)) errors.push(`${old}: its suite didn't run here, so the report can't show it is gone. Run that suite's tests too, then ${LOCK} again.`);
    else if (status.get(by) !== "run") errors.push(`${by} ${status.has(by) ? "is skipped" : `isn't in the ${st} test report`}: run the test that takes the place of ${old} first.`);
    else if (lock[st].includes(by)) errors.push(`${by} is recorded already, so it isn't a test this change adds: it can't stand in for ${old}. Removing a test with nothing new in its place is a person's call (${ACCEPT}).`);
    else out.set(old, by);
  }
  if (errors.length === 0) return out;
  console.error(`check-tests: --replace refused; the lock is unchanged.\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  return null;
}

function usage(message) {
  console.error(`check-tests: ${message}`);
  process.exit(2);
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
