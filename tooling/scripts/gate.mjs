#!/usr/bin/env node
// Runs a quality gate for an agent and decides what happens after a failure.
//
// An agent left alone with a failing gate either keeps editing (each attempt
// larger than the last) or lowers the bar until the gate passes. This wrapper
// bounds the first; rules/protected.json and the hook bound the second.
//
//   pass   → the gate's failure count resets.                         exit 0
//   fail   → a code failure: fix what the findings name, run again.  exit 1
//   infra  → the environment failed (Docker, database, network). Fix
//            the environment; do not edit code for it.                exit 3
//   stop   → the budget is spent, or the same findings came back
//            unchanged, or infra kept failing. Stop working on this
//            gate and hand .gates/escalation.md to a person.          exit 4
//
// A failing run is an attempt only when something was edited since the last
// one: the same findings from an unchanged working tree (the gate run again to
// read its output, say) are reported as a failure and not counted. Without git
// there is no way to tell, and every failing run counts.
//
// Limits are in rules/gate-policy.json. State is kept in .gates/ (gitignored),
// one entry per run in .gates/log.jsonl.
//
// Usage: node tooling/scripts/gate.mjs <gate> [--json] [--reset]
//        GATE_COMMAND overrides the gate's command (used by the tests).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PROJECT } from "./lib/context.mjs";

// GATE_ROOT (the gate's own tests) is a directory with rules/gate-policy.json.
const ROOT = process.env.GATE_ROOT ?? PROJECT.root;
const CONFIG = process.env.GATE_ROOT ? path.join(ROOT, "rules") : PROJECT.config;
const POLICY = JSON.parse(readFileSync(path.join(CONFIG, "gate-policy.json"), "utf8"));
// State is kept with the config: .gates/ in the template, .style/.gates/ in a project.
const STATE_DIR = PROJECT.layout === "style" && !process.env.GATE_ROOT ? path.join(CONFIG, ".gates") : path.join(ROOT, ".gates");
const STATE_FILE = path.join(STATE_DIR, "state.json");

const args = process.argv.slice(2);
const gate = args.find((a) => !a.startsWith("--"));
const json = args.includes("--json");
const command = process.env.GATE_COMMAND ?? POLICY.gates[gate];
if (!gate || !command) {
  console.error(`usage: gate.mjs <${Object.keys(POLICY.gates).join("|")}> [--json] [--reset]`);
  process.exit(2);
}

mkdirSync(STATE_DIR, { recursive: true });
const allState = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
const state = allState[gate] ?? { failures: 0, sameCount: 0, infraFailures: 0, lastSignature: null, lastTree: null, history: [] };
const save = () => writeFileSync(STATE_FILE, `${JSON.stringify({ ...allState, [gate]: state }, null, 2)}\n`);

if (args.includes("--reset")) {
  // A person resets a stopped gate after looking at the escalation.
  delete allState[gate];
  writeFileSync(STATE_FILE, `${JSON.stringify(allState, null, 2)}\n`);
  console.log(`gate ${gate}: reset`);
  process.exit(0);
}

// A stopped gate stays stopped until a person resets it.
if (state.stopped) {
  report({ status: "stop", reason: `already stopped: ${state.stopped}`, findings: [] });
}

const started = Date.now();
// One line per finding: extractFindings pairs a rule id with its place on a line.
const r = spawnSync("bash", ["-c", command], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, STYLE_FORMAT: "lines" } });
const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
const findings = extractFindings(output);
const signature = findings.length ? findings.join("\n") : `exit ${String(r.status)}: ${lastLines(output, 3)}`;

if (r.status === 0) {
  log("pass");
  Object.assign(state, { failures: 0, sameCount: 0, infraFailures: 0, lastSignature: null, lastTree: null, history: [] });
  save();
  report({ status: "pass", findings: [] });
}

if (isInfra(output)) {
  state.infraFailures += 1;
  log("infra");
  if (state.infraFailures > POLICY.maxInfraRetries) {
    stop(`the environment failed ${String(state.infraFailures)} times in a row`);
  }
  save();
  report({ status: "infra", findings, reason: "environment failure (Docker, database, network or a tool version): fix the environment, do not edit code for it" });
}

state.infraFailures = 0;
// The same findings and nothing edited since: the last run again, not a new attempt.
const tree = worktree();
if (tree && tree === state.lastTree && signature === state.lastSignature) {
  log("fail");
  save();
  report({ status: "fail", findings, reason: "nothing was edited since the last run, so this one isn't counted" });
}
state.lastTree = tree;
state.failures += 1;
state.sameCount = signature === state.lastSignature ? state.sameCount + 1 : 1;
state.lastSignature = signature;
state.history.push({ at: new Date().toISOString(), findings: findings.slice(0, 20) });
log("fail");

