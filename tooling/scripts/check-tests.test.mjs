// Tests for tooling/scripts/check-tests.mjs (BE-026) and lib/test-reports.mjs.
// node --test tooling/scripts/check-tests.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { goJsonOutput, goJsonSummary, goJsonTests, junitTests, readReports } from "./lib/test-reports.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(HERE, "check-tests.mjs");
const GATE = path.join(HERE, "gate.mjs");

const goEvent = (Action, Test, extra = {}) => JSON.stringify({ Action, Package: "example.com/p", ...(Test ? { Test } : {}), ...extra });
const goReport = (...events) => `${events.join("\n")}\n`;

function sandbox() {
  return mkdtempSync(path.join(tmpdir(), "check-tests-"));
}

// Runs the check on one Go report against a lock in dir.
function check(dir, report, ...extra) {
  const file = path.join(dir, "go.jsonl");
  writeFileSync(file, report);
  const r = spawnSync("node", [CHECK, `--lock=${path.join(dir, "tests.lock")}`, `--report=go=${file}`, "--json", "--all-rules", ...extra], { encoding: "utf8" });
  return { code: r.status, findings: r.stdout ? JSON.parse(r.stdout) : [], stderr: r.stderr };
}

const lock = (dir) => JSON.parse(readFileSync(path.join(dir, "tests.lock"), "utf8"));

test("go -json: the last event of a test settles it; package events are not tests", () => {
  const tests = goJsonTests(goReport(goEvent("skip"), goEvent("run", "TestA"), goEvent("pass", "TestA"), goEvent("run", "TestB"), goEvent("skip", "TestB"), goEvent("fail", "TestC"), "not json"));
  assert.deepEqual(tests, [
    { id: "example.com/p::TestA", status: "run" },
    { id: "example.com/p::TestB", status: "skipped" },
    { id: "example.com/p::TestC", status: "run" },
  ]);
});

test("go -json: the text output is what go test -v printed", () => {
  const text = goJsonOutput(goReport(goEvent("output", "TestA", { Output: "=== RUN   TestA\n" }), goEvent("build-output", null, { Output: "x.go:1: undefined: y\n" })));
  assert.equal(text, "=== RUN   TestA\nx.go:1: undefined: y\n");
});

test("go -json summary: a failing test's own output and one line per package, as plain go test", () => {
  const text = goJsonSummary(
    goReport(
      goEvent("output", "TestA", { Output: "=== RUN   TestA\n" }),
      goEvent("output", "TestA", { Output: "    a_test.go:9: want 2, got 3\n" }),
      goEvent("output", "TestA", { Output: "--- FAIL: TestA (0.00s)\n" }),
      goEvent("fail", "TestA"),
      goEvent("output", "TestB", { Output: "=== RUN   TestB\n" }),
      goEvent("pass", "TestB"),
      goEvent("output", null, { Output: "FAIL\n" }),
      goEvent("output", null, { Output: "FAIL\texample.com/p\t0.01s\n" }),
      JSON.stringify({ Action: "output", Package: "example.com/q", Output: "PASS\n" }),
      JSON.stringify({ Action: "output", Package: "example.com/q", Output: "ok  \texample.com/q\t0.10s\n" }),
    ),
  );
  assert.equal(text, "    a_test.go:9: want 2, got 3\n--- FAIL: TestA (0.00s)\nFAIL\nFAIL\texample.com/p\t0.01s\nok  \texample.com/q\t0.10s\n");
});

test("JUnit: nested suites, skipped and todo, entities, a failed test counts as run", () => {
  const xml = `<testsuites>
    <testcase name="top" classname="test" file="/repo/stacks/ts/dist-test/test/a.test.js"><skipped type="todo"/></testcase>
    <testsuite name="outer"><testsuite name="inner">
      <testcase name="says &quot;hi&quot;" classname="inner" file="/repo/stacks/ts/dist-test/test/a.test.js"/>
    </testsuite></testsuite>
    <testsuite name="com.example.T"><testcase name="fails()" classname="com.example.T"><failure message="x"/></testcase></testsuite>
  </testsuites>`;
  assert.deepEqual(junitTests(xml, "/repo"), [
    { id: "stacks/ts/test/a.test.ts::top", status: "skipped" },
    { id: 'stacks/ts/test/a.test.ts::outer::inner::says "hi"', status: "run" },
    { id: "com.example.T::fails()", status: "run" },
  ]);
});

