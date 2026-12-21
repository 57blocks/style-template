#!/usr/bin/env node
// BE-015: scheduled jobs are declared, scheduled often enough, and single-flight.
//
// For contracts/deploy/jobs.yaml against contracts/api/openapi.yaml and the code:
//   - every write operation with x-idempotency-ttl has a job that `enforces` it;
//   - the job's cron schedule runs at least every TTL/2;
//   - the job has a lockId, and every stack's entrypoint file exists and
//     contains that lock id (the run takes the advisory lock);
//   - every stack has an entrypoint.
// Whether the lock really makes runs single-flight is a runtime check: the
// assertSingleFlight helpers, run by `make verify` against golden and broken jobs.
//
// Usage: node tooling/scripts/check-jobs.mjs [jobs.yaml] [--json]

import { existsSync, readdirSync, readFileSync } from "node:fs";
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
const jobsArg = args.find((a) => !a.startsWith("--")) ?? (project.jobs && path.join(ROOT, project.jobs));
if (!jobsArg || !existsSync(jobsArg)) {
  console.error("check-jobs: no jobs file (project.json); nothing to check.");
  process.exit(0);
}
const jobsFile = path.resolve(jobsArg);
// Only the stacks this project has need an entrypoint for every job.
const STACKS = project.stacks.map((s) => LINT_STACK[s]).filter(Boolean);

const lc = new LineCounter();
const doc = parseDocument(readFileSync(jobsFile, "utf8"), { lineCounter: lc });
const line = (node) => (node?.range ? lc.linePos(node.range[0]).line : 1);
// Every operation of every spec, for the keys each job must expire.
const specs = project.apis.map((e) => parseDocument(readFileSync(path.join(ROOT, e.spec), "utf8")).toJS());

// Minutes between runs for the cron forms this repo uses: "M * * * *",
// "*/N * * * *", "M */N * * *", "M H * * *". Anything else is rejected.
function cronEveryMinutes(expr) {
  const [min, hour, dom, mon, dow] = String(expr).trim().split(/\s+/);
  if ([dom, mon, dow].some((f) => f !== "*")) return null;
  const step = (f) => f.match(/^\*\/(\d+)$/)?.[1];
  if (step(min) && hour === "*") return Number(step(min));
  if (!/^\d+$/.test(min)) return null;
  if (hour === "*") return 60;
  if (step(hour)) return Number(step(hour)) * 60;
  if (/^\d+$/.test(hour)) return 24 * 60;
  return null;
}

// ISO 8601 durations of the form PnD, PTnH, PTnM, PnDTnH...
function isoMinutes(d) {
  const m = String(d ?? "").match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/);
  if (!m || !m[0] || m[0] === "P") return null;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

const findings = [];
const file = path.relative(ROOT, jobsFile);
const push = (node, message) => findings.push({ file, line: line(node), native: "jobs:BE-015", message: `BE-015: ${message}` });

const jobsNode = doc.get("jobs");
const jobs = jobsNode?.items ?? [];
const ttls = [];
for (const spec of specs)
  for (const [p, item] of Object.entries(spec.paths ?? {}))
    for (const [method, op] of Object.entries(item))
      if (op?.["x-idempotency-ttl"]) ttls.push({ op: op.operationId, ttl: op["x-idempotency-ttl"], where: `${method.toUpperCase()} ${p}` });

for (const t of ttls) {
  if (!jobs.some((j) => j.get("enforces") === t.op))
    push(jobsNode, `${t.op} declares x-idempotency-ttl ${t.ttl} but no job enforces it: add a cleanup job with "enforces: ${t.op}".`);
}

for (const j of jobs) {
  const name = j.get("name");
  const ttl = ttls.find((t) => t.op === j.get("enforces"));
  const scheduleNode = j.get("schedule", true);
  const every = cronEveryMinutes(j.get("schedule"));
  if (every === null) push(scheduleNode ?? j, `${name}: schedule "${String(j.get("schedule"))}" is not a cron form this check understands.`);
  else if (ttl && every > isoMinutes(ttl.ttl) / 2)
    push(scheduleNode, `${name} runs every ${String(every)} minutes, more than half of ${ttl.op}'s TTL ${ttl.ttl}: keys would outlive their TTL by too much. Run it at least every ${String(isoMinutes(ttl.ttl) / 2)} minutes.`);
  const lockId = j.get("lockId");
  if (lockId === undefined) push(j, `${name} has no lockId: without an advisory lock, every instance runs it at once.`);
  const entries = j.get("entrypoints");
  for (const stack of STACKS) {
    const e = entries?.get(stack);
    if (!e) {
      push(j, `${name} has no ${stack} entrypoint.`);
      continue;
    }
    const f = path.join(ROOT, e.get("file"));
    if (!existsSync(f)) push(e, `${name}'s ${stack} entrypoint ${e.get("file")} does not exist.`);
    else if (lockId !== undefined && !walkSources(path.dirname(f)).some((src) => src.includes(String(lockId))))
      push(e, `${name}'s ${stack} job never mentions lock id ${String(lockId)}: it must take that advisory lock.`);
  }
}

// The entrypoint's own file plus the job module it calls (one level of imports
// is enough for this repo's layout: entrypoint → jobs package).
function walkSources(dir) {
  const candidates = [dir, ...project.jobsCode.map((d) => path.join(ROOT, d))];
  const out = [];
  for (const d of candidates) {
    if (!existsSync(d)) continue;
    for (const n of readdirSyncSafe(d)) if (/\.(go|py|ts|java)$/.test(n)) out.push(readFileSync(path.join(d, n), "utf8"));
  }
  return out;
}
function readdirSyncSafe(d) {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
}

// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json });
