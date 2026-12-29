#!/usr/bin/env node
// Self-test of the style rules: proves every rule in rules/rules.json actually fires.
//
// For each language it checks three things:
//   1. golden code (the reference examples agents copy) has zero findings;
//   2. every `expect: STY-xxx` marker in fixtures/violations gets a finding of
//      that rule on the next line, from a native rule mapped to it in rules.json,
//      and every `expect-clean: STY-xxx` marker gets none (a false positive
//      that was fixed and must stay fixed);
//   3. every rule mapped for a language has at least one marker in that
//      language (a mapped rule with no fixture is an unproven rule).
// STY-001 (formatting) is proven by the formatter rejecting fixtures/unformatted.
//
// BE-026 (the tests lock) is proven by its exact findings on
// contracts/tests/fixtures: one removed and one skipped test per stack's report.
//
// The runtime rules (RUNTIME_IDS) are proven per stack by running the
// contract tests twice against a real Postgres (tooling/scripts/db.sh): the golden
// repository must pass, and a deliberately broken one (fixtures/runtime) must
// fail with an assertion that names each rule. contracts/api/openapi.yaml must also have
// a test per list/write operation in every stack (tooling/scripts/check-api-tests.mjs).
//
// Usage: node tooling/scripts/verify.mjs [--skip-jvm] [--skip-runtime]
// JVM runs Gradle in Docker (slow on the first run).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { formatGrouped, formatLines } from "./lib/format.mjs";
import { loadProject } from "./lib/project.mjs";
import { expectations, LANG_OF, walk } from "./lib/rules-data.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RULES = JSON.parse(readFileSync(path.join(ROOT, "rules/rules.json"), "utf8")).rules;
const PINS = JSON.parse(readFileSync(path.join(ROOT, "rules/toolchain.json"), "utf8"));
const skipJvm = process.argv.includes("--skip-jvm");
const skipRuntime = process.argv.includes("--skip-runtime");
const GOLANGCI = process.env.GOLANGCI_LINT ?? "golangci-lint";
const RUFF = ["uvx", `ruff@${PINS.ruff}`];
const SG = path.join(ROOT, "node_modules/.bin/ast-grep");
const TS_BIN = (b) => path.join(ROOT, "node_modules/.bin", b);

// File-level findings: formatters report at the start of a diff hunk, the
// migration checksum at line 1. They match a marker within 2 lines.
const FORMATTER_NATIVES = new Set(["gci", "gofumpt", "goimports", "migration-checksum"]);
const IMPORT_LINTER = ["uvx", "--from", `import-linter==${PINS["import-linter"]}`, "lint-imports"];
const problems = [];
const run = (cmd, args, cwd = ROOT) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return r;
};
const rel = (cwd, f) => path.relative(ROOT, path.resolve(cwd, f));

// ---------- 0. toolchain pins ----------
function checkPins() {
  const v = run(GOLANGCI, ["version"]).stdout;
  if (!v.includes(` ${PINS["golangci-lint"]} `))
    problems.push(`toolchain: golangci-lint on PATH is not ${PINS["golangci-lint"]} (${v.trim().slice(0, 60)}). Set GOLANGCI_LINT or install the pinned version.`);
  const sg = run(SG, ["--version"]).stdout.trim();
  if (!sg.endsWith(PINS["ast-grep"])) problems.push(`toolchain: ast-grep is ${sg}, pinned ${PINS["ast-grep"]}`);
  for (const pkg of ["eslint", "prettier", "typescript", "typescript-eslint"]) {
    const got = JSON.parse(readFileSync(path.join(ROOT, "node_modules", pkg, "package.json"), "utf8")).version;
    if (got !== PINS[pkg]) problems.push(`toolchain: ${pkg} is ${got}, pinned ${PINS[pkg]}`);
  }
  // Gradle's plugins block takes only literal versions; the rest of the build reads the pins.
  const gradle = readFileSync(path.join(ROOT, "stacks/jvm/build.gradle.kts"), "utf8");
  for (const [pkg, id] of [["spotless", "com.diffplug.spotless"], ["detekt", "io.gitlab.arturbosch.detekt"]]) {
    const got = gradle.match(new RegExp(`id\\("${id.replaceAll(".", "\\.")}"\\) version "([^"]+)"`))?.[1];
    if (got !== PINS[pkg]) problems.push(`toolchain: stacks/jvm/build.gradle.kts has the ${id} plugin at ${got ?? "no version"}, pinned ${PINS[pkg]}`);
  }
}

// ---------- findings: { file, line, native } ----------
function goFindings(target) {
  const cwd = path.join(ROOT, "stacks/go");
  const r = run(GOLANGCI, ["run", "--output.json.path", "stdout", "--output.text.path", "/dev/null", "--show-stats=false", target], cwd);
  const issues = JSON.parse(r.stdout || '{"Issues":[]}').Issues ?? [];
  return issues.map((i) => {
    let native = i.FromLinter;
    if (native === "revive") native = `revive:${i.Text.split(":")[0]}`;
    if (native === "gosec") native = `gosec:${i.Text.split(":")[0]}`;
    return { file: rel(cwd, i.Pos.Filename), line: i.Pos.Line, native };
  });
}
function pyFindings(target) {
  const cwd = path.join(ROOT, "stacks/python");
  const r = run(RUFF[0], [...RUFF.slice(1), "check", "--output-format", "json", target], cwd);
  return JSON.parse(r.stdout || "[]").map((d) => ({ file: rel(cwd, d.filename), line: d.location.row, native: d.code }));
}
// import-linter prints broken imports as "- a.b.c -> x.y (l.11, l.12)".
function importLinterFindings() {
  const cwd = path.join(ROOT, "stacks/python");
  const r = run(IMPORT_LINTER[0], IMPORT_LINTER.slice(1), cwd);
  const out = [];
  for (const m of r.stdout.matchAll(/^-\s+([\w.]+) -> [\w.]+ \(([^)]+)\)/gm)) {
    const base = path.join("stacks/python", ...m[1].split("."));
    const file = existsSync(path.join(ROOT, `${base}.py`)) ? `${base}.py` : path.join(base, "__init__.py");
    for (const l of m[2].matchAll(/l\.(\d+)/g)) out.push({ file, line: Number(l[1]), native: "importlinter:BE-001" });
  }
  return out;
}
function squawkFindings(files) {
  const r = run(path.join(ROOT, "node_modules/.bin/squawk"), ["--reporter", "json", ...files]);
  return JSON.parse(r.stdout || "[]").map((d) => ({ file: d.file, line: d.line + 1, native: `squawk:${d.rule_name}` }));
}
// The template's self-test checks every rule, whatever rules/levels.json says (--all-rules).
function apiTestFindings(spec, extra = ["--all-rules"]) {
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-api-tests.mjs"), spec, "--json", ...extra]);
  return JSON.parse(r.stdout || "[]");
}
function jobsFindings(file) {
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-jobs.mjs"), file, "--json", "--all-rules"]);
  return JSON.parse(r.stdout || "[]");
}
function checksumFindings(dir, extra = []) {
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-migrations.mjs"), dir, "--json", "--all-rules", ...extra]);
  return JSON.parse(r.stdout || "[]");
}
// Writes the YAML spec as JSON to a temp file and returns its path.
function jsonSpec(file) {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "spec-")), "openapi.json");
  writeFileSync(out, JSON.stringify(parse(readFileSync(path.join(ROOT, file), "utf8")), null, 2));
  return out;
}
const sqlFiles = (dir) => walk(path.join(ROOT, dir)).filter((f) => f.endsWith(".sql")).map((f) => path.relative(ROOT, f));
function tsFindings(target) {
  const cwd = path.join(ROOT, "stacks/ts");
  const r = run(TS_BIN("eslint"), ["-f", "json", target], cwd);
  return JSON.parse(r.stdout || "[]").flatMap((f) =>
    f.messages.map((m) => ({ file: rel(cwd, f.filePath), line: m.line, native: m.ruleId ?? "eslint-parse-error" })),
  );
}
function sgFindings(targets) {
  const r = run(SG, ["scan", "-c", path.join(ROOT, "tooling/sgconfig.yml"), "--json=stream", ...targets]);
  return r.stdout.split("\n").filter(Boolean).map((l) => {
    const m = JSON.parse(l);
    return { file: m.file, line: m.range.start.line + 1, native: m.ruleId };
  });
}