test("no lock yet: nothing to check, exit 0", () => {
  const dir = sandbox();
  const r = check(dir, goReport(goEvent("pass", "TestA")));
  assert.equal(r.code, 0);
  assert.match(r.stderr, /no tests lock yet/);
});

test("--update records the tests that ran, not the skipped ones", () => {
  const dir = sandbox();
  assert.equal(check(dir, goReport(goEvent("pass", "TestA"), goEvent("skip", "TestB")), "--update").code, 0);
  assert.deepEqual(lock(dir).go, ["example.com/p::TestA"]);
});

test("a removed and a skipped locked test are findings; a new test is not", () => {
  const dir = sandbox();
  check(dir, goReport(goEvent("pass", "TestA"), goEvent("pass", "TestB")), "--update");
  const r = check(dir, goReport(goEvent("skip", "TestB"), goEvent("pass", "TestNew")));
  assert.equal(r.code, 1);
  assert.equal(r.findings.length, 2);
  assert.match(r.findings[0].message, /^BE-026: go test example\.com\/p::TestA .*no longer runs/);
  assert.match(r.findings[1].message, /^BE-026: go test example\.com\/p::TestB .*is now skipped/);
  assert.equal(r.findings[0].line, 4);
});

test("--update with findings leaves the lock alone", () => {
  const dir = sandbox();
  check(dir, goReport(goEvent("pass", "TestA")), "--update");
  const before = readFileSync(path.join(dir, "tests.lock"), "utf8");
  assert.equal(check(dir, goReport(goEvent("pass", "TestOther")), "--update").code, 1);
  assert.equal(readFileSync(path.join(dir, "tests.lock"), "utf8"), before);
});

test("a missing report is not a finding: exit 2, and the gate calls it infra", () => {
  const dir = sandbox();
  check(dir, goReport(goEvent("pass", "TestA")), "--update");
  const r = spawnSync("node", [CHECK, `--lock=${path.join(dir, "tests.lock")}`, `--report=go=${path.join(dir, "missing.jsonl")}`], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /check-tests: no test report for go/);

  const root = sandbox();
  mkdirSync(path.join(root, "rules"));
  writeFileSync(path.join(root, "rules/gate-policy.json"), readFileSync(path.join(HERE, "../../rules/gate-policy.json")));
  const g = spawnSync("node", [GATE, "test-db", "--json"], {
    encoding: "utf8",
    env: { ...process.env, GATE_ROOT: root, GATE_COMMAND: `node ${CHECK} --lock=${path.join(dir, "tests.lock")} --report=go=${path.join(dir, "missing.jsonl")}` },
  });
  assert.equal(g.status, 3);
  assert.equal(JSON.parse(g.stdout).status, "infra");
});

test("a list of report paths (one per module) reads the ones there are", () => {
  const dir = sandbox();
  mkdirSync(path.join(dir, "orders"));
  writeFileSync(path.join(dir, "orders/TEST-A.xml"), '<testsuite name="A"><testcase classname="A" name="a()"/></testsuite>');
  const tests = readReports([path.join(dir, "orders"), path.join(dir, "billing-not-built")], dir);
  assert.deepEqual(tests, [{ id: "A::a()", status: "run" }]);
  assert.equal(readReports([path.join(dir, "none-1"), path.join(dir, "none-2")], dir), null);
});

test("the Jest reporter's report names each test by its file in the project", async () => {
  const { createRequire } = await import("node:module");
  const Reporter = createRequire(import.meta.url)("../reporters/jest-junit.cjs");
  const root = sandbox();
  const pkg = path.join(root, "services/api");
  const file = path.join(pkg, "test/orders.spec.ts");
  new Reporter({ rootDir: pkg }, { outputFile: "../../.style/.gates/reports/ts/services-api.xml" }).onRunComplete(new Set(), {
    testResults: [
      {
        testFilePath: file,
        testResults: [
          { ancestorTitles: ["orders", "list"], title: "pages by <id> & date", status: "passed" },
          { ancestorTitles: [], title: "later", status: "todo" },
          { ancestorTitles: [], title: "broken", status: "failed" },
        ],
      },
    ],
  });
  assert.deepEqual(readReports(path.join(root, ".style/.gates/reports/ts"), root), [
    { id: "services/api/test/orders.spec.ts::orders › list › pages by <id> & date", status: "run" },
    { id: "services/api/test/orders.spec.ts::later", status: "skipped" },
    { id: "services/api/test/orders.spec.ts::broken", status: "run" },
  ]);
  assert.throws(() => new Reporter({ rootDir: pkg }, {}), /outputFile/);
});

