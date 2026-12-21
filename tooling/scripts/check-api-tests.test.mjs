// Tests for how tooling/scripts/check-api-tests.mjs reads `apis` in project.json:
// every API's spec is checked against its own contract tests.
// node --test tooling/scripts/check-api-tests.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-api-tests.mjs");

// A spec with one list operation, which needs a query-budget test (BE-008) and
// a paging test (BE-016).
const spec = (op) => `openapi: 3.1.0
security: [{ bearer: [] }]
paths:
  /${op}:
    get:
      operationId: ${op}
      x-roles: []
      x-list: true
      parameters:
        - { name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100, default: 20 } }
        - { name: after, in: query, schema: { type: string } }
`;

// Contract tests that cover the service's routes and roles, plus `body`.
const tests = (body) => `assertRouteCoverage(app, spec);\nassertRoleCoverage(app, spec);\n${body}\n`;

function write(root, rel, content) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

// A project of two services: a has the tests its list needs, b has none.
function project(fields) {
  const root = mkdtempSync(path.join(tmpdir(), "check-api-"));
  write(root, "services/a/openapi.yaml", spec("listA"));
  write(root, "services/a/test/a.test.ts", tests(`assertQueryBudget(db, "listA", () => list());\nassertPageBounds(app, "listA", "/listA");`));
  write(root, "services/b/openapi.yaml", spec("listB"));
  write(root, "services/b/test/b.test.ts", tests(""));
  write(root, ".style/project.json", JSON.stringify({ stacks: ["ts"], sources: { ts: "services" }, ...fields }));
  return root;
}

const A = { spec: "services/a/openapi.yaml", tests: { ts: "services/a/test" } };
const B = { spec: "services/b/openapi.yaml", tests: { ts: "services/b/test" } };

function check(root, ...args) {
  const r = spawnSync("node", [CHECK, "--json", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, STYLE_PROJECT: root } });
  return { code: r.status, findings: r.stdout ? JSON.parse(r.stdout) : [], stderr: r.stderr };
}

const B_MISSING = ["services/b/openapi.yaml BE-008: listB", "services/b/openapi.yaml BE-016: listB"];
const summary = (findings) => findings.map((f) => `${f.file} ${f.message.split(" ").slice(0, 2).join(" ")}`).sort();

test("every API is checked against its own tests", () => {
  const r = check(project({ apis: [A, B] }));
  assert.deepEqual(summary(r.findings), B_MISSING, r.stderr);
  assert.equal(r.code, 1);
});

test("another API's tests don't count", () => {
  const r = check(project({ apis: [{ spec: B.spec, tests: A.tests }] }));
  assert.deepEqual(summary(r.findings), B_MISSING, r.stderr);
});

test("an API with no tests yet: the spec alone is checked", () => {
  const r = check(project({ apis: [{ spec: B.spec, tests: {} }] }));
  assert.deepEqual(r.findings, [], r.stderr);
});

test("a spec on the command line is checked alone, with the tests of its API", () => {
  const root = project({ apis: [A, B] });
  const r = check(root, path.join(root, A.spec));
  assert.deepEqual(r.findings, [], r.stderr);
  assert.equal(r.code, 0);
});

test("a spec on the command line that no API lists needs its tests named", () => {
  const root = project({ apis: [A] });
  assert.equal(check(root, path.join(root, B.spec)).code, 2);
  assert.deepEqual(summary(check(root, path.join(root, B.spec), "--tests=ts=" + path.join(root, "services/b/test")).findings), B_MISSING);
});

test("the older spec and tests are refused, not ignored", () => {
  const r = check(project({ spec: A.spec, tests: A.tests }));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /style upgrade/);
});
