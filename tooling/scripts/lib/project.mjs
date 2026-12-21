#!/usr/bin/env node
// The project layout the rule tooling checks: project.json (rules/ in the
// template, .style/ in a project), written by init.mjs. Every path is relative
// to the project root. Run as a script, it
// prints one field for the Makefile: `node tooling/scripts/lib/project.mjs stacks`.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configFile, configName, lockFile, PROJECT } from "./context.mjs";

export { lockFile };

// The spec lint names the JVM stack "java"; the Makefile and project.json say "jvm".
export const LINT_STACK = { go: "go", python: "python", ts: "ts", jvm: "java" };

// The older form of `apis`: one spec with its tests (`style upgrade` rewrites it).
const OLD_API_FIELDS = ["spec", "tests"];

export function loadProject() {
  const file = configFile("project.json");
  const p = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const old = OLD_API_FIELDS.filter((f) => f in p);
  if (old.length > 0) {
    console.error(`${configName("project.json")} has ${old.join(" and ")}, which the template now reads from \`apis\`: run \`style upgrade\`, which rewrites it.`);
    process.exit(2);
  }
  return {
    template: p.template === true,
    stacks: p.stacks ?? [],
    sources: p.sources ?? {},
    testReports: p.testReports ?? {},
    // One entry per API: its spec and the directories of its contract tests,
    // per stack ({} while it has none: the spec alone is checked).
    apis: p.apis ?? [],
    migrations: p.migrations ?? null,
    // The jobs files: a file or a list (one per service).
    jobs: [p.jobs ?? []].flat(),
    layers: p.layers ?? {},
  };
}

// `apis` from the older `spec` and `tests`, for `style upgrade`: the one spec
// (or none) with its tests.
export const apisFromOld = (p) => [p.spec ?? []].flat().map((spec) => ({ spec, tests: p.tests ?? {} }));

// Every source directory of the project's stacks (a stack may list several).
export const sourceDirs = (p) => p.stacks.flatMap((s) => [p.sources[s] ?? []].flat());

// The migration files recorded in each directory's lock, as absolute
// paths: applied history, which can't change (BE-007).
export function lockedMigrations(dirs) {
  const out = new Set();
  for (const dir of dirs) {
    const lock = lockFile(dir);
    if (!existsSync(lock)) continue;
    for (const name of Object.keys(JSON.parse(readFileSync(lock, "utf8")))) out.add(path.join(dir, name));
  }
  return out;
}

// An absolute path for a project-relative one (null stays null).
export const abs = (rel) => (rel ? path.join(PROJECT.root, rel) : null);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const p = loadProject();
  const field = process.argv[2];
  const v = field === "sources" ? sourceDirs(p) : p[field];
  console.log(Array.isArray(v) ? v.join(" ") : (v ?? ""));
}
