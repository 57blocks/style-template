// Tests for tooling/scripts/gate.mjs: run it against stand-in commands in a temp dir.
// node --test tooling/scripts/gate.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, "gate.mjs");

function sandbox() {
  const root = mkdtempSync(path.join(tmpdir(), "gate-"));
  mkdirSync(path.join(root, "rules"));
  copyFileSync(path.join(HERE, "../../rules/gate-policy.json"), path.join(root, "rules/gate-policy.json"));
  return root;
}

// Runs the gate with `command` standing in for the real one.
function gate(root, command, ...extra) {
  const r = spawnSync("node", [GATE, "check", "--json", ...extra], {
    env: { ...process.env, GATE_ROOT: root, GATE_COMMAND: command },
    encoding: "utf8",
  });
  let out = null;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    // --reset prints a plain line
  }
  return { code: r.status, out };
}

const failWith = (msg) => `echo '${msg}'; exit 1`;

test("a pass resets the failure count", () => {
  const root = sandbox();
  assert.equal(gate(root, failWith("a.go:1: BE-002 x")).code, 1);
  assert.equal(gate(root, "true").code, 0);
  assert.equal(gate(root, failWith("a.go:2: BE-002 y")).out.attempt, 1);
});

test("the same findings twice in a row stop the gate early", () => {
  const root = sandbox();
  assert.equal(gate(root, failWith("svc/a.go:10:2: BE-002: SQL built from strings")).code, 1);
  const second = gate(root, failWith("svc/a.go:10:2: BE-002: SQL built from strings"));
  assert.equal(second.code, 4);
  assert.equal(second.out.status, "stop");
  assert.match(readFileSync(path.join(root, ".gates/escalation.md"), "utf8"), /same findings came back 2 times/);
});

test("volatile numbers don't make the same failure look new", () => {
  const root = sandbox();
  gate(root, failWith("BE-008: listOrders sent 11 statements in 12ms"));
  assert.equal(gate(root, failWith("BE-008: listOrders sent 13 statements in 40ms")).code, 4);
});

test("changing findings run until the budget is spent", () => {
  const root = sandbox();
  const budget = JSON.parse(readFileSync(path.join(root, "rules/gate-policy.json"), "utf8")).maxAttempts;
  for (let i = 1; i < budget; i++) assert.equal(gate(root, failWith(`a.go:${String(i)}: STY-008 x`)).code, 1);
  const last = gate(root, failWith(`a.go:${String(budget)}: STY-008 x`));
  assert.equal(last.code, 4);
  assert.match(last.out.reason, new RegExp(`${String(budget)} consecutive failures`));
});

test("a stopped gate stays stopped, even if the command would pass, until reset", () => {
  const root = sandbox();
  gate(root, failWith("a.go:1: BE-001 x"));
  gate(root, failWith("a.go:1: BE-001 x"));
  assert.equal(gate(root, "true").code, 4);
  assert.equal(gate(root, "true", "--reset").code, 0);
  assert.equal(gate(root, "true").code, 0);
});

test("environment failures are infra, not code attempts, and stop after their own limit", () => {
  const root = sandbox();
  const infra = failWith("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
  const first = gate(root, infra);
  assert.equal(first.code, 3);
  assert.equal(first.out.attempt, 0, "infra must not spend the code budget");
  gate(root, infra);
  assert.equal(gate(root, infra).code, 4);
  assert.ok(existsSync(path.join(root, ".gates/escalation.md")));
});

test("every run is logged", () => {
  const root = sandbox();
  gate(root, "true");
  gate(root, failWith("a.go:1: BE-002 x"));
  const lines = readFileSync(path.join(root, ".gates/log.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((l) => JSON.parse(l).status), ["pass", "fail"]);
});


test("a wrong tool version is infra, so the agent doesn't downgrade the project to match", () => {
  const root = sandbox();
  const r = gate(root, failWith("Error: can't load config: the Go language version (go1.23) used to build golangci-lint is lower than the targeted Go version (1.25.0)"));
  assert.equal(r.code, 3);
  assert.equal(r.out.status, "infra");
});

test("missing Node type definitions are infra, not thousands of code findings", () => {
  const root = sandbox();
  const r = gate(root, failWith("src/s3.ts(62,9): error TS2591: Cannot find name 'Buffer'. Do you need to install type definitions for node? Try `npm i --save-dev @types/node` and then add 'node' to the types field in your tsconfig."));
  assert.equal(r.code, 3);
  assert.equal(r.out.status, "infra");
});

// A sandbox that is a git repository with one commit, so the gate can tell
// whether anything was edited between two runs.
function repo() {
  const root = sandbox();
  writeFileSync(path.join(root, ".gitignore"), ".gates/\n");
  writeFileSync(path.join(root, "a.go"), "package a\n");
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return root;
}

test("the same findings with nothing edited in between are not a new attempt", () => {
  const root = repo();
  const same = failWith("a.go:1:1: BE-002: SQL built from strings");
  assert.equal(gate(root, same).out.attempt, 1);
  // Run again to read the output: still a failure, not counted, not a stop.
  for (let i = 0; i < 3; i++) {
    const again = gate(root, same);
    assert.equal(again.code, 1);
    assert.equal(again.out.attempt, 1);
    assert.match(again.out.reason, /nothing was edited since the last run/);
  }
});

test("the same findings after an edit stop the gate: the edit changed nothing", () => {
  const root = repo();
  const same = failWith("a.go:1:1: BE-002: SQL built from strings");
  gate(root, same);
  writeFileSync(path.join(root, "a.go"), "package a // edited\n");
  const second = gate(root, same);
  assert.equal(second.code, 4);
  assert.match(readFileSync(path.join(root, ".gates/escalation.md"), "utf8"), /same findings came back 2 times/);
});

test("a new untracked file counts as an edit, and other findings from an unchanged tree count", () => {
  const root = repo();
  const same = failWith("a.go:1:1: BE-002: SQL built from strings");
  gate(root, same);
  writeFileSync(path.join(root, "b.go"), "package a\n");
  assert.equal(gate(root, same).code, 4);
  const other = repo();
  gate(other, same);
  assert.equal(gate(other, failWith("a.go:2:1: BE-003: no timeout")).out.attempt, 2);
});