test("junit: an absolute classname (Vitest's {filepath}) is cut back to the project", () => {
  const xml = '<testsuites><testsuite name="x"><testcase classname="/repo/clients/web/test/a.spec.tsx" name="a &gt; b"/></testsuite></testsuites>';
  assert.deepEqual(junitTests(xml, "/repo"), [{ id: "clients/web/test/a.spec.tsx::a > b", status: "run" }]);
});

test("the Vitest reporter names tests like Vitest's own, by their file in the project (Vitest 3+ and 1-2)", async () => {
  const { default: Reporter } = await import("../reporters/vitest-junit.mjs");
  const root = sandbox();
  const file = path.join(root, "packages/a/test/x.test.ts");
  const out = path.join(root, ".style/.gates/reports/ts/packages-a.xml");
  const want = [
    { id: "packages/a/test/x.test.ts::outer > adds", status: "run" },
    { id: "packages/a/test/x.test.ts::outer > later", status: "skipped" },
  ];
  process.env.STYLE_JUNIT_FILE = out;
  try {
    const test = (fullName, state, mode = "run") => ({ fullName, options: { mode }, result: () => ({ state }) });
    new Reporter().onTestRunEnd([{ moduleId: file, children: { allTests: () => [test("outer > adds", "passed"), test("outer > later", "skipped", "todo")] } }]);
    assert.deepEqual(readReports(out, root), want);
    new Reporter().onFinished([
      { filepath: file, tasks: [{ type: "suite", name: "outer", tasks: [{ type: "test", name: "adds", mode: "run", result: { state: "pass" } }, { type: "test", name: "later", mode: "todo" }] }] },
    ]);
    assert.deepEqual(readReports(out, root), want);
  } finally {
    delete process.env.STYLE_JUNIT_FILE;
  }
  assert.throws(() => new Reporter(), /STYLE_JUNIT_FILE/);
});

test("junit: bun's file-level suite isn't repeated, and a test written in JS keeps its .js name", () => {
  const root = sandbox();
  mkdirSync(path.join(root, "test"));
  writeFileSync(path.join(root, "test/plain.test.js"), "");
  const xml = `<testsuites><testsuite name="test/a.test.ts" file="test/a.test.ts"><testsuite name="outer" file="test/a.test.ts">
    <testcase name="adds" classname="outer" file="test/a.test.ts"/></testsuite></testsuite>
    <testsuite name="x"><testcase classname="${path.join(root, "test/plain.test.js")}" name="works"/></testsuite></testsuites>`;
  assert.deepEqual(junitTests(xml, root), [
    { id: "test/a.test.ts::outer::adds", status: "run" },
    { id: "test/plain.test.js::works", status: "run" },
  ]);
});

// Two Go packages: a local run may cover only one of them.
const inPkg = (pkg, Action, Test) => JSON.stringify({ Action, Package: `example.com/${pkg}`, Test });

test("locally, a locked test whose suite didn't run is left alone; --ci reports it", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("q", "pass", "TestB")), "--update");
  const local = check(dir, goReport(inPkg("p", "pass", "TestA")));
  assert.equal(local.code, 0);
  assert.match(local.stderr, /1 locked test\(s\) in suites that didn't run here/);
  const full = check(dir, goReport(inPkg("p", "pass", "TestA")), "--ci");
  assert.equal(full.code, 1);
  assert.match(full.findings[0].message, /example\.com\/q::TestB .*no longer runs/);
});

test("--update only adds: a test of a suite that didn't run stays in the lock", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("q", "pass", "TestB")), "--update");
  assert.equal(check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("p", "pass", "TestNew")), "--update").code, 0);
  assert.deepEqual(lock(dir).go, ["example.com/p::TestA", "example.com/p::TestNew", "example.com/q::TestB"]);
});

