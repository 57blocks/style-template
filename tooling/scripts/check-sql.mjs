#!/usr/bin/env node
// BE-006: a SQL migration is safe to apply to a live table (squawk), reported
// through rule levels (rules/levels.json).
//
// Only migrations not yet in the directory's migrations.lock are checked: a
// locked one is applied history and can't change (BE-007), so its findings are
// noise. --all checks every SQL migration.
//
// SQL written inside a TypeScript or JavaScript migration is checked too: the
// text passed to .query(), .raw() or .execute() (TypeORM's queryRunner.query,
// knex.raw, Sequelize's queryInterface.sequelize.query) is taken out, given to
// squawk, and its findings point back at the call. A builder API (Kysely,
// Knex's schema builder, Sequelize's queryInterface) is ast-grep's (BE-006-ts-*).
//
// Usage: node tooling/scripts/check-sql.mjs [<migrations-dir> ...] [--all] [--json] [--all-rules]
//   (the directories default to `migrations` in project.json)

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { report } from "./lib/levels.mjs";
import { abs, loadProject, lockFile } from "./lib/project.mjs";
import { findBin, PKG, PROJECT } from "./lib/context.mjs";

const ROOT = PROJECT.root;

const args = process.argv.slice(2);
const json = args.includes("--json");
const all = args.includes("--all");
const given = args.filter((a) => !a.startsWith("--"));
const dirs = given.length > 0 ? given.map((d) => path.resolve(d)) : [loadProject().migrations ?? []].flat().map((d) => abs(d));

const CODE = /^V?\d+(__|_|-).+\.(ts|js|mjs|cjs)$/;
const sqlFiles = [];
const codeFiles = [];
for (const dir of dirs) {
  if (!existsSync(dir)) continue;
  const lockPath = lockFile(dir);
  const locked = all || !existsSync(lockPath) ? {} : JSON.parse(readFileSync(lockPath, "utf8"));
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = e.isFile() && (e.name.endsWith(".sql") || CODE.test(e.name)) ? e.name : e.isDirectory() && existsSync(path.join(dir, e.name, "migration.sql")) ? `${e.name}/migration.sql` : null;
    if (!rel || rel in locked) continue;
    (rel.endsWith(".sql") ? sqlFiles : codeFiles).push(path.join(dir, rel));
  }
}
if (sqlFiles.length === 0 && codeFiles.length === 0) report([], { json, args });

const bin = findBin("squawk");
if (!bin) {
  console.error("check-sql: squawk is not installed: run `npm install` (or `npm --prefix .style install`).");
  process.exit(2);
}

// The SQL text of each code migration, one statement per call, in a temp .sql
// file; `lines` maps a line of that file back to the migration and line.
const lines = new Map();
const extracted = codeFiles.length > 0 ? extractSql(codeFiles) : [];
function extractSql(files) {
  const sg = findBin("ast-grep");
  const rule = (language) => `id: sql-text
language: ${language}
rule:
  kind: call_expression
  all:
    - has: { field: function, regex: "\\\\.(query|raw|execute)$" }
    - has: { field: arguments, has: { nthChild: 1, any: [{ kind: string }, { kind: template_string }] } }`;
  const r = spawnSync(sg, ["scan", "--inline-rules", `${rule("TypeScript")}\n---\n${rule("JavaScript")}`, "--json=compact", ...files], { encoding: "utf8", maxBuffer: 1 << 28 });
  const byFile = new Map();
  for (const m of JSON.parse(r.stdout || "[]")) {
    const text = literal(m.text);
    if (text === null) continue;
    const file = path.resolve(m.file);
    byFile.set(file, [...(byFile.get(file) ?? []), { line: m.range.start.line + 1, text }]);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "style-sql-"));
  return [...byFile].map(([file, calls], i) => {
    const out = path.join(dir, `${String(i)}.sql`);
    const body = [];
    for (const c of calls.sort((a, b) => a.line - b.line)) {
      const stmt = `${c.text.trim().replace(/;?$/, ";")}`;
      stmt.split("\n").forEach((_, k) => lines.set(`${out}:${String(body.length + k + 1)}`, { file, line: c.line + k }));
      body.push(...stmt.split("\n"));
    }
    writeFileSync(out, `${body.join("\n")}\n`);
    return out;
  });
}

// The first argument of a call, when it is a string or template literal; a
// template's substitutions become 0 (a value squawk needn't know).
function literal(call) {
  const m = call.match(/\(\s*(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/s);
  if (!m) return null;
  const q = m[1];
  if (q.startsWith("`")) return q.slice(1, -1).replace(/\$\{[^}]*\}/g, "0").replace(/\\(.)/g, "$1");
  try {
    return JSON.parse(q.startsWith("'") ? `"${q.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : q);
  } catch {
    return null;
  }
}

const targets = [...sqlFiles, ...extracted];
const r = targets.length > 0 ? spawnSync(bin, ["--reporter", "json", ...targets], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }) : { stdout: "[]" };
const findings = JSON.parse(r.stdout || "[]").map((d) => {
  const at = lines.get(`${path.resolve(ROOT, d.file)}:${String(d.line + 1)}`);
  return {
    file: path.relative(process.cwd(), at?.file ?? path.resolve(ROOT, d.file)),
    line: at?.line ?? d.line + 1,
    native: `squawk:${d.rule_name}`,
    message: `BE-006: ${d.message} (squawk ${d.rule_name}). Make the migration safe on a live table: see RULES.md, BE-006.`,
  };
});
// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json, args });
