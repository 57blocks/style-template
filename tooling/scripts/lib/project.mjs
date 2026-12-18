#!/usr/bin/env node
// The project layout the rule tooling checks: project.json (rules/ in the
// template, .style/ in a project), written by init.mjs. Every path is relative
// to the project root. Run as a script, it
// prints one field for the Makefile: `node tooling/scripts/lib/project.mjs stacks`.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configFile, lockFile, PROJECT } from "./context.mjs";

export { lockFile };

// The spec lint names the JVM stack "java"; the Makefile and project.json say "jvm".
export const LINT_STACK = { go: "go", python: "python", ts: "ts", jvm: "java" };

export function loadProject() {
  const file = configFile("project.json");
  const p = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return {
    template: p.template === true,
    stacks: p.stacks ?? [],
    sources: p.sources ?? {},
    tests: p.tests ?? {},
    testReports: p.testReports ?? {},
    spec: p.spec ?? null,
    migrations: p.migrations ?? null,
    jobs: p.jobs ?? null,
    jobsCode: p.jobsCode ?? [],
    layers: p.layers ?? {},
  };
}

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
