// Tests for how tooling/scripts/check-jobs.mjs reads `jobs` in project.json:
// a single file or a list, one per service, all checked together.
// node --test tooling/scripts/check-jobs.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-jobs.mjs");

function write(root, rel, content) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

// A jobs file with one job whose ts entrypoint exists.
const jobsFile = (name, lockId) => `jobs:
  - name: ${name}
    schedule: "17 * * * *"
    lockId: ${String(lockId)}
    entrypoints:
      ts: { file: src/${name}.ts, run: "node dist/${name}.js", dir: . }
`;

// A ts project of two services, a and b, each with its own jobs file.
function project(jobs, lockA, lockB) {
  const root = mkdtempSync(path.join(tmpdir(), "check-jobs-"));
  write(root, "src/send-reminders.ts", "export {};\n");
  write(root, "src/close-carts.ts", "export {};\n");
  write(root, "services/a/jobs.yaml", jobsFile("send-reminders", lockA));
  write(root, "services/b/jobs.yaml", jobsFile("close-carts", lockB));
  write(root, ".style/project.json", JSON.stringify({ stacks: ["ts"], sources: { ts: "src" }, apis: [], jobs }));
  return root;
}

function check(root) {
  const r = spawnSync("node", [CHECK, "--json"], { cwd: root, encoding: "utf8", env: { ...process.env, STYLE_PROJECT: root } });
  return { code: r.status, findings: r.stdout ? JSON.parse(r.stdout) : [], stderr: r.stderr };
}

test("a list of jobs files: every file is checked", () => {
  const r = check(project(["services/a/jobs.yaml", "services/b/jobs.yaml"], 1001, 1002));
  assert.deepEqual(r.findings, [], r.stderr);
  assert.equal(r.code, 0);
});

test("a lock id shared by jobs in two files is caught", () => {
  const r = check(project(["services/a/jobs.yaml", "services/b/jobs.yaml"], 1001, 1001));
  assert.deepEqual(
    r.findings.map((f) => `${f.file}:${String(f.line)} ${f.message.split(":")[0]}`),
    ["services/b/jobs.yaml:4 BE-015"],
  );
  assert.match(r.findings[0].message, /close-carts shares lockId 1001 with send-reminders/);
  assert.equal(r.code, 1);
});

test("a single file, as before", () => {
  const r = check(project("services/a/jobs.yaml", 1001, 1001));
  assert.deepEqual(r.findings, [], r.stderr);
});