// Checkstyle-format XML (Checkstyle, detekt) and PMD XML reports.
function xmlFindings(file, kind) {
  if (!existsSync(file)) return null;
  const xml = readFileSync(file, "utf8");
  const out = [];
  for (const fm of xml.matchAll(/<file name="([^"]+)">([\s\S]*?)<\/file>/g)) {
    const f = path.relative(ROOT, fm[1].replace(/^\/w\//, `${ROOT}/`));
    const tag = kind === "pmd" ? /<violation[^>]*beginline="(\d+)"[^>]*rule="([^"]+)"/g : /<error line="(\d+)"[^>]*source="([^"]+)"/g;
    for (const m of fm[2].matchAll(tag)) {
      const native = m[2].replace(/^detekt\./, "").split(".").pop().replace(/Check$/, "");
      out.push({ file: f, line: Number(m[1]), native });
    }
  }
  return out;
}
function gradle(args) {
  const cwd = path.join(ROOT, "stacks/jvm");
  return run("docker", ["run", "--rm", "-v", `${ROOT}:/w`, "-v", "styletemplate-gradle:/home/gradle/.gradle", "-w", "/w/stacks/jvm", PINS["gradle-image"], "gradle", "--no-daemon", "-q", ...args]);
}
const jvmReports = () => [
  xmlFindings(path.join(ROOT, "stacks/jvm/build/reports/checkstyle/main.xml"), "checkstyle"),
  xmlFindings(path.join(ROOT, "stacks/jvm/build/reports/pmd/main.xml"), "pmd"),
  xmlFindings(path.join(ROOT, "stacks/jvm/build/reports/detekt/detekt.xml"), "detekt"),
];

// ---------- expectations from fixture markers ----------

// ---------- main ----------
checkPins();
const nativeToSty = (lang, native) =>
  Object.entries(RULES).filter(([, r]) => (r.native[lang] ?? []).includes(native)).map(([id]) => id);

// 1. golden code is clean
const golden = [
  ["go", goFindings("./internal/...")],
  ["python", pyFindings("app")],
  ["ts", tsFindings("src")],
  ["ast-grep", sgFindings(["stacks/go/internal", "stacks/python/app", "stacks/ts/src", "stacks/jvm/src"])],
  ["python import-linter", importLinterFindings().filter((f) => f.file.startsWith("stacks/python/app/"))],
  ["sql squawk", squawkFindings(sqlFiles("contracts/db/migrations"))],
  ["sql checksum", checksumFindings("contracts/db/migrations")],
  // Every golden migration is recorded, so CI's --ci check passes too.
  ["sql checksum (--ci)", checksumFindings("contracts/db/migrations", ["--ci"])],
  ["api tests", apiTestFindings("contracts/api/openapi.yaml")],
  // The same spec as JSON, the form a generator such as @nestjs/swagger writes:
  // the lint must read it the same way.
  ["api tests (json spec)", apiTestFindings(jsonSpec("contracts/api/openapi.yaml"))],
  // A project pointing the lint at its own test directory, and one checking the spec alone.
  ["api tests (--tests)", apiTestFindings("contracts/api/openapi.yaml", ["--all-rules", "--tests=ts=stacks/ts/test"])],
  ["api tests (--spec-only)", apiTestFindings("contracts/api/openapi.yaml", ["--all-rules", "--spec-only"])],
  ["jobs", jobsFindings("contracts/deploy/jobs.yaml")],
];
const fmt = [
  ["python", run(RUFF[0], [...RUFF.slice(1), "format", "--check", "app"], path.join(ROOT, "stacks/python"))],
  ["ts", run(TS_BIN("prettier"), ["--check", "src"], path.join(ROOT, "stacks/ts"))],
  // The Prisma client the query counter's test imports is generated, not committed.
  ["ts:tsc", (run("npm", ["run", "-s", "generate"], path.join(ROOT, "stacks/ts")), run(TS_BIN("tsc"), ["--noEmit", "-p", "."], path.join(ROOT, "stacks/ts")))],
];
for (const [lang, fs] of golden) for (const f of fs) problems.push(`golden ${lang}: ${f.file}:${f.line} ${f.native}`);
for (const [lang, r] of fmt) if (r.status !== 0) problems.push(`golden ${lang}: check failed\n${(r.stdout + r.stderr).trim().slice(0, 400)}`);

let jvmFindings = [];
const jvmFmtFails = {};
if (!skipJvm) {
  const g = gradle(["clean", "styleCheck"]);
  if (g.status !== 0) problems.push(`golden jvm: gradle styleCheck failed\n${(g.stdout + g.stderr).trim().slice(-800)}`);
  const v = gradle(["-Pfixtures", "clean", "checkstyleMain", "pmdMain", "detekt"]);
  if (v.status !== 0) problems.push(`jvm fixtures: gradle failed\n${(v.stdout + v.stderr).trim().slice(-800)}`);
  for (const r of jvmReports()) if (r) jvmFindings.push(...r);
  // --continue: without it the Java check fails first and the Kotlin check never runs.
  const s = gradle(["-Pfixtures", "--continue", "spotlessCheck"]);
  const out = s.stdout + s.stderr;
  jvmFmtFails.java = s.status !== 0 && out.includes("Unformatted.java");
  jvmFmtFails.kotlin = s.status !== 0 && out.includes("Unformatted.kt");
}

// 2. every marker fires
const findings = [
  ...goFindings("./fixtures/violations/...").map((f) => ({ ...f, lang: "go" })),
  ...pyFindings("fixtures/violations").map((f) => ({ ...f, lang: "python" })),
  ...importLinterFindings().map((f) => ({ ...f, lang: "python" })),
  ...squawkFindings(sqlFiles("contracts/db/fixtures/violations")).map((f) => ({ ...f, lang: "sql" })),
  ...checksumFindings("contracts/db/fixtures/tampered/migrations").map((f) => ({ ...f, lang: "sql" })),
  ...checksumFindings("contracts/db/fixtures/tampered-ts/migrations").map((f) => ({ ...f, lang: "ts" })),
  ...checksumFindings("contracts/db/fixtures/tampered-prisma/migrations").map((f) => ({ ...f, lang: "sql" })),
  ...apiTestFindings("contracts/api/fixtures/openapi.yaml").map((f) => ({ ...f, lang: "api" })),
  ...apiTestFindings("contracts/api/fixtures/page-max.yaml").map((f) => ({ ...f, lang: "api" })),
  ...apiTestFindings("contracts/api/fixtures/idempotency-none.yaml").map((f) => ({ ...f, lang: "api" })),
  ...jobsFindings("contracts/deploy/fixtures/jobs.yaml").map((f) => ({ ...f, lang: "jobs" })),
  ...tsFindings("fixtures/violations").map((f) => ({ ...f, lang: "ts" })),
  ...sgFindings(["stacks/go/fixtures", "stacks/python/fixtures", "stacks/ts/fixtures", "stacks/jvm/fixtures", "contracts/db/fixtures"]).map((f) => ({ ...f, lang: LANG_OF[path.extname(f.file)] })),
  ...jvmFindings.map((f) => ({ ...f, lang: LANG_OF[path.extname(f.file)] })),
];
const exps = expectations().filter((e) => !(skipJvm && (e.lang === "java" || e.lang === "kotlin")));
const proven = new Set();
for (const e of exps) {
  // Formatter-backed findings point at the start of a diff hunk, not at the
  // offending token, so they get a small window; every other finding must hit the line.
  const slack = (f) => (FORMATTER_NATIVES.has(f.native) ? 2 : 0);
  const hit = findings.find(
    (f) => f.file === e.file && Math.abs(f.line - e.line) <= slack(f) && nativeToSty(e.lang, f.native).includes(e.sty),
  );
  if (e.clean) {
    if (hit) problems.push(`${e.sty} fired where it must not (expect-clean): ${e.file}:${e.line} (${hit.native})`);
    continue;
  }
  if (hit) proven.add(`${e.sty}|${e.lang}`);
  else {
    const near = findings.filter((f) => f.file === e.file && Math.abs(f.line - e.line) <= 2).map((f) => `${f.native}@${f.line}`);
    problems.push(`${e.sty} did not fire: ${e.file}:${e.line}${near.length ? ` (nearby: ${near.join(", ")})` : ""}`);
  }
}

// STY-001: the formatter must reject fixtures/unformatted
const fmtFail = {
  go: run(GOLANGCI, ["fmt", "--diff", "./fixtures/unformatted/..."], path.join(ROOT, "stacks/go")).stdout.includes("unformatted.go"),
  python: run(RUFF[0], [...RUFF.slice(1), "format", "--check", "fixtures/unformatted"], path.join(ROOT, "stacks/python")).status !== 0,
  ts: run(TS_BIN("prettier"), ["--check", "fixtures/unformatted"], path.join(ROOT, "stacks/ts")).status !== 0,
  ...jvmFmtFails,
};
for (const [lang, failed] of Object.entries(fmtFail)) {
  if (failed) proven.add(`STY-001|${lang}`);
  else problems.push(`STY-001 did not fire: the ${lang} formatter accepted fixtures/unformatted`);
}

// REV-xxx: checked in review, not by a tool, so there is nothing to fire. What
// verify can hold: rules.json and both review checklists list the same rules,
// each with its own section, and none maps to a native rule.
for (const file of ["rules/REVIEW.md", "rules/REVIEW.zh-CN.md"]) {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  const rows = new Set(text.match(/^\| REV-\d{3} \|/gm)?.map((r) => r.slice(2, 9)) ?? []);
  const sections = new Set(text.match(/^## REV-\d{3}/gm)?.map((h) => h.slice(3)) ?? []);
  const catalog = Object.entries(RULES).filter(([, r]) => r.enforcement === "review").map(([id]) => id);
  for (const id of catalog) if (!rows.has(id) || !sections.has(id)) problems.push(`${id} is a review rule in rules.json with no table row and section in ${file}`);
  for (const id of new Set([...rows, ...sections])) if (RULES[id]?.enforcement !== "review") problems.push(`${file} has ${id}, which rules.json doesn't list as a review rule`);
}
for (const [id, r] of Object.entries(RULES)) if (r.enforcement === "review" && Object.keys(r.native).length) problems.push(`${id} is a review rule but maps to native rules`);

// Context budget. What an agent loads on every session stays small, and a
// finding's rule can be read on its own: `style rules <id>` must find an
// explanation (a why, a section or a mention in RULES.md, or REVIEW.md) for
// every rule, so no agent is sent to the whole of RULES.md.
// Claude Code shows a hook's output whole up to 10,000 characters; agents-hook.mjs
// prints AGENTS.md (or the project section) plus a one-line note.
const BUDGET = { "AGENTS.md": 9_800, "tooling/agents-section.md": 2_000 };
for (const [file, limit] of Object.entries(BUDGET)) {
  const size = [...readFileSync(path.join(ROOT, file), "utf8")].length;
  if (size > limit) problems.push(`budget: ${file} is ${String(size)} characters; the limit is ${String(limit)}. Point to a rule (style rules <id>) instead of repeating it.`);
}
for (const id of Object.keys(RULES)) {
  const text = run("node", [path.join(ROOT, "tooling/scripts/rules.mjs"), id]).stdout;
  if (!/^## (Why|In RULES\.md|REV-\d{3}:|.*\((?:[A-Z]+-\d{3}(?:, )?)+\))/m.test(text)) problems.push(`${id}: \`style rules ${id}\` finds no explanation. Add a "- **${id}.**" reason to RULES.md (or a section naming it).`);
}

// BE-026: reports carry no comments for markers, so the proof is the exact
// finding set. Against tests.lock, each stack's report has one locked test gone
// and one skipped: exactly those two fire. Against clean.lock (only tests that
// still run, with a failed one and new ones beside them) nothing fires.
const TESTS_FIXTURES = "contracts/tests/fixtures";
const testReportArgs = [
  `--report=go=${TESTS_FIXTURES}/go.jsonl`,
  `--report=python=${TESTS_FIXTURES}/python.xml`,
  `--report=ts=${TESTS_FIXTURES}/ts.xml`,
  `--report=java=${TESTS_FIXTURES}/jvm`,
];
const testLockFindings = (lock) => {
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-tests.mjs"), `--lock=${TESTS_FIXTURES}/${lock}`, ...testReportArgs, "--json", "--all-rules"]);
  if (r.status === 2) problems.push(`BE-026: check-tests could not read its fixtures\n${r.stderr.trim()}`);
  return JSON.parse(r.stdout || "[]");
};
// Per stack: [test id, what the finding must say].
const REMOVED = "no longer runs";
const SKIPPED = "is now skipped";
const BE026_WANT = {
  go: [["example.com/fixture/orders::TestDeletedOrder", REMOVED], ["example.com/fixture/orders::TestSkippedOrder", SKIPPED]],
  python: [["tests.test_orders::test_deleted", REMOVED], ["tests.test_orders::test_skipped[parent]", SKIPPED]],
  ts: [["stacks/ts/test/orders.test.ts::orders::deleted test", REMOVED], ["stacks/ts/test/orders.test.ts::skipped test", SKIPPED]],
  java: [["com.example.order.OrderTest::deletedTest()", REMOVED], ["com.example.order.OrderTest::skippedTest()", SKIPPED]],
};
const be026 = testLockFindings("tests.lock");
for (const [lang, wants] of Object.entries(BE026_WANT)) {
  const got = be026.filter((f) => f.message.startsWith(`BE-026: ${lang} test `));
  const missed = wants.filter(([id, says]) => !got.some((f) => f.message.includes(` ${id} `) && f.message.includes(says))).map(([id, says]) => `${id} (${says})`);
  if (missed.length) problems.push(`BE-026 did not fire for ${lang}: ${missed.join("; ")}`);
  else if (got.length !== wants.length) problems.push(`BE-026 fired ${String(got.length)} times for ${lang}, want ${String(wants.length)}: ${got.map((f) => f.message).join(" | ")}`);
  else proven.add(`BE-026|${lang}`);
}
for (const f of testLockFindings("clean.lock")) problems.push(`BE-026 fired where it must not (clean.lock): ${f.message}`);

// Every lint rule the TS config turns on names a rule id, so every finding an
// adopter sees can be looked up in rules/RULES.md (a finding with no id is noise).
{
  const unmapped = new Set();
  for (const file of ["src/app.module.ts", "src/orders/orders.controller.ts"]) {
    const r = run(TS_BIN("eslint"), ["--print-config", file], path.join(ROOT, "stacks/ts"));
    const rules = JSON.parse(r.stdout || "{}").rules ?? {};
    for (const [name, v] of Object.entries(rules)) {
      const level = Array.isArray(v) ? v[0] : v;
      if (level !== 0 && level !== "off" && nativeToSty("ts", name).length === 0) unmapped.add(name);
    }
  }
  for (const name of unmapped) problems.push(`ts lint rule ${name} is enabled but maps to no rule id in rules/rules.json`);
}

// Every Markdown document comes in English (X.md) and Chinese (X.zh-CN.md).
// The two link to each other, and a translation that dropped or added a
// section, or mentions different rules, is a finding: same heading count
// (outside code blocks), same set of rule ids.
{
  const docs = walk(ROOT)
    .map((f) => path.relative(ROOT, f))
    .filter((f) => f.endsWith(".md") && !/(^|\/)(node_modules|dist|dist-test|build|\.[^/]+)\//.test(f));
  const shape = (f) => {
    const text = readFileSync(path.join(ROOT, f), "utf8");
    const prose = text.replace(/```[\s\S]*?```/g, "");
    return {
      text,
      headings: (prose.match(/^#{1,6} /gm) ?? []).length,
      ids: [...new Set(text.match(/\b(?:STY|BE|REV)-\d{3}\b/g) ?? [])].sort().join(","),
    };
  };
  // AGENTS.md, and the section init writes into a project's AGENTS.md, are
  // written for agents, which read English: they have no Chinese version.
  const AGENT_ONLY = /(^|\/)AGENTS\.md$|^tooling\/agents-section\.md$/;
  for (const zh of docs.filter((f) => AGENT_ONLY.test(f.replace(/\.zh-CN\.md$/, ".md")) && f.endsWith(".zh-CN.md"))) problems.push(`docs: ${zh} isn't needed: AGENTS.md is for agents and stays English-only`);
  for (const en of docs.filter((f) => !f.endsWith(".zh-CN.md") && !AGENT_ONLY.test(f))) {
    const zh = en.replace(/\.md$/, ".zh-CN.md");
    if (!docs.includes(zh)) {
      problems.push(`docs: ${en} has no Chinese version ${zh}`);
      continue;
    }
    const [e, z] = [shape(en), shape(zh)];
    if (!e.text.includes(path.basename(zh))) problems.push(`docs: ${en} doesn't link to ${path.basename(zh)}`);
    if (!z.text.includes(path.basename(en))) problems.push(`docs: ${zh} doesn't link to ${path.basename(en)}`);
    if (e.headings !== z.headings) problems.push(`docs: ${en} has ${String(e.headings)} headings, ${zh} has ${String(z.headings)}: a section was added or dropped on one side`);
    if (e.ids !== z.ids) problems.push(`docs: ${en} and ${zh} mention different rule ids`);
  }
  for (const zh of docs.filter((f) => f.endsWith(".zh-CN.md")))
    if (!docs.includes(zh.replace(/\.zh-CN\.md$/, ".md"))) problems.push(`docs: ${zh} has no English version`);
}

// Rule levels work: on the fixture spec, an off rule disappears, a warn rule is
// reported without failing, an expired off is back at error, and turning a rule
// down without a reason is refused.
{
  const args = ["--levels=contracts/api/fixtures/levels.json"];
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-api-tests.mjs"), "contracts/api/fixtures/openapi.yaml", "--json", ...args]);
  const out = JSON.parse(r.stdout || "[]");
  const of = (id) => out.filter((f) => f.message.startsWith(`${id}:`));
  if (of("BE-008").length > 0) problems.push("levels: BE-008 is off in contracts/api/fixtures/levels.json but its findings are still reported");
  if (of("BE-016").length === 0 || of("BE-016").some((f) => f.level !== "warn")) problems.push("levels: BE-016 is warn but its findings are missing or not at warn");
  if (!of("BE-018").some((f) => /expired/.test(f.message)) || of("BE-018").some((f) => f.level !== "error")) problems.push("levels: BE-018's off level has expired but the rule isn't back at error with a notice");
  if (!of("BE-019").some((f) => /no reason/.test(f.message))) problems.push("levels: BE-019 is turned down with no reason and that isn't refused");
  if (r.status !== 1) problems.push(`levels: the spec lint exited ${String(r.status)} with error findings left, want 1`);
}

// check-sg drops findings in a locked migration (applied history, which BE-007
// forbids editing) and keeps them in an unlocked one: the same unsafe file, twice.
{
  const migs = path.join(mkdtempSync(path.join(tmpdir(), "sg-locked-")), "db/migrations");
  mkdirSync(migs, { recursive: true });
  const unsafe = readFileSync(path.join(ROOT, "contracts/db/fixtures/ts/migrations/0002_unsafe_kysely.ts"));
  writeFileSync(path.join(migs, "0001_applied.ts"), unsafe);
  writeFileSync(path.join(migs, "0002_new.ts"), unsafe);
  writeFileSync(path.join(path.dirname(migs), "migrations.lock"), JSON.stringify({ "0001_applied.ts": "locked" }));
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-sg.mjs"), migs, `--migrations=${migs}`, "--json", "--all-rules"]);
  const files = JSON.parse(r.stdout || "[]").map((f) => path.basename(f.file));
  if (files.includes("0001_applied.ts")) problems.push("check-sg: reports findings in a locked migration");
  if (!files.includes("0002_new.ts")) problems.push("check-sg: misses BE-006 in a migration that isn't locked yet");
}

// check-sql takes the SQL out of a TypeScript migration (TypeORM's
// queryRunner.query) and points squawk's finding at the call; a SET alone is clean.
{
  const r = run("node", [path.join(ROOT, "tooling/scripts/check-sql.mjs"), "contracts/db/fixtures/ts/migrations", "--all", "--json", "--all-rules"]);
  const out = JSON.parse(r.stdout || "[]");
  const typeorm = out.filter((f) => f.file.endsWith("1712345678901-AddOrderStatusIndex.ts"));
  if (!typeorm.some((f) => f.line === 9 && f.native === "squawk:require-concurrent-index-creation"))
    problems.push("check-sql: misses the plain CREATE INDEX in a TypeORM migration (line 9)");
  if (out.some((f) => /0003_unsafe_knex|0004_unsafe_sequelize/.test(f.file))) problems.push("check-sql: reports a migration whose only SQL text is a SET");
}

// A project's layers.handlers replaces the default handler globs of BE-001 and
// BE-005: a handler in api/ is unchecked by default and caught once listed.
{
  const proj = mkdtempSync(path.join(tmpdir(), "sg-layers-"));
  mkdirSync(path.join(proj, ".style"));
  mkdirSync(path.join(proj, "src/api"), { recursive: true });
  writeFileSync(path.join(proj, "src/api/orders.ts"), 'import { Pool } from "pg";\nexport const pool = new Pool();\n');
  const sg = (layers) => {
    writeFileSync(path.join(proj, ".style/project.json"), JSON.stringify({ stacks: ["ts"], sources: { ts: "src" }, layers }));
    const r = spawnSync("node", [path.join(ROOT, "tooling/scripts/check-sg.mjs"), "--json", "--all-rules"], { encoding: "utf8", env: { ...process.env, STYLE_PROJECT: proj } });
    return JSON.parse(r.stdout || "[]").filter((f) => f.message.startsWith("BE-001:")).length;
  };
  if (sg({}) !== 0) problems.push("check-sg: BE-001 fires outside the default handler globs");
  if (sg({ handlers: ["src/api/**/*.ts"] }) !== 1) problems.push("check-sg: layers.handlers in project.json doesn't widen BE-001");
}

// init works both ways, and everything it writes stays in .style/ except the
// AGENTS.md section and the hook. A new project gets one stack and nothing of
// the others; an existing one keeps its files and gets its layout detected;
// --ci: a migration in a locked directory that the change didn't record is a
// finding; without --ci it's fine (the change is still in progress).
{
  const d = mkdtempSync(path.join(tmpdir(), "unlocked-"));
  mkdirSync(path.join(d, "migrations"));
  writeFileSync(path.join(d, "migrations/0001_a.sql"), "SELECT 1;\n");
  writeFileSync(path.join(d, "migrations.lock"), JSON.stringify({ "0001_a.sql": createHash("sha256").update("SELECT 1;\n").digest("hex") }));
  writeFileSync(path.join(d, "migrations/0002_b.sql"), "SELECT 2;\n");
  const ciFindings = checksumFindings(path.join(d, "migrations"), ["--ci"]);
  if (ciFindings.length !== 1 || !ciFindings[0].file.endsWith("0002_b.sql") || checksumFindings(path.join(d, "migrations")).length !== 0)
    problems.push(`check-migrations --ci: want one finding for the unrecorded 0002_b.sql and none without --ci, got ${JSON.stringify(ciFindings)}`);
  // --update records new migrations only where a lock exists; --start begins one.
  const fresh = mkdtempSync(path.join(tmpdir(), "unlocked-"));
  mkdirSync(path.join(fresh, "migrations"));
  writeFileSync(path.join(fresh, "migrations/0001_a.sql"), "SELECT 1;\n");
  const upd = (...extra) => run("node", [path.join(ROOT, "tooling/scripts/check-migrations.mjs"), path.join(fresh, "migrations"), "--update", "--all-rules", ...extra]);
  upd();
  if (existsSync(path.join(fresh, "migrations.lock"))) problems.push("check-migrations --update: started locking a directory with no lock (that takes --start)");
  upd("--start");
  if (!existsSync(path.join(fresh, "migrations.lock"))) problems.push("check-migrations --update --start: didn't lock the directory");
}

// --upgrade adds a new migrations directory and keeps a person's levels, and
// moves an older layout (rules/, tooling/, style.mk, locks beside the
// migrations) into .style/. (--no-install: npm is exercised on real projects.)
{
  const init = (dir, extra) => run("node", [path.join(ROOT, "tooling/scripts/init.mjs"), dir, "--today=2026-01-01", "--no-install", ...extra]);
  const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
  const top = (dir) => readdirSync(dir).sort().join(",");

  const fresh = mkdtempSync(path.join(tmpdir(), "init-new-"));
  const r1 = init(fresh, ["--stack=go"]);
  const p1 = readJson(path.join(fresh, ".style/project.json"));
  if (r1.status !== 0 || !p1) problems.push(`init (new): exited ${String(r1.status)}: ${r1.stderr.trim()}`);
  else {
    if (JSON.stringify(p1.stacks) !== '["go"]' || p1.template) problems.push(`init (new): project.json has stacks ${JSON.stringify(p1.stacks)}`);
    if (top(fresh) !== ".claude,.gitignore,.style,AGENTS.md,Makefile,contracts,stacks") problems.push(`init (new): wrote ${top(fresh)} at the top`);
    if (readdirSync(path.join(fresh, "stacks")).join() !== "go") problems.push("init (new): copied stacks other than go");
    if (/stacks\/(python|ts|jvm)\//.test(readFileSync(path.join(fresh, "contracts/deploy/jobs.yaml"), "utf8") + readFileSync(path.join(fresh, ".style/protected.json"), "utf8")))
      problems.push("init (new): jobs.yaml or protected.json still names another stack");
    if (existsSync(path.join(fresh, "stacks/go/fixtures"))) problems.push("init (new): copied the rule fixtures");
    if (existsSync(path.join(fresh, ".style/locks"))) problems.push("init (new): locked the migrations without --lock");
  }

  // Each stack's new Makefile expands with the installed template's pins: every
  // variable its recipes use is defined, and no tool version comes out empty.
  // The template isn't installed here (--no-install), so TOOLCHAIN points at ours.
  const pinned = { go: [], python: [`ruff@${PINS.ruff}`, `import-linter==${PINS["import-linter"]}`], ts: [], jvm: [PINS["gradle-image"]] };
  for (const [stack, wants] of Object.entries(pinned)) {
    const dir = mkdtempSync(path.join(tmpdir(), `init-mk-${stack}-`));
    const ri = init(dir, [`--stack=${stack}`]);
    const m = run("make", ["-n", "fmt", "check", "test-db", `TOOLCHAIN=${path.join(ROOT, "rules/toolchain.json")}`], dir);
    const out = `${m.stdout}${m.stderr}`;
    const missing = wants.filter((w) => !out.includes(w));
    if (ri.status !== 0 || m.status !== 0 || missing.length > 0 || /ruff@\s|==\s|\$\(/.test(out))
      problems.push(`init (new ${stack}): its Makefile doesn't expand to pinned tools (missing ${missing.join(", ") || "nothing"}):\n${out.trim().slice(0, 400)}`);
  }

  const old = mkdtempSync(path.join(tmpdir(), "init-old-"));
  const mk = (f, text = "{}\n") => {
    mkdirSync(path.dirname(path.join(old, f)), { recursive: true });
    writeFileSync(path.join(old, f), text);
  };
  mk("svc/tsconfig.json");
  mk("svc/test/tsconfig.json");
  mk("svc/src/app.ts", "export const x = 1;\n");
  mk("svc/package.json", JSON.stringify({ scripts: { test: "c8 jest --runInBand" } }));
  mk("svc/migrations/0001_init.sql", "SELECT 1;\n");
  // SQL that sets up tests is not a migrations directory.
  mk("svc/test/migrations/0001_seed.sql", "SELECT 1;\n");
  mk("svc/src/test/resources/db/migration/V1__seed.sql", "SELECT 1;\n");
  mk("svc/testdata/0001_seed.up.sql", "SELECT 1;\n");
  mk("openapi.json");
  mk("AGENTS.md", "# Ours\n\nKeep this.\n");
  // The agents' own files: one that only links AGENTS.md gets the import, one
  // that imports it already is left alone.
  mk("CLAUDE.md", "See [`AGENTS.md`](AGENTS.md).\n");
  mk(".claude/CLAUDE.md", "# Team notes\n");
  mk("GEMINI.md", "# Ours\n\n@./AGENTS.md\n");
  // Installed with `npm install -D <git spec>`: init pins .style/ to the same spec.
  const tplName = readJson(path.join(ROOT, "package.json")).name;
  const gitSpec = "github:example/style-template#v1.2.3";
  mk("package.json", JSON.stringify({ scripts: { "style:check": "echo ours" }, devDependencies: { [tplName]: gitSpec } }, null, 4) + "\n");
  const before = top(old);
  const r2 = init(old, []);
  const p2 = readJson(path.join(old, ".style/project.json"));
  if (r2.status !== 0 || !p2) problems.push(`init (existing): exited ${String(r2.status)}: ${r2.stderr.trim()}`);
  else {
    const want = { stacks: ["ts"], sources: { ts: "svc/src" }, migrations: "svc/migrations", apis: [{ spec: "openapi.json", tests: {} }] };
    const got = { stacks: p2.stacks, sources: p2.sources, migrations: p2.migrations, apis: p2.apis };
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`init (existing): detected ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    if (top(old) !== [...new Set([...before.split(","), ".claude", ".style"])].sort().join(",")) problems.push(`init (existing): the top level is now ${top(old)}`);
    if (readdirSync(path.join(old, "svc/migrations")).join() !== "0001_init.sql") problems.push("init (existing): wrote into the migrations directory");
    if (existsSync(path.join(old, ".style/locks"))) problems.push("init (existing): locked the migrations without --lock");
    if (!r2.stdout.includes("not locked: run lock --migrations before the first release")) problems.push("init (existing): doesn't say the migrations are not locked");
    if (/^#|\|---|`/m.test(r2.stdout) || !r2.stdout.includes("Full report: .style/ADOPTION.md")) problems.push("init (existing): the console output is Markdown, or doesn't point at the report");
    // npm scripts join the project's package.json, replacing older ones.
    const rootPkg = readFileSync(path.join(old, "package.json"), "utf8");
    const scripts = JSON.parse(rootPkg).scripts ?? {};
    if (scripts.style !== ".style/node_modules/.bin/style" || scripts["style:install"] !== "npm --prefix .style ci" || scripts["style:lock"] !== ".style/node_modules/.bin/style lock") problems.push(`init (existing): package.json scripts are ${JSON.stringify(scripts)}`);
    if (scripts["style:check"] !== ".style/node_modules/.bin/style check") problems.push("init (existing): an older style:check wasn't replaced: the style scripts are the template's own");
    if (!rootPkg.startsWith('{\n    "scripts"') || JSON.parse(rootPkg).devDependencies?.[tplName] !== gitSpec) problems.push("init (existing): package.json lost its indentation or its dependencies");
    // Init turns nothing down: every rule starts at error, the project decides.
    if (Object.keys(readJson(path.join(old, ".style/levels.json")) ?? {}).join() !== "$comment") problems.push("init (existing): levels.json turns rules down; every rule should start at error");
    const dep = readJson(path.join(old, ".style/package.json"))?.dependencies?.[tplName];
    if (dep !== gitSpec) problems.push(`init (existing): .style/package.json depends on ${String(dep)}, not the project's ${gitSpec}`);
    // The root dependency only bootstrapped init: the report says to remove it.
    const adoption = readFileSync(path.join(old, ".style/ADOPTION.md"), "utf8");
    if (!adoption.includes("npm run style:install   # the backend rules (.style/), after every fresh clone"))
      problems.push("init (existing): ADOPTION.md doesn't give the setup step for a fresh clone");
    if (!adoption.includes(`package.json still has ${tplName} in devDependencies`) || !adoption.includes(`npm uninstall ${tplName}`))
      problems.push("init (existing): ADOPTION.md doesn't say to remove the root dependency on the template");
    // TypeScript test reports: a directory, one file per package. A Jest
    // package gets a style:test with the template's reporter on the command
    // line (its Jest config stays as it is), and the root's runs it.
    const svcTest = JSON.parse(readFileSync(path.join(old, "svc/package.json"), "utf8")).scripts ?? {};
    const wantSvc = `STYLE_JUNIT_FILE=../.style/.gates/reports/ts/svc.xml c8 jest --runInBand --reporters=default --reporters=../.style/node_modules/${tplName}/tooling/reporters/jest-junit.cjs`;
    if (p2.testReports?.ts !== ".style/.gates/reports/ts" || svcTest["style:test"] !== wantSvc || svcTest.test !== "c8 jest --runInBand" || scripts["style:test"] !== "npm run style:test --workspaces --if-present" || !adoption.includes("init added the `style:test` script"))
      problems.push(`init (existing): testReports.ts is ${String(p2.testReports?.ts)}, or the Jest package's scripts are ${JSON.stringify(svcTest)} and the root's style:test ${String(scripts["style:test"])}; want the template's reporter on the command line`);
    // .style/'s notes aren't protected; what defines passing is.
    const prot = readJson(path.join(old, ".style/protected.json"))?.paths ?? [];
    if (prot.includes(".style/**") || !prot.includes(".style/*.json") || !prot.includes(".style/locks/**")) problems.push(`init (existing): protected.json paths are ${JSON.stringify(prot)}`);
    const agents = readFileSync(path.join(old, "AGENTS.md"), "utf8");
    if (!agents.startsWith("# Ours\n\nKeep this.") || !agents.includes("style-template:rules")) problems.push("init (existing): AGENTS.md was not kept with the rules section appended");
    const own = (f) => readFileSync(path.join(old, f), "utf8");
    if (own("CLAUDE.md") !== "See [`AGENTS.md`](AGENTS.md).\n\n<!-- style-template:agents -->\n@AGENTS.md\n<!-- /style-template:agents -->\n") problems.push(`init (existing): CLAUDE.md is ${JSON.stringify(own("CLAUDE.md"))}, want its text kept and AGENTS.md imported`);
    if (!own(".claude/CLAUDE.md").endsWith("\n@../AGENTS.md\n<!-- /style-template:agents -->\n")) problems.push("init (existing): .claude/CLAUDE.md doesn't import ../AGENTS.md");
    if (own("GEMINI.md") !== "# Ours\n\n@./AGENTS.md\n") problems.push("init (existing): changed a GEMINI.md that imports AGENTS.md already");
  }
  if (init(old, []).status !== 2) problems.push("init: a second run on an initialized project isn't refused");

  mk("svc/migrations/audit/0001_audit.sql", "SELECT 1;\n");
  const mine = { "BE-016": { level: "warn", reason: "Our decision.", until: "2999-01-01" } };
  writeFileSync(path.join(old, ".style/levels.json"), JSON.stringify(mine));
  // An older project.json: one spec and its tests, which upgrade turns into
  // apis, and jobsCode, which it drops.
  const olderProject = readJson(path.join(old, ".style/project.json"));
  delete olderProject.apis;
  // An older init also listed the tests' own SQL as migrations: upgrade keeps
  // what the project lists and says how a person takes it out.
  writeFileSync(
    path.join(old, ".style/project.json"),
    JSON.stringify({ ...olderProject, migrations: ["svc/migrations", "svc/test/migrations"], spec: "openapi.json", tests: { ts: "svc/test" }, jobsCode: [] }),
  );
  // An older init protected all of .style/.
  const olderProt = readJson(path.join(old, ".style/protected.json"));
  writeFileSync(path.join(old, ".style/protected.json"), JSON.stringify({ ...olderProt, paths: [".style/**", ".claude/settings.json"] }));
  // A second service's spec appeared since: upgrade adds it to apis, with no tests yet.
  mk("svc/admin/openapi.yaml", "openapi: 3.1.0\npaths: {}\n");
  // The Jest package now writes its report with its own reporter: upgrade
  // doesn't ask for the template's.
  mk("svc/jest.config.cjs", 'module.exports = { reporters: ["default", "./test/our-junit.cjs"] };\n');
  const r3 = init(old, ["--upgrade"]);
  const p3 = readJson(path.join(old, ".style/project.json"));
  if (r3.status !== 0) problems.push(`init --upgrade: exited ${String(r3.status)}: ${r3.stderr.trim()}`);
  if (JSON.stringify(p3?.apis) !== '[{"spec":"openapi.json","tests":{"ts":"svc/test"}},{"spec":"svc/admin/openapi.yaml","tests":{}}]' || ["spec", "tests", "jobsCode"].some((f) => f in (p3 ?? {})))
    problems.push(`init --upgrade: an older spec and tests, and a new spec, became ${JSON.stringify({ apis: p3?.apis, spec: p3?.spec, tests: p3?.tests })}, want both in apis`);
  if (!readFileSync(path.join(old, ".style/UPGRADE.md"), "utf8").includes("New API specs, added to `apis`") || !readFileSync(path.join(old, ".style/UPGRADE.md"), "utf8").includes("`svc/admin/openapi.yaml`"))
    problems.push("init --upgrade: UPGRADE.md doesn't name the new API spec");
  if (!readFileSync(path.join(old, ".style/UPGRADE.md"), "utf8").includes(`npm uninstall ${tplName}`))
    problems.push("init --upgrade: UPGRADE.md doesn't say to remove the root dependency on the template");
  if (JSON.stringify(p3?.migrations) !== '["svc/migrations","svc/test/migrations","svc/migrations/audit"]') problems.push(`init --upgrade: migrations are ${JSON.stringify(p3?.migrations)}`);
  if (!readFileSync(path.join(old, ".style/UPGRADE.md"), "utf8").includes("Migrations directories under a test path: `svc/test/migrations`"))
    problems.push("init --upgrade: UPGRADE.md doesn't name the listed migrations directory under a test path");
  if (JSON.stringify(readJson(path.join(old, ".style/protected.json"))?.paths) !== '[".style/*.json",".style/.gitignore",".style/locks/**",".claude/settings.json"]')
    problems.push(`init --upgrade: an older protected.json's .style/** became ${JSON.stringify(readJson(path.join(old, ".style/protected.json"))?.paths)}`);
  const readopted = readFileSync(path.join(old, ".style/ADOPTION.md"), "utf8");
  if (!readopted.includes("'s upgrade on") || !readopted.includes("`svc/admin/openapi.yaml`") || !readopted.includes("## The project"))
    problems.push("init --upgrade: ADOPTION.md isn't rewritten from the project as it is now");
  if (existsSync(path.join(old, ".style/locks"))) problems.push("init --upgrade: locked a new migrations directory in a project that doesn't lock yet");
  if (!readopted.includes("`svc`: writes its report already (`jest.config.cjs`)") || readopted.includes("tooling/reporters/jest-junit.cjs"))
    problems.push("init --upgrade: ADOPTION.md asks a package that writes its report already to add one");
  // style:test is the template's own: upgrade brings it up to date, here to
  // the package's command as it is, now that its config writes the report.
  if (JSON.parse(readFileSync(path.join(old, "svc/package.json"), "utf8")).scripts?.["style:test"] !== "c8 jest --runInBand")
    problems.push("init --upgrade: a package's style:test wasn't brought up to date");
  if (!readopted.includes("Add to CODEOWNERS: `/.style/*.json"))
    problems.push("init --upgrade: ADOPTION.md lost the CODEOWNERS note while no CODEOWNERS names .style/");
  // With --lock, init locks the migrations; upgrade then locks a new directory too.
  const locked = mkdtempSync(path.join(tmpdir(), "init-lock-"));
  const lk2 = (f, text = "{}\n") => {
    mkdirSync(path.dirname(path.join(locked, f)), { recursive: true });
    writeFileSync(path.join(locked, f), text);
  };
  lk2("svc/tsconfig.json");
  lk2("svc/src/app.ts", "export const x = 1;\n");
  lk2("svc/migrations/0001_init.sql", "SELECT 1;\n");
  // A pnpm project: the reports name the commands the way pnpm runs them.
  lk2("package.json", JSON.stringify({ name: "p", scripts: { test: 'node --test "test/**/*.test.ts"' } }));
  lk2("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  const rl = init(locked, ["--lock"]);
  const lockedAdoption = existsSync(path.join(locked, ".style/ADOPTION.md")) ? readFileSync(path.join(locked, ".style/ADOPTION.md"), "utf8") : "";
  if (!lockedAdoption.includes("`pnpm style:lock`") || !lockedAdoption.includes("`pnpm style:install`") || lockedAdoption.includes("npm run style"))
    problems.push("init (pnpm): ADOPTION.md doesn't give the commands as pnpm runs them");
  // The tests write their reports through style:test, which creates the
  // report's directory (node --test doesn't); the project's own test stays.
  const lockedScripts = JSON.parse(readFileSync(path.join(locked, "package.json"), "utf8")).scripts ?? {};
  if (lockedScripts["style:test"] !== 'mkdir -p .style/.gates/reports/ts && node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=.style/.gates/reports/ts/root.xml "test/**/*.test.ts"' || lockedScripts.test !== 'node --test "test/**/*.test.ts"')
    problems.push(`init: package.json's style:test and test are ${JSON.stringify(lockedScripts)}; want test as it was and style:test writing the report`);
  if (!lockedAdoption.includes("init added the `style:test` script") || !rl.stdout.includes("pnpm style:test runs the tests"))
    problems.push("init: ADOPTION.md or the console doesn't say style:test runs the tests that write the reports");
  // A Vitest project whose config names no reporter: style:test gives the
  // template's on the command line, so the first run writes a report. An
  // older style:test is replaced: the script is the template's own.
  const vt = mkdtempSync(path.join(tmpdir(), "init-vitest-"));
  mkdirSync(path.join(vt, "src"));
  writeFileSync(path.join(vt, "src/app.ts"), "export const x = 1;\n");
  writeFileSync(path.join(vt, "tsconfig.json"), "{}\n");
  writeFileSync(path.join(vt, "vitest.config.ts"), "export default {};\n");
  writeFileSync(path.join(vt, "package.json"), JSON.stringify({ name: "v", scripts: { test: "vitest run", "style:test": "vitest run" } }));
  init(vt, []);
  const vtScripts = JSON.parse(readFileSync(path.join(vt, "package.json"), "utf8")).scripts ?? {};
  if (vtScripts["style:test"] !== `STYLE_JUNIT_FILE=.style/.gates/reports/ts/root.xml vitest run --reporter=default --reporter=./.style/node_modules/${tplName}/tooling/reporters/vitest-junit.mjs` || vtScripts.test !== "vitest run")
    problems.push(`init (Vitest, no reporter in its config): package.json's style:test and test are ${JSON.stringify(vtScripts)}; want style:test to write the report`);
  // A project with no findings isn't told to fix them; CI's lock check and the
  // first tests lock are named, in the console and in the report.
  if (!lockedAdoption.includes("2. Every rule passes today") || rl.stdout.includes("fix the findings"))
    problems.push("init (no findings): the report or the console still says to fix findings");
  if (!rl.stdout.includes("pnpm style:lock --ci") || !rl.stdout.includes("then pnpm style:lock records them") || !lockedAdoption.includes("the first run writes .style/locks/tests.lock"))
    problems.push("init: the console or ADOPTION.md doesn't say CI runs lock --ci, or how the first tests lock is written");
  if (rl.status !== 0 || !existsSync(path.join(locked, ".style/locks/svc/migrations.lock"))) problems.push(`init --lock: didn't lock the migrations (exit ${String(rl.status)}): ${rl.stderr.trim()}`);
  lk2("svc/migrations/audit/0001_audit.sql", "SELECT 1;\n");
  init(locked, ["--upgrade"]);
  if (!existsSync(path.join(locked, ".style/locks/svc/migrations/audit.lock"))) problems.push("init --upgrade: didn't lock a new migrations directory in a project that locks");
  if (JSON.stringify(readJson(path.join(old, ".style/levels.json"))?.["BE-016"]) !== JSON.stringify(mine["BE-016"])) problems.push("init --upgrade: changed a level a person wrote");
  if ((readFileSync(path.join(old, "AGENTS.md"), "utf8").match(/style-template:rules -->/g) ?? []).length !== 2) problems.push("init --upgrade: the AGENTS.md section isn't there exactly once");
  if ((readFileSync(path.join(old, "CLAUDE.md"), "utf8").match(/@AGENTS\.md/g) ?? []).length !== 1) problems.push("init --upgrade: CLAUDE.md doesn't import AGENTS.md exactly once");

  // An older init's layout moves into .style/.
  const legacy = mkdtempSync(path.join(tmpdir(), "init-legacy-"));
  const lk = (f, text = "{}\n") => {
    mkdirSync(path.dirname(path.join(legacy, f)), { recursive: true });
    writeFileSync(path.join(legacy, f), text);
  };
  lk("svc/tsconfig.json");
  lk("svc/src/app.ts", "export const x = 1;\n");
  lk("svc/migrations/0001_init.sql", "SELECT 1;\n");
  lk("svc/migrations.lock", JSON.stringify({ "0001_init.sql": "x" }));
  lk("rules/project.json", JSON.stringify({ stacks: ["ts"], sources: { ts: "svc/src" }, tests: {}, spec: null, migrations: "svc/migrations", jobs: null, jobsCode: [] }));
  lk("rules/levels.json", JSON.stringify(mine));
  lk("rules/protected.json", JSON.stringify({ paths: ["rules/**", "tooling/**", "style.mk", "svc/migrations.lock"] }));
  lk("tooling/scripts/check-sg.mjs", "// old\n");
  lk("style.mk", "style-check:\n");
  const r4 = init(legacy, ["--upgrade"]);
  if (r4.status !== 0) problems.push(`init --upgrade (older layout): exited ${String(r4.status)}: ${r4.stderr.trim()}`);
  if (top(legacy) !== ".claude,.style,AGENTS.md,svc") problems.push(`init --upgrade (older layout): the top level is ${top(legacy)}`);
  if (existsSync(path.join(legacy, "svc/migrations.lock")) || !existsSync(path.join(legacy, ".style/locks/svc/migrations.lock")))
    problems.push("init --upgrade (older layout): the lock didn't move into .style/locks/");
  if (JSON.stringify(readJson(path.join(legacy, ".style/levels.json"))?.["BE-016"]) !== JSON.stringify(mine["BE-016"])) problems.push("init --upgrade (older layout): lost the project's levels");
  const p4 = readJson(path.join(legacy, ".style/project.json"));
  if (JSON.stringify(p4?.apis) !== "[]" || "spec" in (p4 ?? {}) || "tests" in (p4 ?? {})) problems.push(`init --upgrade (older layout): no spec became ${JSON.stringify(p4?.apis)}, want apis: []`);
}

// No spec file: init says how to export one, naming the file that already builds it.
{
  const nest = mkdtempSync(path.join(tmpdir(), "init-nest-"));
  const put = (f, t) => {
    mkdirSync(path.dirname(path.join(nest, f)), { recursive: true });
    writeFileSync(path.join(nest, f), t);
  };
  put("api/package.json", JSON.stringify({ dependencies: { "@nestjs/core": "1", "@nestjs/swagger": "1" } }));
  put("api/tsconfig.json", "{}\n");
  put("api/src/main.ts", "SwaggerModule.setup('reference', app, SwaggerModule.createDocument(app, config));\n");
  put("web/package.json", JSON.stringify({ dependencies: { express: "5" } }));
  put("web/tsconfig.json", "{}\n");
  put("web/src/app.ts", "export const x = 1;\n");
  const r = run("node", [path.join(ROOT, "tooling/scripts/init.mjs"), nest, "--today=2026-01-01", "--no-install"]);
  const adoption = existsSync(path.join(nest, ".style/ADOPTION.md")) ? readFileSync(path.join(nest, ".style/ADOPTION.md"), "utf8") : "";
  if (r.status !== 0 || !adoption.includes("api/src/main.ts already builds a spec") || !adoption.includes("GET /reference-json") || !adoption.includes("`web`: Express"))
    problems.push(`init (no spec): ADOPTION.md doesn't say how to export the spec: ${(r.stderr || adoption).trim().slice(0, 300)}`);
}

// Detection beyond the obvious markers: Python with only requirements.txt and
// Alembic revisions, golang-migrate pairs outside a migrations/ path, and a
// plain JavaScript project refused with the reason.
{
  const tmp = (files) => {
    const d = mkdtempSync(path.join(tmpdir(), "init-detect-"));
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      writeFileSync(path.join(d, f), t);
    }
    return d;
  };
  const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
  const initAt = (d) => run("node", [path.join(ROOT, "tooling/scripts/init.mjs"), d, "--today=2026-01-01", "--no-install"]);
  const py = tmp({ "requirements.txt": "fastapi\n", "app/main.py": "x = 1\n", "alembic/versions/ab12cd34_init.py": "x = 1\n" });
  initAt(py);
  const pj = readJson(path.join(py, ".style/project.json"));
  if (JSON.stringify(pj?.stacks) !== '["python"]' || pj?.migrations !== "alembic/versions") problems.push(`init (detect): requirements.txt + Alembic found ${JSON.stringify({ stacks: pj?.stacks, migrations: pj?.migrations })}`);
  const go = tmp({ "go.mod": "module x\n", "main.go": "package main\n", "sql/0001_init.up.sql": "SELECT 1;\n", "sql/0001_init.down.sql": "SELECT 1;\n" });
  initAt(go);
  if (readJson(path.join(go, ".style/project.json"))?.migrations !== "sql") problems.push("init (detect): golang-migrate files outside migrations/ not found");
  const js = tmp({ "package.json": "{}\n", "src/app.js": "x\n" });
  const rj = initAt(js);
  if (rj.status === 0 || !rj.stderr.includes("plain JavaScript isn't covered")) problems.push(`init (detect): a plain JavaScript project wasn't refused with the reason: ${rj.stderr.trim()}`);

  // style sync brings project.json up to the project as it is now, and only that.
  const sp = tmp({ "package.json": '{ "private": true, "workspaces": ["svc", "api"] }\n', "svc/package.json": '{ "scripts": { "test": "vitest run" } }\n', "svc/tsconfig.json": "{}\n", "svc/src/app/a.ts": "export const x = 1;\n", "svc/migrations/0001_a.sql": "SELECT 1;\n", "old/tsconfig.json": "{}\n", "old/src/o.ts": "export const o = 1;\n" });
  run("node", [path.join(ROOT, "tooling/scripts/init.mjs"), sp, "--today=2026-01-01", "--no-install", "--lock"]);
  const projFile = path.join(sp, ".style/project.json");
  const sync = (...a) => run("node", [path.join(ROOT, "tooling/scripts/cli.mjs"), "sync", ...a], sp);
  const before = readFileSync(projFile, "utf8");
  const s0 = sync();
  if (s0.status !== 0 || !s0.stdout.includes("nothing to change") || readFileSync(projFile, "utf8") !== before) problems.push(`style sync: changed a project that matches its project.json: ${s0.stdout}${s0.stderr}`);
  // A person narrowed svc/src and set the report path; a package, a stack, a
  // spec and a migrations directory appeared; a package and a locked
  // migrations directory went.
  const narrowed = readJson(projFile);
  narrowed.sources.ts = ["svc/src/app", "old/src"];
  narrowed.testReports.ts = "reports/ts";
  writeFileSync(projFile, `${JSON.stringify(narrowed, null, 2)}\n`);
  const put = (f, t) => {
    mkdirSync(path.dirname(path.join(sp, f)), { recursive: true });
    writeFileSync(path.join(sp, f), t);
  };
  put("api/tsconfig.json", "{}\n");
  put("api/package.json", '{ "scripts": { "test": "vitest run" } }\n');
  put("api/src/b.ts", "export const y = 1;\n");
  put("api/migrations/0001_b.sql", "SELECT 1;\n");
  put("api/test/migrations/0001_seed.sql", "SELECT 1;\n");
  put("api/openapi.yaml", "openapi: 3.1.0\npaths: {}\n");
  put("worker/go.mod", "module x\n");
  put("worker/main.go", "package main\n");
  rmSync(path.join(sp, "old"), { recursive: true });
  rmSync(path.join(sp, "svc/migrations"), { recursive: true });
  const edited = readFileSync(projFile, "utf8");
  const sd = sync("--dry-run");
  if (sd.status !== 0 || !sd.stdout.includes("+ sources.ts: api/src") || readFileSync(projFile, "utf8") !== edited) problems.push(`style sync --dry-run: wrote, or didn't say what it would change: ${sd.stdout}${sd.stderr}`);
  const s1 = sync();
  const sj = readJson(projFile);
  const wantSync = {
    stacks: ["go", "ts"],
    sources: { ts: ["svc/src/app", "api/src"], go: "worker" },
    testReports: { ts: "reports/ts", go: ".style/.gates/reports/go.jsonl" },
    apis: [{ spec: "api/openapi.yaml", tests: {} }],
    migrations: ["svc/migrations", "api/migrations"],
  };
  const gotSync = { stacks: sj.stacks, sources: sj.sources, testReports: sj.testReports, apis: sj.apis, migrations: sj.migrations };
  if (s1.status !== 0 || JSON.stringify(gotSync) !== JSON.stringify(wantSync)) problems.push(`style sync: project.json is ${JSON.stringify(gotSync)}, want ${JSON.stringify(wantSync)}: ${s1.stderr}`);
  if (!s1.stdout.includes("- sources.ts: old/src (gone)") || !s1.stdout.includes("! migrations: svc/migrations (gone, but .style/locks/svc/migrations.lock records its migrations"))
    problems.push(`style sync: doesn't report the package that went or the locked migrations directory that went: ${s1.stdout}`);
  if (!existsSync(path.join(sp, ".style/locks/api/migrations.lock"))) problems.push("style sync: didn't lock a new migrations directory in a project that locks");
  // The new package gets its style:test, like init gives one; its own test script stays.
  const apiPkg = readJson(path.join(sp, "api/package.json"));
  const apiTest = apiPkg?.scripts?.["style:test"] ?? "";
  if (!s1.stdout.includes("+ scripts: api/package.json (style:test)") || !apiTest.includes("reports/ts/") || apiPkg.scripts.test !== "vitest run") problems.push(`style sync: a new package's style:test is ${JSON.stringify(apiTest)}: ${s1.stdout}`);
  if (!sd.stdout.includes("+ scripts: api/package.json")) problems.push("style sync --dry-run: doesn't say it would add the new package's style:test");
  if (sj.kind !== "existing" || sj.jobs !== null || !sj.$comment) problems.push("style sync: changed a field init doesn't detect");
  const s2 = sync();
  if (!s2.stdout.includes("nothing to write") || readFileSync(projFile, "utf8") !== `${JSON.stringify(sj, null, 2)}\n`) problems.push(`style sync: a second run changed project.json: ${s2.stdout}`);
}

// `style level` sets levels by id or glob, needs a reason below error, removes
// the entry at error; the protect hook refuses it with arguments from an agent.
{
  const proj = mkdtempSync(path.join(tmpdir(), "level-"));
  mkdirSync(path.join(proj, ".style"));
  writeFileSync(path.join(proj, ".style/project.json"), "{}\n");
  writeFileSync(path.join(proj, ".style/levels.json"), JSON.stringify({ $comment: "keep", "BE-016": { level: "warn", reason: "old" } }));
  const level = (...a) => run("node", [path.join(ROOT, "tooling/scripts/cli.mjs"), "level", ...a, "--today=2026-01-01"], proj);
  const levels = () => JSON.parse(readFileSync(path.join(proj, ".style/levels.json"), "utf8"));
  const r1 = level("BE-001", "BE-002", "off", "--reason=not yet", "--for=30d");
  const l1 = levels();
  if (r1.status !== 0 || l1["BE-001"]?.level !== "off" || l1["BE-002"]?.until !== "2026-01-31" || l1.$comment !== "keep") problems.push(`style level: setting two rules gave ${JSON.stringify(l1)} ${r1.stderr}`);
  if (level("BE-003", "warn").status !== 2) problems.push("style level: warn with no reason wasn't refused");
  level("BE-016", "off");
  if (Object.keys(levels()).join() !== "$comment,BE-001,BE-002,BE-016") problems.push(`style level: levels.json isn't sorted by rule id: ${Object.keys(levels()).join()}`);
  if (levels()["BE-016"]?.reason !== "old") problems.push("style level: changing a level lost the entry's reason");
  level("BE-00*", "error");
  if (levels()["BE-001"] || levels()["BE-002"] || !levels()["BE-016"]) problems.push(`style level: BE-00* error left ${JSON.stringify(levels())}`);
  if (level("--reset").status !== 2) problems.push("style level: an unknown option wasn't refused");
  if (level("NOPE-1", "warn", "--reason=x").status !== 2) problems.push("style level: an unknown rule id wasn't refused");
  const hook = (command) => spawnSync("node", [path.join(ROOT, "tooling/scripts/protect-hook.mjs")], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8", env: { ...process.env, STYLE_RULE_CHANGE: "" } }).status;
  for (const c of ["npm run style -- level BE-002 off --reason=x", ".style/node_modules/.bin/style level BE-00* warn", "npm run style -- level --baseline"]) if (hook(c) !== 2) problems.push(`protect hook: let an agent run \`${c}\``);
  for (const c of ["npm run style -- level", ".style/node_modules/.bin/style level --all", "npm run style:check", "pnpm style lock", "npm run style -- lock --migrations", "pnpm style lock --ci"]) if (hook(c) !== 0) problems.push(`protect hook: refused \`${c}\``);
  // Adding to the locks tightens the check; taking tests out is a person's call.
  for (const c of ["pnpm style lock --accept-removals", "node tooling/scripts/check-tests.mjs --update --accept-removals"]) if (hook(c) !== 2) problems.push(`protect hook: let an agent run \`${c}\``);
}

// Findings for a person are grouped by rule, the fix said once; the gate's
// format keeps the rule id and the place on one line.
{
  const fs = [
    { file: "a.ts", line: 3, level: "error", message: "BE-001: a handler never touches the database. Call a service." },
    { file: "b.ts", line: 7, level: "error", message: "BE-001: a handler never touches the database. Call a service." },
    { file: "c.ts", line: 1, level: "warn", message: "BE-003: outbound HTTP needs a timeout. Pass a signal." },
  ];
  const g = formatGrouped(fs, { until: new Map([["BE-003", "2027-01-01"]]), skipped: ["no jobs file"], color: false });
  const want = ["✖ BE-001  A handler never touches the database  · 2 errors", "    a.ts:3", "    b.ts:7", "    Fix: Call a service.", "⚠ BE-003  Outbound HTTP needs a timeout  · 1 warning, warn until 2027-01-01", "Skipped: no jobs file.", "✖ 2 errors (BE-001) · 1 warning (BE-003): fails."];
  for (const line of want) if (!g.split("\n").includes(line)) problems.push(`format: grouped output lacks "${line}":\n${g}`);
  if ((g.match(/Fix: Call a service/g) ?? []).length !== 1) problems.push("format: the fix is repeated per finding");
  if (formatLines(fs).split("\n")[2] !== "c.ts:1: warning: BE-003: outbound HTTP needs a timeout. Pass a signal.") problems.push("format: the lines format changed (the gate parses it)");
}

// `style level --baseline` regenerates levels.json from today's findings: a
// failing rule listed at error with its count and no date, an entry whose rule
// passes gone. Lowering a listed rule needs a real reason, not the count.
{
  const proj = mkdtempSync(path.join(tmpdir(), "baseline-"));
  mkdirSync(path.join(proj, ".style"));
  mkdirSync(path.join(proj, "src"));
  writeFileSync(path.join(proj, ".style/project.json"), JSON.stringify({ stacks: ["ts"], sources: { ts: "src" } }));
  writeFileSync(path.join(proj, ".style/levels.json"), JSON.stringify({ "BE-016": { level: "off", reason: "mine" } }));
  writeFileSync(path.join(proj, "tsconfig.json"), "{}\n");
  writeFileSync(path.join(proj, "src/client.ts"), "export async function get(url: string) {\n  return fetch(url);\n}\n");
  const r = run("node", [path.join(ROOT, "tooling/scripts/cli.mjs"), "level", "--baseline", "--today=2026-01-01"], proj);
  const l = JSON.parse(readFileSync(path.join(proj, ".style/levels.json"), "utf8"));
  const want = { "BE-003": { level: "error", reason: "1 finding when the levels were baselined on 2026-01-01." } };
  if (r.status !== 0 || JSON.stringify(l) !== JSON.stringify(want)) problems.push(`style level --baseline wrote ${JSON.stringify(l)}: ${r.stderr.trim()}`);
  if (run("node", [path.join(ROOT, "tooling/scripts/cli.mjs"), "level", "BE-003", "warn"], proj).status !== 2) problems.push("style level: lowered a listed rule with only its generated count as the reason");
}

// `style upgrade` finds the newest vX.Y.Z tag of a git dependency (numerically:
// v1.10.0 after v1.2.0; pre-releases and other tags ignored) or the one asked for.
{
  const repo = mkdtempSync(path.join(tmpdir(), "upgrade-repo-"));
  const proj = mkdtempSync(path.join(tmpdir(), "upgrade-proj-"));
  run("git", ["init", "-q"], repo);
  run("git", ["-c", "user.name=v", "-c", "user.email=v@v", "commit", "-q", "--allow-empty", "-m", "x"], repo);
  for (const t of ["v1.0.0", "v1.2.0", "v1.10.0", "v2.0.0-rc.1", "junk"]) run("git", ["tag", t], repo);
  mkdirSync(path.join(proj, ".style"));
  writeFileSync(path.join(proj, ".style/project.json"), "{}\n");
  const name = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).name;
  const upgradeTo = (from, extra) => {
    writeFileSync(path.join(proj, ".style/package.json"), JSON.stringify({ dependencies: { [name]: `git+file://${repo}#${from}` } }));
    return run("node", [path.join(ROOT, "tooling/scripts/cli.mjs"), "upgrade", ...extra, "--dry-run"], proj);
  };
  const cases = [
    ["v1.0.0", [], /v1\.0\.0 → v1\.10\.0/],
    ["v1.0.0", ["1.2.0"], /v1\.0\.0 → v1\.2\.0/],
    ["v1.10.0", [], /at v1\.10\.0, the newest release/],
  ];
  for (const [from, extra, want] of cases) {
    const r = upgradeTo(from, extra);
    if (r.status !== 0 || !want.test(r.stdout)) problems.push(`style upgrade ${extra.join(" ")} from ${from}: ${(r.stdout + r.stderr).trim()}`);
  }
  if (upgradeTo("v1.0.0", ["v9.9.9"]).status !== 2) problems.push("style upgrade: a version with no tag wasn't refused");
}

// rules/ENFORCEMENT.md is generated from the same data; a stale copy is a finding.
{
  const r = run("node", [path.join(ROOT, "tooling/scripts/enforcement.mjs"), "--check"]);
  if (r.status !== 0) problems.push((r.stderr || r.stdout).trim());
}

// 3. every mapped rule has a proof in every language it claims
// ---------- runtime rules ----------
const RUNTIME_IDS = ["BE-008", "BE-009", "BE-010", "BE-011", "BE-012", "BE-013", "BE-015", "BE-016", "BE-017", "BE-018", "BE-019", "BE-020", "BE-021", "BE-022", "BE-023", "BE-024", "BE-025"];
// Golden tests per stack: list budget, repository idempotency, endpoint
// (BE-010 to BE-013 inside), single-flight job runs, list paging, route
// coverage, owner scope, role coverage, row scope, and the three region
// contracts (tree integrity, scoped writes, natural idempotency).
const GOLDEN_MIN_TESTS = 18;
const DB_URL = "postgres://postgres:postgres@localhost:55432/postgres";
// The same database as the JVM sees it, from inside the Docker network.
const JDBC_URL = "jdbc:postgresql://styletemplate-pg:5432/postgres?user=postgres&password=postgres";
// Each stack's golden run must pass with at least `min` tests; its broken run
// must fail, and `failed` extracts the rule ids from real assertion failures
// (not from echoed source lines, which pytest prints and which also contain the ids).
// The contract tests share one database and reset it between tests, so each
// runner executes one test file / package at a time (-p 1, --test-concurrency=1).
const RUNTIME = {
  go: {
    golden: () => run("go", ["test", "-p", "1", "-count=1", "-v", "./internal/..."], path.join(ROOT, "stacks/go")),
    bad: () => run("go", ["test", "-p", "1", "-count=1", "./fixtures/runtime/..."], path.join(ROOT, "stacks/go")),
    passed: (out) => (out.match(/^--- PASS: /gm) ?? []).length,
    failed: (out) => [...out.matchAll(/^\s+\S+_test\.go:\d+: (BE-\d+):/gm)].map((m) => m[1]),
  },
  python: {
    golden: () => run("uv", ["run", "-q", "pytest", "-q", "tests"], path.join(ROOT, "stacks/python")),
    bad: () => run("uv", ["run", "-q", "pytest", "-q", "fixtures/runtime"], path.join(ROOT, "stacks/python")),
    passed: (out) => Number(out.match(/(\d+) passed/)?.[1] ?? 0),
    failed: (out) => [...out.matchAll(/^E\s+AssertionError: (BE-\d+):/gm)].map((m) => m[1]),
  },
  ts: {
    // Compiled with tsc, not a type-stripping loader: Nest's DI needs emitDecoratorMetadata.
    golden: () => tsBuildThen("dist-test/test"),
    bad: () => tsBuildThen("dist-test/fixtures/runtime"),
    passed: (out) => Number(out.match(/^ℹ pass (\d+)/m)?.[1] ?? 0),
    failed: (out) => [...out.matchAll(/AssertionError \[ERR_ASSERTION\]: (BE-\d+):/g)].map((m) => m[1]),
  },
  java: {
    golden: () => gradleTest([]),
    bad: () => gradleTest(["-PruntimeFixtures"]),
    passed: (out) => out.passed,
    failed: (out) => [...out.xml.matchAll(/<failure message="[\w.]*AssertionFailedError: (BE-\d+):/g)].map((m) => m[1]),
  },
};
// Every compiled test file in dir, so a new test or fixture needs no edit here.
function tsTests(dir) {
  const abs = path.join(ROOT, "stacks/ts", dir);
  return existsSync(abs) ? readdirSync(abs).filter((f) => f.endsWith(".test.js")).map((f) => path.join(dir, f)) : [];
}
// Builds, then lists the compiled tests. The list must come after the build: on
// a clean checkout dist-test doesn't exist yet, and `node --test` given no files
// searches the whole directory, .ts sources and fixtures included.
function tsBuildThen(dir) {
  const cwd = path.join(ROOT, "stacks/ts");
  const b = run(TS_BIN("tsc"), ["-p", "tsconfig.test.json"], cwd);
  if (b.status !== 0) return b;
  const files = tsTests(dir);
  if (files.length === 0) return { status: 1, stdout: "", stderr: `no compiled tests in stacks/ts/${dir}` };
  return run("node", ["--test", "--test-concurrency=1", ...files], cwd);
}
function gradleTest(extra) {
  const cwd = path.join(ROOT, "stacks/jvm");
  const r = run("docker", ["run", "--rm", "--network", "styletemplate-net", "-e", `STYLE_TEST_JDBC_URL=${JDBC_URL}`,
    "-v", `${ROOT}:/w`, "-v", "styletemplate-gradle:/home/gradle/.gradle", "-w", "/w/stacks/jvm", PINS["gradle-image"], "gradle", "--no-daemon", "-q", ...extra, "cleanTest", "test"]);
  // build.gradle.kts sends the broken run's reports to their own directory.
  const dir = path.join(cwd, extra.includes("-PruntimeFixtures") ? "build/test-results/runtimeFixtures" : "build/test-results/test");
  const xml = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".xml")).map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n") : "";
  const passed = [...xml.matchAll(/tests="(\d+)" skipped="\d+" failures="(\d+)" errors="(\d+)"/g)].reduce((a, m) => a + Number(m[1]) - Number(m[2]) - Number(m[3]), 0);
  return { status: r.status, stdout: { passed, xml }, stderr: r.stderr };
}
if (!skipRuntime) {
  const up = run("bash", [path.join(ROOT, "tooling/scripts/db.sh"), "up"]);
  if (up.status !== 0) problems.push(`runtime: could not start Postgres (tooling/scripts/db.sh up)\n${up.stderr.trim().slice(0, 400)}`);
  else {
    process.env.STYLE_TEST_DATABASE_URL = DB_URL;
    for (const [lang, rt] of Object.entries(RUNTIME)) {
      if (skipJvm && lang === "java") continue;
      const g = rt.golden();
      const gOut = typeof g.stdout === "string" ? g.stdout + g.stderr : g.stdout;
      if (g.status !== 0 || rt.passed(gOut) < GOLDEN_MIN_TESTS)
        problems.push(`runtime ${lang}: golden contract tests must pass (exit ${String(g.status)}, ${String(rt.passed(gOut))} passed)\n${(typeof gOut === "string" ? gOut : g.stderr).trim().slice(-600)}`);
      const b = rt.bad();
      const bOut = typeof b.stdout === "string" ? b.stdout + b.stderr : b.stdout;
      const ids = new Set(rt.failed(bOut));
      for (const id of RUNTIME_IDS) {
        if (b.status !== 0 && ids.has(id)) proven.add(`${id}|${lang}`);
        else problems.push(`${id} did not fire at runtime in ${lang}: the broken repository in fixtures/runtime passed its contract test`);
      }
    }
  }
}

// Every job entrypoint in the jobs files project.json lists must run against the
// test database: the scheduler will run exactly these commands.
if (!skipRuntime && !problems.some((p) => p.startsWith("runtime: could not start"))) {
  const jobs = loadProject().jobs.flatMap((f) => parse(readFileSync(path.join(ROOT, f), "utf8")).jobs ?? []);
  for (const job of jobs) {
    for (const [stack, entry] of Object.entries(job.entrypoints)) {
      if (skipJvm && stack === "java") continue;
      let r;
      if (stack === "java") {
        r = run("docker", ["run", "--rm", "--network", "styletemplate-net",
          "-e", `DATABASE_URL=${JDBC_URL}`,
          "-v", `${ROOT}:/w`, "-v", "styletemplate-gradle:/home/gradle/.gradle", "-w", "/w/stacks/jvm", PINS["gradle-image"],
          "sh", "-c", entry.run]);
      } else {
        if (stack === "ts") run(TS_BIN("tsc"), ["-p", "tsconfig.build.json"], path.join(ROOT, "stacks/ts"));
        r = spawnSync("bash", ["-c", entry.run], { cwd: path.join(ROOT, entry.dir), encoding: "utf8", env: { ...process.env, DATABASE_URL: DB_URL } });
      }
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      if (r.status !== 0 || !out.includes(`${job.name} done`))
        problems.push(`jobs: ${job.name}'s ${stack} entrypoint (${entry.run}) failed (exit ${String(r.status)})\n${out.trim().slice(-400)}`);
    }
  }
}

const langs = (skipJvm ? ["go", "python", "ts", "sql", "api", "jobs"] : ["go", "python", "ts", "java", "kotlin", "sql", "api", "jobs"]);
const rows = [];
for (const [id, r] of Object.entries(RULES)) {
  const cells = langs.map((lang) => {
    if (!r.native[lang]) return "—";
    if (proven.has(`${id}|${lang}`)) return "✓";
    if (!exps.some((e) => e.sty === id && e.lang === lang) && id !== "STY-001" && id !== "BE-026" && !(RUNTIME_IDS.includes(id) && lang !== "api"))
      problems.push(`${id} is mapped for ${lang} but has no \`expect: ${id}\` fixture`);
    return "✗";
  });
  rows.push(`| ${id} | ${cells.join(" | ")} | ${r.title} |`);
}

console.log(`| Rule | ${langs.join(" | ")} | |\n|---|${langs.map(() => "---").join("|")}|---|\n${rows.join("\n")}`);
if (skipJvm) console.log("\n(JVM skipped: --skip-jvm)");
if (skipRuntime) console.log("(runtime rules skipped: --skip-runtime)");
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("\nverify: every rule fires on its fixtures, golden code is clean.");