if (state.sameCount >= POLICY.sameErrorLimit) {
  stop(`the same findings came back ${String(state.sameCount)} times in a row: the last edits changed nothing`);
}
if (state.failures >= POLICY.maxAttempts) {
  stop(`${String(state.failures)} consecutive failures (budget ${String(POLICY.maxAttempts)})`);
}
save();
report({ status: "fail", findings });

// ---------- helpers ----------

// A finding is a rule id, or failing that a linter name, with the place it
// points at. Native linter messages (errcheck, Ruff codes) carry no STY/BE id;
// rules.json maps them, but here the place is enough to tell attempts apart.
// Volatile parts (timings, statement counts) are left out, so the same problem
// gives the same signature on every run.
function extractFindings(out) {
  const found = new Set();
  for (const line of out.split("\n")) {
    const id = line.match(/\b((?:STY|BE)-\d{3})\b/)?.[1];
    const place = line.match(/([\w./-]+\.(?:go|py|ts|java|kt|sql|ya?ml)):(\d+)/);
    if (id) found.add(place ? `${id} ${place[1]}:${place[2]}` : `${id} ${normalize(line)}`);
    else if (place) found.add(`${place[1]}:${place[2]} ${normalize(line.slice(line.indexOf(place[0]) + place[0].length))}`);
  }
  return [...found].sort();
}

function normalize(line) {
  return line
    .replace(/\d+(\.\d+)?\s*(ms|s)\b/g, "")
    .replace(/\b\d+\b/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

// What the working tree holds, as one hash: the commit, every change to a
// tracked file, and each untracked file's size and time. null when git can't
// say (no repository, no commit yet). The gate's own state is gitignored.
function worktree() {
  const git = (...a) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const head = git("rev-parse", "HEAD");
  const diff = git("diff", "HEAD", "--binary");
  const others = git("ls-files", "--others", "--exclude-standard", "-z");
  if (head.status !== 0 || diff.status !== 0 || others.status !== 0) return null;
  const untracked = others.stdout.split("\0").filter(Boolean).map((f) => {
    const st = statSync(path.resolve(ROOT, f), { throwIfNoEntry: false });
    return `${f} ${String(st?.size)} ${String(st?.mtimeMs)}`;
  });
  return createHash("sha256").update([head.stdout, diff.stdout, ...untracked].join("\n")).digest("hex");
}

function isInfra(out) {
  return POLICY.infraPatterns.some((p) => out.includes(p));
}

function lastLines(out, n) {
  return out.trim().split("\n").slice(-n).join(" | ").slice(0, 300);
}

function log(status) {
  appendFileSync(
    path.join(STATE_DIR, "log.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), gate, status, exit: r.status, ms: Date.now() - started, findings: findings.slice(0, 20) })}\n`,
  );
}

function stop(reason) {
  state.stopped = reason;
  save();
  const lines = [
    `# Gate \`${gate}\` stopped`,
    "",
    `**Why:** ${reason}.`,
    "",
    "The agent has stopped working on this gate. A person decides what happens next:",
    "fix it by hand, change the task, or, if a rule is wrong, change the rule in a reviewed",
    `change. Then run \`node tooling/scripts/gate.mjs ${gate} --reset\`.`,
    "",
    `**Command:** \`${command}\``,
    "",
    "## Findings, most recent attempt first",
    "",
    ...state.history
      .slice()
      .reverse()
      .flatMap((h, i) => [`### Attempt ${String(state.history.length - i)} (${h.at})`, "", ...(h.findings.length ? h.findings.map((f) => `- ${f}`) : ["- (no rule ids in the output)"]), ""]),
    "## Last output",
    "",
    "```",
    output.trim().split("\n").slice(-60).join("\n"),
    "```",
    "",
  ];
  writeFileSync(path.join(STATE_DIR, "escalation.md"), lines.join("\n"));
  report({ status: "stop", reason, findings, escalation: path.join(path.relative(ROOT, STATE_DIR), "escalation.md") });
}

function report(result) {
  const out = {
    gate,
    ...result,
    attempt: state.failures,
    budget: POLICY.maxAttempts,
    next: {
      pass: "done",
      fail: "fix what the findings name (`style rules <id>` prints a rule and why; `make rule ID=<id>` in the template), then run this gate again",
      infra: "fix the environment, then run this gate again; do not edit code for this failure",
      stop: `stop working on this gate and show ${path.join(path.relative(ROOT, STATE_DIR), "escalation.md")} to a person`,
    }[result.status],
  };
  if (json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`gate ${gate}: ${result.status.toUpperCase()}${result.reason ? ` (${result.reason})` : ""}`);
    if (result.status === "fail") console.log(`attempt ${String(state.failures)} of ${String(POLICY.maxAttempts)}`);
    for (const f of result.findings ?? []) console.log(`  ${f}`);
    console.log(`next: ${out.next}`);
    if (result.status !== "pass") console.log(`\n${output.trim().split("\n").slice(-40).join("\n")}`);
  }
  process.exit({ pass: 0, fail: 1, infra: 3, stop: 4 }[result.status]);
}
