#!/usr/bin/env node
// BE-007: an applied migration is never edited or deleted.
//
// <dir>/../<dir name>.lock (migrations.lock for migrations/) records the sha256 of every migration that has been
// recorded (committed with the change that added it). Editing or deleting one of those files is an error:
// fix forward with a new migration instead. A new file with no lock entry is
// fine while the change is in progress; `--update` (`style lock`) records it,
// and the change commits the lock with the migration. `--ci` checks that it
// did: a migration missing from its directory's lock is then a finding too.
// A directory with no lock yet is not checked, and `--update` leaves it alone:
// the project doesn't lock its migrations yet. `--start` (with --update) locks
// such a directory too: init --lock, upgrade, `style lock --migrations`.
//
// A migration is any file named like one: a version, then a name (V3__orders.sql,
// 0012_settlement_catalog_key.ts). SQL, TypeScript, JavaScript and Python
// migrations are locked alike; other files in the directory (an index.ts that
// lists the migrations) are not migrations and may change. A directory named
// like a migration holding a migration.sql (Prisma: 20260730093000_name/) is
// locked as `<dir>/migration.sql`.
//
// Usage: node tooling/scripts/check-migrations.mjs [<migrations-dir> ...] [--update [--start] | --ci] [--json]
//   (the directories default to `migrations` in project.json)

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { report } from "./lib/levels.mjs";
import { abs, loadProject, lockFile } from "./lib/project.mjs";

// The directories come from the command line, else from project.json
// (`migrations` is one directory or a list: a monorepo has one per service).
const dirArgs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const dirs = dirArgs.length > 0 ? dirArgs : [loadProject().migrations ?? []].flat().map((d) => abs(d));
const update = process.argv.includes("--update");
const ci = process.argv.includes("--ci");
const start = process.argv.includes("--start");
const json = process.argv.includes("--json");
if (dirs.length === 0) {
  console.error("check-migrations: no migrations directory (argument or project.json); nothing to check.");
  process.exit(0);
}
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const MIGRATION = /^V?\d+(__|_|-).+\.(sql|ts|js|mjs|py)$/;
const MIGRATION_DIR = /^V?\d+(__|_|-).+$/;

const findings = [];
for (const dir of dirs) {
  // Each directory has its own lock beside it.
  const lockPath = lockFile(dir);
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
  // Every migration in dir, as a path relative to it.
  const migrations = () =>
    readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => {
        if (e.isFile() && MIGRATION.test(e.name)) return [e.name];
        if (e.isDirectory() && MIGRATION_DIR.test(e.name) && existsSync(path.join(dir, e.name, "migration.sql"))) return [`${e.name}/migration.sql`];
        return [];
      })
      .sort();

  const before = findings.length;
  for (const [name, want] of Object.entries(lock)) {
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      findings.push({ file, line: 1, native: "migration-checksum", message: `BE-007: ${name} was applied and then deleted. Restore it; undo its effect with a new migration.` });
    } else if (sha(file) !== want) {
      findings.push({ file, line: 1, native: "migration-checksum", message: `BE-007: ${name} was applied and then edited. Revert the edit and make the change in a new migration.` });
    }
  }

  if (ci && existsSync(lockPath))
    for (const name of migrations().filter((m) => !(m in lock)))
      findings.push({ file: path.join(dir, name), line: 1, native: "migration-checksum", message: `BE-007: ${name} isn't in the migrations lock. Record it with \`style lock\` (make migrations-lock) and commit the lock with the migration.` });

  if (update && findings.length === before && (start || existsSync(lockPath))) {
    for (const name of migrations()) lock[name] ??= sha(path.join(dir, name));
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }
}

// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json });