test("--ci: a test that runs but isn't locked is a finding", () => {
  const dir = sandbox();
  check(dir, goReport(goEvent("pass", "TestA")), "--update");
  const r = check(dir, goReport(goEvent("pass", "TestA"), goEvent("pass", "TestNew")), "--ci");
  assert.equal(r.code, 1);
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].message, /example\.com\/p::TestNew runs but isn't in the tests lock/);
  assert.equal(check(dir, goReport(goEvent("pass", "TestA"), goEvent("pass", "TestNew"))).code, 0);
});

test("--ci with no lock fails once a test runs: the lock is part of the change", () => {
  const r = check(sandbox(), goReport(goEvent("pass", "TestA")), "--ci");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /tests ran but there is no tests lock/);
});

test("--ci with no lock and no tests yet passes: a new project has nothing to lock", () => {
  const dir = sandbox();
  assert.equal(check(dir, "", "--ci").code, 0);
  const none = spawnSync("node", [CHECK, `--lock=${path.join(dir, "tests.lock")}`, `--report=go=${path.join(dir, "missing.jsonl")}`, "--ci"], { encoding: "utf8" });
  assert.equal(none.status, 0);
  assert.match(none.stderr, /no tests lock yet/);
});

test("--update refuses a removed test; --accept-removals takes it out and adds the new ones", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("p", "pass", "TestB"), inPkg("q", "pass", "TestC")), "--update");
  const before = readFileSync(path.join(dir, "tests.lock"), "utf8");
  const now = goReport(inPkg("p", "pass", "TestB"), inPkg("p", "pass", "TestNew"));
  const refused = check(dir, now, "--update");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /1 locked test\(s\) no longer run:\n {2}example\.com\/p: TestA\n.*style lock --accept-removals/s);
  assert.equal(readFileSync(path.join(dir, "tests.lock"), "utf8"), before);
  // q didn't run: its test stays; p's TestA goes, TestNew joins.
  const accepted = check(dir, now, "--update", "--accept-removals");
  assert.equal(accepted.code, 0);
  assert.match(accepted.stderr, /1 test\(s\) added, 1 removed:\n {2}- example\.com\/p::TestA/);
  assert.deepEqual(lock(dir).go, ["example.com/p::TestB", "example.com/p::TestNew", "example.com/q::TestC"]);
});

test("--accept-removals never takes out a skipped test", () => {
  const dir = sandbox();
  check(dir, goReport(goEvent("pass", "TestA")), "--update");
  const before = readFileSync(path.join(dir, "tests.lock"), "utf8");
  assert.equal(check(dir, goReport(goEvent("skip", "TestA")), "--update", "--accept-removals").code, 1);
  assert.equal(readFileSync(path.join(dir, "tests.lock"), "utf8"), before);
});

test("a test whose file is deleted counts as removed even though its suite didn't run", () => {
  const dir = sandbox();
  const lockFile = path.join(dir, "tests.lock");
  writeFileSync(lockFile, JSON.stringify({ ts: ["test/gone.test.ts::a", "test/kept.test.ts::b"] }));
  mkdirSync(path.join(dir, "test"));
  writeFileSync(path.join(dir, "test/kept.test.ts"), "");
  const xml = path.join(dir, "ts.xml");
  writeFileSync(xml, '<testsuites><testsuite name="x"><testcase classname="test/other.test.ts" name="c"/></testsuite></testsuites>');
  const run = (...extra) => spawnSync("node", [CHECK, `--lock=${lockFile}`, `--report=ts=${xml}`, "--all-rules", ...extra], { encoding: "utf8", cwd: dir, env: { ...process.env, STYLE_PROJECT: dir } });
  const r = run("--update");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /test\/gone\.test\.ts \(file deleted\): a/);
  assert.equal(run("--update", "--accept-removals").status, 0);
  assert.deepEqual(JSON.parse(readFileSync(lockFile, "utf8")).ts, ["test/kept.test.ts::b", "test/other.test.ts::c"]);
});

