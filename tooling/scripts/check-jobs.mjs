#!/usr/bin/env node
// BE-015: scheduled jobs are declared and single-flight.
//
// For every jobs file project.json lists (contracts/deploy/jobs.yaml here):
//   - every job has a schedule and an advisory lock id, and no two jobs share
//     a lock id (they would skip each other's runs);
//   - every stack has an entrypoint for it, and the entrypoint file exists.
// Whether a run really is single-flight is a runtime check: each stack's
// single-flight helper is tested with assertSingleFlight, and `make verify`
// runs the broken variants (no lock, a lock never released) to see it fail.
//
// Usage: node tooling/scripts/check-jobs.mjs [jobs.yaml] [--json]

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { LineCounter, parseDocument } from "yaml";
import { report } from "./lib/levels.mjs";
import { PROJECT } from "./lib/context.mjs";
import { LINT_STACK, loadProject } from "./lib/project.mjs";

// The project being checked (lib/context.mjs).
const ROOT = PROJECT.root;
const args = process.argv.slice(2);
const json = args.includes("--json");
const project = loadProject();
const fileArg = args.find((a) => !a.startsWith("--"));
const files = (fileArg ? [path.resolve(fileArg)] : project.jobs.map((f) => path.join(ROOT, f))).filter((f) => existsSync(f));
if (files.length === 0) {
  console.error("check-jobs: no jobs file (project.json); nothing to check.");
  process.exit(0);
}
// Only the stacks this project has need an entrypoint for every job.
const STACKS = project.stacks.map((s) => LINT_STACK[s]).filter(Boolean);

const findings = [];
const lockOwners = new Map(); // lock id → the first job that takes it

for (const jobsFile of files) {
  const lc = new LineCounter();
  const doc = parseDocument(readFileSync(jobsFile, "utf8"), { lineCounter: lc });
  const file = path.relative(ROOT, jobsFile);
  const push = (node, message) => findings.push({ file, line: node?.range ? lc.linePos(node.range[0]).line : 1, native: "jobs:BE-015", message: `BE-015: ${message}` });

  for (const j of doc.get("jobs")?.items ?? []) {
    const name = j.get("name");
    if (!String(j.get("schedule") ?? "").trim()) push(j, `${name} has no schedule: say when the scheduler runs it.`);
    const lockId = j.get("lockId");
    if (lockId === undefined) push(j, `${name} has no lockId: without an advisory lock, every instance runs it at once.`);
    else if (lockOwners.has(lockId)) push(j.get("lockId", true), `${name} shares lockId ${String(lockId)} with ${lockOwners.get(lockId)}: each would skip while the other runs. Give it its own.`);
    else lockOwners.set(lockId, name);
    const entries = j.get("entrypoints");
    for (const stack of STACKS) {
      const e = entries?.get(stack);
      if (!e) push(j, `${name} has no ${stack} entrypoint.`);
      else if (!existsSync(path.join(ROOT, e.get("file")))) push(e, `${name}'s ${stack} entrypoint ${e.get("file")} does not exist.`);
    }
  }
}

// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json });
