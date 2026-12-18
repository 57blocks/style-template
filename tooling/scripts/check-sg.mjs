#!/usr/bin/env node
// The ast-grep rules (STY-*, BE-002..BE-006) over the project's sources, reported
// through rule levels (rules/levels.json) like the other template-owned checks.
//
// A migration in its directory's migrations.lock is applied history: it can't be
// edited (BE-007), so a finding in it can't be fixed and is dropped. The fix
// is that the next migration doesn't repeat it. BE-006 is the rule this is for;
// a BE-002 finding in a locked migration is just as unfixable.
//
// Usage: node tooling/scripts/check-sg.mjs [<path> ...] [--json] [--all-rules] [--levels=<file>]
//          [--migrations=<dir> ...]   the migrations whose locks apply
//   (paths and migrations default to `sources` and `migrations` in project.json)

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseDocument } from "yaml";

import { report } from "./lib/levels.mjs";
import { abs, loadProject, lockedMigrations, sourceDirs } from "./lib/project.mjs";
import { findBin, PKG, PROJECT } from "./lib/context.mjs";

const ROOT = PROJECT.root;

const args = process.argv.slice(2);
const json = args.includes("--json");
const given = args.filter((a) => !a.startsWith("--"));
const project = loadProject();
const paths = given.length > 0 ? given : sourceDirs(project).filter((d) => existsSync(path.join(ROOT, d)));
const migArgs = args.filter((a) => a.startsWith("--migrations=")).map((a) => path.resolve(a.slice("--migrations=".length)));
const locked = lockedMigrations(migArgs.length > 0 ? migArgs : [project.migrations ?? []].flat().map((d) => abs(d)));
if (paths.length === 0) {
  console.error("check-sg: no source directories (project.json); nothing to check.");
  process.exit(0);
}

// The pinned binary: the template's own node_modules, or tooling/node_modules in a
// project that installed the tooling's dependencies there.
const bin = findBin("ast-grep");
if (!bin) {
  console.error("check-sg: ast-grep is not installed: run `npm install` (or `npm --prefix .style install`).");
  process.exit(2);
}
const r = spawnSync(bin, ["scan", "-c", sgconfig(project.layers), "--json=compact", ...paths], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
// The rules' config. A rule with metadata.layer (BE-001, BE-005: handler files)
// carries default globs; a project whose layers.<layer> in project.json says
// where its handlers are gets a copy of the rules with those globs instead.
function sgconfig(layers) {
  const config = path.join(PKG, "tooling/sgconfig.yml");
  if (!layers || Object.keys(layers).length === 0) return config;
  const dir = mkdtempSync(path.join(tmpdir(), "style-sg-"));
  cpSync(path.join(PKG, "tooling/ast-grep"), path.join(dir, "ast-grep"), { recursive: true });
  cpSync(config, path.join(dir, "sgconfig.yml"));
  const rules = path.join(dir, "ast-grep/rules");
  for (const n of readdirSync(rules)) {
    const doc = parseDocument(readFileSync(path.join(rules, n), "utf8"));
    const globs = layers[doc.getIn(["metadata", "layer"])];
    if (!globs) continue;
    doc.set("files", globs);
    writeFileSync(path.join(rules, n), doc.toString());
  }
  return path.join(dir, "sgconfig.yml");
}

if (r.status !== 0 && !r.stdout) {
  console.error(r.stderr);
  process.exit(2);
}
const findings = JSON.parse(r.stdout || "[]")
  .filter((m) => !locked.has(path.resolve(ROOT, m.file)))
  .map((m) => ({
    file: m.file,
    line: m.range.start.line + 1,
    native: `ast-grep:${m.ruleId}`,
    message: m.message,
  }));
// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json, args });