test("--update with no report says to make the tests write one, and writes nothing", () => {
  const dir = sandbox();
  const r = spawnSync("node", [CHECK, `--lock=${path.join(dir, "tests.lock")}`, `--report=go=${path.join(dir, "missing.jsonl")}`, "--update"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /no test report yet \(.*missing\.jsonl\), so no tests to record\. Make the tests write their reports .*, run the tests, then `style lock` again/);
  assert.throws(() => readFileSync(path.join(dir, "tests.lock")));
});

test("--update with no lock and no test run writes nothing", () => {
  const dir = sandbox();
  assert.equal(check(dir, "", "--update").code, 0);
  assert.throws(() => readFileSync(path.join(dir, "tests.lock")));
});

const id = (pkg, name) => `example.com/${pkg}::${name}`;
const replaceArgs = (...pairs) => pairs.flatMap(([old, by]) => [`--replace=${old}`, `--by=${by}`]);

test("--replace: a renamed test leaves the lock and the new one joins it", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("p", "pass", "TestB")), "--update");
  const renamed = check(dir, goReport(inPkg("p", "pass", "TestB"), inPkg("p", "pass", "TestListPages")), "--update", ...replaceArgs([id("p", "TestA"), id("p", "TestListPages")]));
  assert.equal(renamed.code, 0);
  assert.match(renamed.stderr, /1 test\(s\) added, 1 replaced:\n {2}- example\.com\/p::TestA\n {4}→ example\.com\/p::TestListPages/);
  assert.deepEqual(lock(dir).go, [id("p", "TestB"), id("p", "TestListPages")]);
});

test("--replace: several tests merged into one, and a move to another package", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("p", "pass", "TestB"), inPkg("p", "pass", "TestKeep")), "--update");
  const now = goReport(inPkg("p", "pass", "TestKeep"), inPkg("q", "pass", "TestBoth"));
  const merged = check(dir, now, "--update", ...replaceArgs([id("p", "TestA"), id("q", "TestBoth")], [id("p", "TestB"), id("q", "TestBoth")]));
  assert.equal(merged.code, 0);
  assert.deepEqual(lock(dir).go, [id("p", "TestKeep"), id("q", "TestBoth")]);
});

test("--replace is refused, and the lock unchanged, when the stand-in isn't a new test that ran", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA"), inPkg("p", "pass", "TestB"), inPkg("p", "pass", "TestC")), "--update");
  const before = readFileSync(path.join(dir, "tests.lock"), "utf8");
  const refused = (report, pairs, why) => {
    const r = check(dir, report, "--update", ...replaceArgs(...pairs));
    assert.equal(r.code, 1, why.source);
    assert.match(r.stderr, why);
    assert.equal(readFileSync(path.join(dir, "tests.lock"), "utf8"), before);
  };
  const gone = goReport(inPkg("p", "pass", "TestB"), inPkg("p", "pass", "TestC"), inPkg("p", "skip", "TestLater"));
  // An existing test can't stand in for a deleted one.
  refused(gone, [[id("p", "TestA"), id("p", "TestB")]], /TestB is recorded already.*can't stand in/s);
  refused(gone, [[id("p", "TestA"), id("p", "TestNowhere")]], /TestNowhere isn't in the go test report/);
  refused(gone, [[id("p", "TestA"), id("p", "TestLater")]], /TestLater is skipped/);
  refused(gone, [[id("p", "TestC"), id("p", "TestLater")]], /TestC still runs/);
  refused(gone, [[id("p", "TestUnknown"), id("p", "TestB")]], /TestUnknown isn't in the tests lock/);
  // One removed test has a stand-in, another has none: still a removal.
  const two = goReport(inPkg("p", "pass", "TestC"), inPkg("p", "pass", "TestNew"));
  refused(two, [[id("p", "TestA"), id("p", "TestNew")]], /1 locked test\(s\) no longer run:\n {2}example\.com\/p: TestB/);
});

test("--replace needs its --by, and --update", () => {
  const dir = sandbox();
  check(dir, goReport(inPkg("p", "pass", "TestA")), "--update");
  assert.equal(check(dir, goReport(inPkg("p", "pass", "TestB")), "--update", `--replace=${id("p", "TestA")}`).code, 2);
  assert.equal(check(dir, goReport(inPkg("p", "pass", "TestB")), ...replaceArgs([id("p", "TestA"), id("p", "TestB")])).code, 2);
});
