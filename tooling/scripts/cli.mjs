#!/usr/bin/env node
// style: the template's checks, run for the project (lib/context.mjs finds it).
//
//   style check                  every check below; fails if any fails
//   style sg|sql|migrations|api|jobs [args]
//                                one check: ast-grep rules, squawk on unlocked
//                                migrations, the migration lock (BE-007), the
//                                spec lint, the jobs check
//   style lock                   record what the change adds: new migrations in
//                                the directories already locked (BE-007), and
//                                the tests that ran (BE-026); commit the locks
//     --migrations               also start locking directories with no lock yet
//     --replace=<old id> --by=<new id>
//                                a recorded test was renamed, moved or merged:
//                                the new test, which ran, takes its place
//     --accept-removals          also take out tests that no longer run: a
//                                person's call, refused to agents by the hook
//     --ci                       write nothing; fail if a migration or a test
//                                that ran isn't recorded, or a locked test didn't run
//   style tests                  BE-026: the last test run against the tests lock
//   style review [--base=<ref>]  a brief for the REV-xxx review rules (rules/REVIEW.md),
//                                to hand to a reviewer with a fresh context
//   style gate <name>            a gate with bounded retries, for agents
//   style level [<ids> <level>]  list rule levels, or set them (level.mjs)
//   style init <dir> [options]   set a project up (see init.mjs)
//   style upgrade [<version>]    move to the newest (or that) release, install it,
//                                and bring the project up to it (upgrade.mjs)
//   style sync [--dry-run]       bring .style/project.json up to the project as it
//                                is now (stacks, sources, test reports, migrations,
//                                API specs), with the packages' style scripts; the
//                                installed template stays (init.mjs)
//   style hook                   the protect hook (.claude/settings.json runs it)
//   style rules [<id> ...]       one rule's text and why (rules.mjs); no id: where the rule texts are

import { spawnSync } from "node:child_process";
import path from "node:path";

import { PKG, PROJECT, strayCopy } from "./lib/context.mjs";
import { formatGrouped, linesFormat } from "./lib/format.mjs";
import { loadLevels, untilOf } from "./lib/levels.mjs";

const CHECKS = { sg: "check-sg", sql: "check-sql", migrations: "check-migrations", api: "check-api-tests", jobs: "check-jobs" };
const [cmd, ...rest] = process.argv.slice(2);
const script = (name) => path.join(PKG, "tooling/scripts", `${name}.mjs`);
const run = (name, args) => spawnSync(process.execPath, [script(name), ...args], { stdio: "inherit", env: { ...process.env, STYLE_PROJECT: PROJECT.root } }).status ?? 2;

// Only the project's own copy runs; init and upgrade may come from another,
// since they are how a project gets (or moves) its copy.
const stray = cmd === "init" || cmd === "upgrade" ? null : strayCopy();
if (stray) {
  console.error(`style: ${stray}`);
  process.exit(2);
}

let status;
if (cmd === "check" && (linesFormat(rest) || rest.includes("--json"))) {
  status = 0;
  for (const name of Object.values(CHECKS)) status = Math.max(status, run(name, rest));
} else if (cmd === "check") status = checkGrouped(); else if (CHECKS[cmd]) status = run(CHECKS[cmd], rest);
else if (cmd === "lock") status = lock(rest);
else if (cmd === "tests") status = run("check-tests", rest);
else if (cmd === "review") status = run("review", rest);
else if (cmd === "gate") status = run("gate", rest);
else if (cmd === "level") status = run("level", rest);
else if (cmd === "init") status = run("init", rest);
else if (cmd === "upgrade") status = run("upgrade", rest);
else if (cmd === "sync") status = run("init", [PROJECT.root, "--sync", ...rest]);
else if (cmd === "hook") status = run("protect-hook", rest);
else if (cmd === "rules") status = run("rules", rest); else {
  console.error("usage: style <check|sg|sql|migrations|api|jobs|lock|tests|review|gate|level|init|upgrade|sync|hook|rules> [args]");
  status = 2;
}
process.exit(status);

// Every check, its findings collected and shown once, grouped by rule. A check
// with nothing to look at (no spec, no jobs file) goes in one "Skipped" line;
// anything else a check says on stderr (a missing tool) is passed through.
function checkGrouped() {
  const findings = [];
  const skipped = [];
  let worst = 0;
  for (const name of Object.values(CHECKS)) {
    const r = spawnSync(process.execPath, [script(name), "--json", ...rest], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, STYLE_PROJECT: PROJECT.root } });
    for (const line of (r.stderr ?? "").split("\n").filter(Boolean)) {
      const m = line.match(/^check-[\w-]+: (.*?);? nothing to check\.?$/);
      if (m) skipped.push(m[1]);
      else console.error(line);
    }
    try {
      findings.push(...JSON.parse(r.stdout || "[]"));
    } catch {
      process.stdout.write(r.stdout);
    }
    if ((r.status ?? 2) > 1) worst = 2;
  }
  console.error(formatGrouped(findings, { until: untilOf(loadLevels(rest).levels), skipped }));
  return Math.max(worst, findings.some((f) => f.level !== "warn") ? 1 : 0);
}

// style lock: both locks, one command. --ci checks them instead.
function lock(args) {
  // --replace/--by are about tests only.
  const forTests = args.filter((a) => a.startsWith("--replace=") || a.startsWith("--by="));
  const pass = args.filter((a) => !["--migrations", "--accept-removals", "--ci"].includes(a) && !forTests.includes(a));
  if (args.includes("--ci")) return Math.max(run("check-migrations", ["--ci", ...pass]), run("check-tests", ["--ci", ...pass]));
  const migrations = run("check-migrations", ["--update", ...(args.includes("--migrations") ? ["--start"] : []), ...pass]);
  const tests = run("check-tests", ["--update", ...forTests, ...(args.includes("--accept-removals") ? ["--accept-removals"] : []), ...pass]);
  return Math.max(migrations, tests);
}
