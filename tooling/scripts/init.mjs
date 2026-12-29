#!/usr/bin/env node
// Sets a project up with the rules in one command, like `git init`.
//
//   node <style-template>/tooling/scripts/init.mjs [<dir>] [--stack=go|python|ts|jvm]
//        [--source=<npm spec>] [--lock] [--upgrade] [--sync] [--dry-run] [--no-install]
//        [--grace-days=90] [--today=YYYY-MM-DD]
//
// Everything the rules need goes in one directory, .style/:
//
//   .style/package.json     depends on the template at a pinned version (--source:
//                           a git URL with a tag, a registry version, a tarball)
//   .style/project.json     where the project's code, spec and migrations are
//   .style/levels.json      rules turned down for now, with reason and expiry
//   .style/gate-policy.json, protected.json
//   .style/locks/           one lock per migrations directory (BE-007)
//   .style/ADOPTION.md      what init found
//
// The template's code is never copied: it is installed in .style/node_modules
// (gitignored), and `.style/node_modules/.bin/style check` runs it. Outside
// .style/, init only appends the rules section to AGENTS.md and adds the
// protect hook to .claude/settings.json: the places agents read. A CLAUDE.md
// or GEMINI.md the project has gets a line importing AGENTS.md.
//
// A new project (an empty directory, or one holding only .git, README,
// LICENSE, .gitignore) also gets one stack's example code, the example
// contracts and a Makefile: every rule at error, the example domain to replace.
//
// An existing project keeps its code, build and linters. Init detects its
// stacks and source directories, its migrations directories and its API spec,
// and measures. Migrations aren't locked (BE-007) unless --lock is given: a
// project in development may still rewrite them; it runs `style lock
// --migrations` once before its first release. Every rule stays
// at error: the report lists the rules with findings and the `style level`
// command that would defer them (--grace-days sets its --for), and the
// project decides.
//
// --sync, run by `style sync`, brings the fields of project.json that init
// detects (stacks, sources, testReports, migrations, apis) up to the project as
// it is now, and the style scripts in the package.json files with it. It
// writes nothing else: the installed template, the levels and AGENTS.md stay.
//
// --upgrade, run by `style upgrade` (upgrade.mjs) once the newer version is
// installed, keeps the project's decisions: it does what --sync does (new
// migrations directories are locked if the project locks its migrations
// already), replaces the AGENTS.md rules
// section, and re-measures: a warn level an older init wrote is removed once
// its rule has no findings, a rule failing at error is reported (never turned
// down), and a level a person wrote is never changed. It also moves a project set up by an older init (rules/,
// tooling/, style.mk, locks beside the migrations) into .style/.
//
// Init never overwrites a file it didn't create: if one is in the way it stops
// and names it.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseDocument } from "yaml";

import { PKG as TEMPLATE } from "./lib/context.mjs";
import { sortLevels } from "./lib/levels.mjs";
import { GENERATED, measure as measureAt, measuredLevels } from "./lib/measure.mjs";
import { apisFromOld, LINT_STACK } from "./lib/project.mjs";
import { globToRegExp } from "./lib/protected.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const target = path.resolve(args.find((a) => !a.startsWith("--")) ?? process.cwd());
const dryRun = args.includes("--dry-run");
// Lock the migrations present now (BE-007). Off by default: the template is
// mostly adopted by projects in development, whose migrations may still change.
const lockNow = args.includes("--lock");
const upgrade = args.includes("--upgrade");
// --sync (`style sync`): bring what init detected in project.json up to the
// project as it is now, and nothing else. The installed template stays.
const sync = args.includes("--sync");
const install = !args.includes("--no-install");
const today = opt("today", new Date().toISOString().slice(0, 10));
const graceDays = Number(opt("grace-days", "90"));
const STACK_NAMES = ["go", "python", "ts", "jvm"];
const DIR = ".style";
const PKG_JSON = JSON.parse(readFileSync(path.join(TEMPLATE, "package.json"), "utf8"));
// Where .style/package.json gets the template from: --source, else the spec
// init was run from (`npx github:<org>/style-template#vX init`: npx's own
// package.json records it), or the one the project installed it with, else this
// checkout, which works on this machine only.
const SOURCE = opt("source") ?? installedSpec() ?? `file:${TEMPLATE}`;

// A package doesn't know where it was installed from; the package.json that
// depends on it does. Look in the one whose node_modules holds this copy, then
// in the target's. A file: spec is skipped: it would only point back at a path.
function installedSpec() {
  const owners = [];
  if (path.basename(path.dirname(TEMPLATE)) === "node_modules") owners.push(path.dirname(path.dirname(TEMPLATE)));
  owners.push(target);
  for (const dir of owners) {
    const file = path.join(dir, "package.json");
    if (!existsSync(file)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const field of ["devDependencies", "dependencies", "optionalDependencies"]) {
      const spec = pkg[field]?.[PKG_JSON.name];
      if (typeof spec === "string" && !spec.startsWith("file:") && !spec.startsWith("link:")) return spec;
    }
  }
  return null;
}

if (target === TEMPLATE) fail("init: the target is the template itself; run it in another directory.");

// --- planning: every file init writes goes through here ----------------------

const writes = []; // { rel, content } or { rel, from } (a copy); merge: may replace a file
const notes = [];
const plan = (rel, content, merge = false) => writes.push({ rel, content, merge });
const planCopy = (rel, from = rel) => writes.push({ rel, from: path.join(TEMPLATE, from) });
const read = (rel) => readFileSync(path.join(TEMPLATE, rel), "utf8");
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const inTarget = (rel) => path.join(target, rel);

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

// The files under a template directory, minus caches, build output and fixtures.
const SKIP = new Set(["node_modules", ".venv", "dist", "dist-test", "build", ".gradle", ".kotlin", "__pycache__", ".pytest_cache", ".ruff_cache", ".gates"]);
function templateFiles(rel) {
  const out = [];
  const walk = (r) => {
    for (const n of readdirSync(path.join(TEMPLATE, r))) {
      if (SKIP.has(n) || n === "fixtures") continue;
      const child = path.join(r, n);
      if (statSync(path.join(TEMPLATE, child)).isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk(rel);
  return out;
}

// --- what every project gets in .style/ ----------------------------------------

const PROJECT_COMMENT = JSON.parse(read("rules/project.json")).$comment;
const LEVELS_COMMENT = JSON.parse(read("rules/levels.json")).$comment;
const STYLE_BIN = `${DIR}/node_modules/.bin/style`;
// What in .style/ defines passing: its JSON files (project, levels, policy,
// the pinned template and its lock) and the locks. The reports init and upgrade
// write there (ADOPTION.md, UPGRADE.md) are notes a person keeps up to date.
const STYLE_PROTECTED = [`${DIR}/*.json`, `${DIR}/.gitignore`, `${DIR}/locks/**`];
// CODEOWNERS for the same paths, for the note that suggests it.
const STYLE_OWNERS = `\`/${DIR}/*.json @your-org/backend-rules\`, \`/${DIR}/.gitignore @your-org/backend-rules\` and \`/${DIR}/locks/ @your-org/backend-rules\``;

const CODEOWNERS_NOTE = `Add to CODEOWNERS: ${STYLE_OWNERS} (changes to what passing means get the rules owners' review). CODEOWNERS only blocks a merge where branch protection or a ruleset requires code owner review; a private repository on GitHub's Free plan has neither, so there the protect hook is the only guard.`;

function planStyleDir(project, { gates, protectedPaths }) {
  plan(
    `${DIR}/package.json`,
    json({
      name: `${path.basename(target)}-style`,
      private: true,
      description: "The backend rules this project follows. `.style/node_modules/.bin/style upgrade` moves to the newest release.",
      dependencies: { [PKG_JSON.name]: SOURCE },
    }),
  );
  plan(`${DIR}/.gitignore`, "node_modules/\n.gates/\n");
  plan(`${DIR}/project.json`, json({ $comment: PROJECT_COMMENT, ...project }));
  plan(`${DIR}/levels.json`, json({ $comment: LEVELS_COMMENT }));
  const gp = JSON.parse(read("rules/gate-policy.json"));
  plan(`${DIR}/gate-policy.json`, json({ ...gp, gates }));
  const prot = JSON.parse(read("rules/protected.json"));
  plan(`${DIR}/protected.json`, json({ $comment: prot.$comment, paths: protectedPaths }));
  if (SOURCE.startsWith("file:")) notes.push(`${DIR}/package.json gets the template from ${SOURCE}, which only this machine has: point it at your git URL and tag (github:<org>/style-template#v${PKG_JSON.version}).`);
  notes.push(CODEOWNERS_NOTE);
}

// The rules section joins the project's AGENTS.md, or replaces the one there.
const MARK = "<!-- style-template:rules -->";
const END = "<!-- /style-template:rules -->";
// How a section written before the end marker existed ends.
const OLD_TAIL = { en: "you and why. When the gate says STOP, stop and report.\n" };
// The section's text is tooling/agents-section.md (verify keeps it under its
// size limit: it is loaded into every agent session), with __STYLE__ and __DIR__
// filled in.
const AGENTS_SECTION = {
  en: `${MARK}\n${read("tooling/agents-section.md").replaceAll("__STYLE__", STYLE_BIN).replaceAll("__DIR__", DIR)}${END}\n`,
};

function planAgents() {
  // Agents read English: only AGENTS.md gets the section.
  for (const [file, lang] of [["AGENTS.md", "en"]]) {
    const p = inTarget(file);
    if (!existsSync(p)) {
      if (lang === "en") plan(file, `# Agent instructions\n\n${AGENTS_SECTION.en}`);
      continue;
    }
    const cur = readFileSync(p, "utf8");
    const start = cur.indexOf(MARK);
    if (start < 0) {
      plan(file, `${cur.trimEnd()}\n\n${AGENTS_SECTION[lang]}`, true);
      continue;
    }
    const endMark = cur.indexOf(END, start);
    const oldTail = cur.indexOf(OLD_TAIL[lang], start);
    const end = endMark >= 0 ? endMark + END.length + 1 : oldTail >= 0 ? oldTail + OLD_TAIL[lang].length : -1;
    if (end < 0) notes.push(`${file}: couldn't find the end of the rules section; replace it by hand.`);
    else if (cur.slice(start, end) !== AGENTS_SECTION[lang]) plan(file, cur.slice(0, start) + AGENTS_SECTION[lang] + cur.slice(end), true);
  }
  planAgentImports();
}

// An agent's own instructions file (CLAUDE.md, GEMINI.md) that the project
// already has stands in front of AGENTS.md: it gets one line importing
// AGENTS.md, between markers, unless it imports it already. A Markdown link to
// AGENTS.md is not an import. Init creates none of these files: the rules stay
// in one place.
const IMPORT_MARK = "<!-- style-template:agents -->";
const IMPORT_END = "<!-- /style-template:agents -->";
const AGENT_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "GEMINI.md"];
function planAgentImports() {
  for (const file of AGENT_FILES) {
    const p = inTarget(file);
    if (!existsSync(p)) continue;
    const cur = readFileSync(p, "utf8");
    // The import path is relative to the file that holds it.
    const ref = path.posix.relative(path.posix.dirname(file), "AGENTS.md");
    const imported = new RegExp(`(^|\\s)@(\\./)?${ref.replace(/[.\/]/g, "\\$&")}(\\s|$)`, "m");
    if (imported.test(cur)) continue;
    const head = cur.trim() ? `${cur.trimEnd()}\n\n` : "";
    plan(file, `${head}${IMPORT_MARK}\n@${ref}\n${IMPORT_END}\n`, true);
  }
}

// The protect hook joins .claude/settings.json; an older hook's command is updated.
const HOOK_COMMAND = `node "$CLAUDE_PROJECT_DIR/${DIR}/node_modules/${PKG_JSON.name}/tooling/scripts/protect-hook.mjs"`;
const AGENTS_HOOK = `node "$CLAUDE_PROJECT_DIR/${DIR}/node_modules/${PKG_JSON.name}/tooling/scripts/agents-hook.mjs"`;
// Short commands in the project's own package.json, when it has one: npm run puts
// only the root node_modules/.bin on PATH, so the scripts name the full path once.
// They are the template's own: one of the same name is replaced.
const SCRIPTS = { style: STYLE_BIN, "style:check": `${STYLE_BIN} check`, "style:lock": `${STYLE_BIN} lock`, "style:install": `npm --prefix ${DIR} ci` };
let scripted = false;
function planScripts(found = null) {
  const p = inTarget("package.json");
  if (!existsSync(p)) return;
  const text = readFileSync(p, "utf8");
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return notes.push("package.json doesn't parse, so the style scripts weren't added to it.");
  }
  scripted = true;
  pkg.scripts ??= {};
  let changed = false;
  // style:test runs the tests so that they write their reports, and leaves the
  // project's own test script as it is (other tools and people run that). In
  // a workspace each package that runs tests gets its own, which the root's runs.
  const tests = found ? styleTestScripts(found, reportsTarget()) : {};
  for (const [dir, command] of Object.entries(tests)) if (dir) addPackageScript(dir, command);
  const scripts = tests[""] ? { ...SCRIPTS, "style:test": tests[""] } : SCRIPTS;
  // The style scripts are the template's own: init and upgrade keep them current.
  for (const [name, command] of Object.entries(scripts)) {
    if (pkg.scripts[name] !== command) {
      pkg.scripts[name] = command;
      changed = true;
    }
  }
  // A root dependency on the template only bootstraps init: once .style/ holds
  // the project's copy, it is a second version, which npx/pnpm exec would run.
  const field = ["dependencies", "devDependencies", "optionalDependencies"].find((f) => pkg[f]?.[PKG_JSON.name]);
  if (field)
    notes.push(`package.json still has ${PKG_JSON.name} in ${field} (${String(pkg[field][PKG_JSON.name])}). ${DIR}/ holds the project's copy now; the other one is a second version that \`npx style\` or \`pnpm exec style\` would run, and the style command refuses it. Remove it: \`${removeCommand(PKG_JSON.name)}\`.`);
  // Keep the file's own indentation and final newline.
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? 2;
  if (changed) plan("package.json", `${JSON.stringify(pkg, null, indent)}${text.endsWith("\n") ? "\n" : ""}`, true);
}
// testReports.ts as the project has it, else where init puts it.
function reportsTarget() {
  try {
    return JSON.parse(readFileSync(inTarget(`${DIR}/project.json`), "utf8")).testReports?.ts ?? `${DIR}/.gates/reports/ts`;
  } catch {
    return `${DIR}/.gates/reports/ts`;
  }
}

// A workspace package's style:test, added to its package.json or brought up
// to date (the script is the template's own).
function addPackageScript(dir, command) {
  const rel = `${dir}/package.json`;
  const text = readFileSync(inTarget(rel), "utf8");
  const pkg = JSON.parse(text);
  pkg.scripts ??= {};
  if (pkg.scripts["style:test"] === command) return;
  pkg.scripts["style:test"] = command;
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? 2;
  plan(rel, `${JSON.stringify(pkg, null, indent)}${text.endsWith("\n") ? "\n" : ""}`, true);
}

// The project's own package manager, by its lock file.
function packageManager() {
  if (existsSync(inTarget("pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(inTarget("yarn.lock"))) return "yarn";
  if (existsSync(inTarget("bun.lockb")) || existsSync(inTarget("bun.lock"))) return "bun";
  return "npm";
}
// How the project's own package manager removes a root dependency.
function removeCommand(name) {
  return {
    pnpm: `pnpm remove ${existsSync(inTarget("pnpm-workspace.yaml")) ? "-w " : ""}${name}`,
    yarn: `yarn remove ${name}`,
    bun: `bun remove ${name}`,
    npm: `npm uninstall ${name}`,
  }[packageManager()];
}
// What to type: the package.json scripts, the way the project's package manager
// runs them, when the project has them; else the binary.
function cmd() {
  if (!scripted) return { install: `npm --prefix ${DIR} ci`, check: `${STYLE_BIN} check`, lock: `${STYLE_BIN} lock`, lockWith: (flag) => `${STYLE_BIN} lock ${flag}`, run: STYLE_BIN };
  const pm = packageManager();
  const script = { npm: "npm run", pnpm: "pnpm", yarn: "yarn", bun: "bun run" }[pm];
  const run = pm === "npm" ? "npm run style --" : `${script} style`;
  // npm passes flags to a script only after `--`; pnpm, yarn and bun pass them as they are.
  const lockWith = (flag) => (pm === "npm" ? `npm run style:lock -- ${flag}` : `${script} style:lock ${flag}`);
  return { install: `${script} style:install`, check: `${script} style:check`, lock: `${script} style:lock`, test: `${script} style:test`, lockWith, run };
}

function planHook() {
  const p = inTarget(".claude/settings.json");
  const settings = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
  const before = JSON.stringify(settings);
  settings.hooks ??= {};
  settings.hooks.PreToolUse ??= [];
  let found = false;
  for (const entry of settings.hooks.PreToolUse)
    for (const h of entry.hooks ?? [])
      if (String(h.command).includes("protect-hook.mjs")) {
        h.command = HOOK_COMMAND;
        found = true;
      }
  if (!found) settings.hooks.PreToolUse.push({ matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", hooks: [{ type: "command", command: HOOK_COMMAND }] });
  // The rules again after a compaction, and for every subagent (agents-hook.mjs).
  for (const [event, entry] of [
    ["SessionStart", { matcher: "compact", hooks: [{ type: "command", command: AGENTS_HOOK }] }],
    ["SubagentStart", { hooks: [{ type: "command", command: `${AGENTS_HOOK} --subagent` }] }],
  ]) {
    settings.hooks[event] ??= [];
    const ours = settings.hooks[event].flatMap((e) => e.hooks ?? []).find((h) => String(h.command).includes("agents-hook.mjs"));
    if (ours) ours.command = entry.hooks[0].command;
    else settings.hooks[event].push(entry);
  }
  if (JSON.stringify(settings) !== before) plan(".claude/settings.json", json(settings), true);
  // A hook in an ignored file protects only this machine.
  if (spawnSync("git", ["check-ignore", "-q", ".claude/settings.json"], { cwd: target }).status === 0)
    notes.push("The project's .gitignore ignores .claude/settings.json, so the protect hook reaches no one else: stop ignoring that file, or the protected files are guarded by CODEOWNERS alone.");
}

// The review skill (REV-xxx rules): the template's copy, kept up to date on every run.
const SKILL_PATH = ".claude/skills/style-review/SKILL.md";
function planSkill() {
  const want = read(SKILL_PATH);
  const p = inTarget(SKILL_PATH);
  if (!existsSync(p) || readFileSync(p, "utf8") !== want) plan(SKILL_PATH, want, existsSync(p));
}

// --- a new project ------------------------------------------------------------

async function planNew() {
  let stack = opt("stack");
  if (!stack && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    stack = (await rl.question(`Stack (${STACK_NAMES.join(", ")}): `)).trim();
    rl.close();
  }
  if (!STACK_NAMES.includes(stack)) fail(`init: a new project needs --stack=<${STACK_NAMES.join("|")}>`);
  const others = STACK_NAMES.filter((s) => s !== stack);
  const tp = JSON.parse(read("rules/project.json"));

  // The project's own files: the example code, contracts and a Makefile.
  for (const f of templateFiles(`stacks/${stack}`)) planCopy(f);
  for (const f of templateFiles("contracts").filter((f) => f !== "contracts/deploy/jobs.yaml" && !f.endsWith(".lock"))) planCopy(f);
  if (existsSync(path.join(TEMPLATE, ".gitignore")) && !existsSync(inTarget(".gitignore"))) planCopy(".gitignore");
  if (stack === "ts") plan("package.json", json({ name: path.basename(target), private: true, type: "module", workspaces: ["stacks/ts"] }));
  plan("Makefile", skeletonMakefile(stack));
  const jobs = parseDocument(read("contracts/deploy/jobs.yaml"));
  for (const job of jobs.get("jobs").items) for (const o of others) job.get("entrypoints").delete(LINT_STACK[o]);
  plan("contracts/deploy/jobs.yaml", jobs.toString({ lineWidth: 0 }));

  // What defines passing: .style/, this stack's lint configs and contract helpers.
  const stackProtected = JSON.parse(read("rules/protected.json")).paths.filter((p) => p.startsWith(`stacks/${stack}/`));
  planStyleDir(
    {
      kind: "skeleton",
      stacks: [stack],
      sources: { [stack]: tp.sources[stack] },
      // The same reports as the template's, under .style/.gates/ (gitignored); Gradle keeps its own.
      testReports: { [stack]: tp.testReports[stack].replace(/^\.gates\//, `${DIR}/.gates/`) },
      apis: tp.apis.map((a) => ({ spec: a.spec, tests: { [stack]: a.tests[stack] } })),
      migrations: tp.migrations,
      jobs: tp.jobs,
    },
    { gates: { check: "make check", "test-db": "make test-db" }, protectedPaths: [...STYLE_PROTECTED, "Makefile", ".claude/settings.json", SKILL_PATH, ...stackProtected] },
  );
  planAgents();
  planHook();
  planSkill();
  planScripts();
}

// The template's targets for one stack, calling the installed template for the rest.
// The variables a stack's fmt, check and test-db recipes use.
const SKELETON_VARS = new Set(["TOOLCHAIN", "pin", "RUFF_VERSION", "IMPORT_LINTER", "GRADLE_IMAGE", "GOLANGCI_LINT", "RUFF", "DOCKER_GRADLE", "GRADLE", "DB_URL", "DB_LOGIN", "JDBC_URL"]);

function skeletonMakefile(stack) {
  const mk = read("Makefile");
  const block = (name) => mk.match(new RegExp(`^${name}:\\n((?:\\t.*\\n)+)`, "m"))?.[1] ?? "";
  // The template's tool and database variables, each with its continuation
  // lines; the versions come from the toolchain.json of the installed template.
  const defs = mk.match(/^[A-Za-z_]+ *[?:]?=(?:[^\n]*\\\n)*[^\n]*/gm) ?? [];
  const header = defs
    .filter((d) => SKELETON_VARS.has(d.split(/[ ?:=]/)[0]))
    .map((d) => (d.startsWith("TOOLCHAIN") ? "TOOLCHAIN     ?= $(STYLE_PKG)/rules/toolchain.json" : d));
  return `# Made by style-template's init. The stack's own targets, and the
# template's checks through ${STYLE_BIN}
# (installed by \`npm --prefix ${DIR} ci\`).
STYLE_PKG      = $(CURDIR)/${DIR}/node_modules/${PKG_JSON.name}
${header.join("\n")}
STYLE          = ${STYLE_BIN}
DB             = STYLE_PROJECT=$(CURDIR) $(STYLE_PKG)/tooling/scripts/db.sh
# Test reports for BE-026 (\`$(STYLE) tests\` compares them with
# ${DIR}/locks/tests.lock).
REPORTS        = $(CURDIR)/${DIR}/.gates/reports
GO_TEST_TEXT   = node $(STYLE_PKG)/tooling/scripts/go-test-text.mjs

.PHONY: fmt check test-db db-up db-down gate-check gate-test-db lock

fmt:
${block(`fmt-${stack}`)}check:
${block(`check-${stack}`)}\t$(STYLE) check
db-up:
\t$(DB) up
db-down:
\t$(DB) down
test-db: db-up
${block(`test-db-${stack}`)}\t$(STYLE) tests
# What an agent runs: the same checks with bounded retries
# (${DIR}/gate-policy.json).
gate-check:
\t$(STYLE) gate check
gate-test-db:
\t$(STYLE) gate test-db

# Record what a change adds, and commit the locks with it: its migrations
# (BE-007) and, after running them, its tests (BE-026). Adds only: a test
# renamed, moved or merged is recorded with \`$(STYLE) lock --replace=<old id>
# --by=<new id>\`, and one that goes with nothing in its place is a person's
# call (\`$(STYLE) lock --accept-removals\`).
lock:
\t$(STYLE) lock
`;
}

// --- an existing project ------------------------------------------------------

function planExisting() {
  const found = detect(target);
  if (found.stacks.length === 0) {
    const js = found.files.some((f) => path.basename(f) === "package.json");
    fail(
      `init: found no Go, Python, TypeScript or JVM project in ${target}. It looks for go.mod, pyproject.toml / setup.py / requirements.txt, tsconfig.json, and build.gradle(.kts) / pom.xml.` +
        (js ? "\nThere is a package.json but no tsconfig.json: plain JavaScript isn't covered, since the Node rules are written for TypeScript. Set up the TypeScript services only; JavaScript ones go unchecked." : ""),
    );
  }
  globalThis.found = found;
  // Handler-scoped rules (BE-001, BE-005) check nothing in a project whose
  // handlers match none of their default globs: say so rather than pass quietly.
  if (found.stacks.includes("ts")) {
    const rule = parseDocument(read("tooling/ast-grep/rules/be-001-ts.yml")).toJS();
    const res = rule.files.map(globToRegExp);
    if (!found.files.some((f) => /\.ts$/.test(f) && res.some((re) => re.test(f))))
      notes.push(`No file matches the handler globs of BE-001 and BE-005 (${rule.files.join(", ")}), so they check nothing here: list your handler files in layers.handlers in ${DIR}/project.json.`);
  }
  planStyleDir(
    { kind: "existing", stacks: found.stacks, sources: found.sources, testReports: testReportsFor(found).paths, apis: found.apis, migrations: found.migrations, jobs: null },
    { gates: { check: `${STYLE_BIN} check` }, protectedPaths: [...STYLE_PROTECTED, ".claude/settings.json", SKILL_PATH] },
  );
  planAgents();
  planHook();
  planSkill();
  planScripts(found);
}

// BE-026 in a project with its own test commands: where each stack's report
// goes (testReports in project.json), and how to make its test run write it,
// for ADOPTION.md. TypeScript's go into the style:test scripts init adds.
// JVM builds already write JUnit XML (Gradle and Maven alike), per module.
// TypeScript gets a directory: a monorepo's packages each run their own tests,
// often with different runners, so each writes its own file there.
function testReportsFor(found, configured = {}) {
  const reports = `${DIR}/.gates/reports`;
  const paths = {};
  const how = [];
  for (const stack of found.stacks) {
    if (stack === "go") {
      paths.go = configured.go ?? `${reports}/go.jsonl`;
      how.push(`Go: \`go test -json ./... > ${paths.go}\` (the plain output stays readable with \`node ${DIR}/node_modules/${PKG_JSON.name}/tooling/scripts/go-test-text.mjs ${paths.go}\`)`);
    } else if (stack === "python") {
      paths.python = configured.python ?? `${reports}/python.xml`;
      how.push(`Python: run the tests with \`pytest --junitxml=${paths.python}\` (the flag, not the project's pytest configuration). pytest runs unittest tests as they are, so a unittest suite runs that way too`);
    } else if (stack === "ts") {
      paths.ts = configured.ts ?? `${reports}/ts`;
      how.push(...tsReportHow(found, paths.ts, `${reports}/ts`));
    } else if (stack === "jvm") {
      const builds = found.files.filter((f) => /(^|\/)(build\.gradle(\.kts)?|pom\.xml)$/.test(f));
      paths.jvm = configured.jvm ?? [...new Set(builds.map((f) => `${path.dirname(f).replace(/^\.$/, "") ? `${path.dirname(f)}/` : ""}${f.endsWith("pom.xml") ? "target/surefire-reports" : "build/test-results/test"}`))].sort();
      how.push("JVM: nothing to add: Gradle and Maven already write JUnit XML (`build/test-results/test`, `target/surefire-reports`), and testReports lists every module's.");
    }
  }
  return { paths, how };
}

// The TypeScript packages that run tests, each with its runner: the one its
// test script names, else the one it depends on. A workspace root whose test
// script only runs the packages' (turbo, nx, pnpm -r…) is left out.
function tsTestPackages(files) {
  const pkgs = files
    .filter((f) => path.basename(f) === "package.json")
    .map((f) => {
      try {
        return { dir: path.dirname(f).replace(/^\.$/, ""), pkg: JSON.parse(readFileSync(inTarget(f), "utf8")) };
      } catch {
        return null;
      }
    })
    .filter((p) => p && typeof p.pkg.scripts?.test === "string" && !/no test specified/.test(p.pkg.scripts.test));
  const rootDeps = pkgs.find((p) => p.dir === "")?.pkg ?? {};
  return pkgs
    .filter((p) => p.dir !== "" || pkgs.length === 1)
    .map(({ dir, pkg }) => {
      const script = pkg.scripts.test;
      const deps = Object.keys({ ...rootDeps.dependencies, ...rootDeps.devDependencies, ...pkg.dependencies, ...pkg.devDependencies });
      const named = [
        ["vitest", /\bvitest\b/],
        ["jest", /\bjest\b/],
        ["mocha", /\bmocha\b/],
        ["bun", /\bbun\s+test\b/],
        ["node", /\bnode\b[^&|;]*--test\b/],
        ["script", /\b(tsx|ts-node|node)\b/],
      ].find(([, re]) => re.test(script));
      const runner = named?.[0] ?? ["vitest", "jest", "mocha"].find((r) => deps.includes(r)) ?? "unknown";
      return { dir, script, runner, reports: reportingConfig(files, dir, runner, script, pkg) };
    })
    .sort((x, y) => x.dir.localeCompare(y.dir));
}

// Where a package already writes a JUnit report: its runner's config file (or
// package.json's "jest" field, or the test script) names a JUnit reporter.
// Null when nothing does, and ADOPTION.md then says what to add.
function reportingConfig(files, dir, runner, script, pkg) {
  const names = { jest: /^jest\.config\.(c|m)?(j|t)s$/, vitest: /^(vitest|vite)\.config\.(c|m)?(j|t)s$/ }[runner];
  if (runner === "node") return /junit/.test(script) ? "package.json" : null;
  if (!names) return null;
  if (runner === "jest" && /junit/i.test(JSON.stringify(pkg.jest ?? ""))) return "package.json";
  const config = files.find((f) => path.dirname(f).replace(/^\.$/, "") === dir && names.test(path.basename(f)) && /junit/i.test(readFileSync(inTarget(f), "utf8")));
  return config ? path.basename(config) : null;
}

// One line per package: what its runner needs to write its report. `target` is
// testReports.ts: a directory (one file per package) or, in a project an older
// init set up, one file.
function tsReportHow(found, target, dirDefault) {
  const pkgs = tsTestPackages(found.files);
  const single = target.endsWith(".xml");
  if (pkgs.length === 0) return [`TypeScript: no package has a test script. Give each test run a report in \`${single ? target : `${target}/<package>.xml`}\` (the runners' flags: ${DIR}/node_modules/${PKG_JSON.name}/docs/GUIDE.md, section 13).`];
  if (single && pkgs.length > 1)
    return [`TypeScript: ${String(pkgs.length)} packages run tests, and one report file (\`${target}\`) can't hold them all: set \`testReports.ts\` in ${DIR}/project.json to \`${dirDefault}\`, then give each package its own file there:${perPackage(pkgs, dirDefault)}`];
  return [`TypeScript, per package (\`testReports.ts\` is \`${target}\`):${perPackage(pkgs, target)}`];
}

// node --test's reporters: the usual output on stdout, and JUnit XML to the file.
const NODE_REPORTERS = (file) => `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${file}`;

// A package's node --test script with the reporters added after `--test`, and
// the report's directory created first.
function nodeTestScript(script, file) {
  return `mkdir -p ${path.posix.dirname(file)} && ${script.replace(/\bnode\b([^&|;]*?)--test\b/, (m) => `${m} ${NODE_REPORTERS(file)}`)}`;
}

// The test script with `args` added to the command that runs the runner (the
// part of a chain that names it) and `env` set for that command alone. Null
// when no part names it (a script that calls another script).
function withRunner(script, runner, args, env = "") {
  const parts = script.split(/(\s*(?:&&|\|\||;|\|)\s*)/);
  const i = parts.findIndex((p, n) => n % 2 === 0 && runner.test(p));
  if (i === -1) return null;
  parts[i] = `${env}${parts[i].trimEnd()} ${args}`;
  return parts.join("");
}

// A package's style:test: its test script, run so that it writes JUnit XML to
// `file` (relative to the package). The project's runner configuration stays
// as it is: the reporters go on the command line, the template's own
// (in .style/) where the runner's would name no file. Null when the runner
// can't be given one.
function reportScript({ dir, script, runner, reports }, file) {
  if (reports) return script;
  const up = dir ? path.relative(dir, "").split(path.sep).join("/") : ".";
  const reporters = `${up === "." ? "./" : `${up}/`}${DIR}/node_modules/${PKG_JSON.name}/tooling/reporters`;
  const env = `STYLE_JUNIT_FILE=${file} `;
  switch (runner) {
    case "node":
      return nodeTestScript(script, file);
    case "vitest": {
      // Plain `vitest` watches in a terminal: run once.
      const once = /\bvitest\s+run\b|--run\b/.test(script) ? script : script.replace(/\bvitest\b/, "vitest run");
      return withRunner(once, /\bvitest\b/, `--reporter=default --reporter=${reporters}/vitest-junit.mjs`, env);
    }
    case "jest":
      return withRunner(script, /\bjest\b/, `--reporters=default --reporters=${reporters}/jest-junit.cjs`, env);
    case "mocha":
      return withRunner(script, /\bmocha\b/, `--reporter ${reporters}/mocha-junit.cjs`, env);
    case "bun": {
      // Bun names files relative to where it runs: only from the root are
      // they the project's paths.
      const run = dir ? null : withRunner(script, /\bbun\s+test\b/, `--reporter=junit --reporter-outfile=${file}`);
      return run && `mkdir -p ${path.posix.dirname(file)} && ${run}`;
    }
    default:
      return null;
  }
}

// How the report tells a person to run the tests so they write their reports.
function runTests(found) {
  return cmd().test && found.stacks.includes("ts") && styleTestScript(found) ? `\`${cmd().test}\` (the tests, writing their reports)` : "the tests";
}

// Where a package's report goes, from its directory: one file per package in
// testReports.ts's directory (or the one file an older init set up).
function reportFile(dir, target) {
  const file = target.endsWith(".xml") ? target : `${target}/${dir ? dir.replaceAll("/", "-") : "root"}.xml`;
  const up = dir ? path.relative(dir, "").split(path.sep).join("/") : ".";
  return up === "." ? file : `${up}/${file}`;
}

// The style:test scripts init adds: the root's, and in a workspace each
// package's, which the root's runs. { "": rootScript, "<dir>": script }; empty
// when there is nothing to run.
function styleTestScripts(found, target = `${DIR}/.gates/reports/ts`) {
  if (!found.stacks.includes("ts")) return {};
  const pkgs = tsTestPackages(found.files);
  if (pkgs.length === 0) return {};
  if (pkgs.length === 1 && pkgs[0].dir === "") {
    const root = reportScript(pkgs[0], reportFile("", target));
    return root ? { "": root } : {};
  }
  const out = {};
  for (const p of pkgs) {
    const s = reportScript(p, reportFile(p.dir, target));
    if (s) out[p.dir] = s;
  }
  if (Object.keys(out).length === 0) return {};
  out[""] = {
    npm: "npm run style:test --workspaces --if-present",
    pnpm: "pnpm -r --if-present style:test",
    yarn: "yarn workspaces foreach -A run style:test",
    bun: "bun run --filter '*' style:test",
  }[packageManager()];
  return out;
}

// The root package.json's style:test, or null.
function styleTestScript(found) {
  return styleTestScripts(found)[""] ?? null;
}

// The nested list of tsReportHow: one item per package.
function perPackage(pkgs, target) {
  const lines = pkgs.map((p) => {
    const { dir, script, runner, reports } = p;
    const fromPkg = reportFile(dir, target);
    const where = `\`${dir || "."}\``;
    const added = reportScript(p, fromPkg);
    if (reports) return `${where}: writes its report already (\`${reports}\`); check that it goes ${target.endsWith(".xml") ? `to \`${fromPkg}\`` : `into \`${path.posix.dirname(fromPkg)}/\``}. Its \`style:test\` runs \`${script}\` as it is`;
    if (added) return `${where} (${RUNNER_NAMES[runner]}): init added the \`style:test\` script, \`${added}\`, which runs the tests as \`test\` does and writes the report; \`test\` and the ${RUNNER_NAMES[runner]} configuration stay as they are`;
    return {
      bun: `${where} (bun test): Bun names test files relative to where it runs, so a package's run can't name them as the project does. Run the tests from the root instead (\`bun test\` finds every package's), and give the root's \`style:test\`: \`mkdir -p ${path.posix.dirname(reportFile("", target))} && bun test --reporter=junit --reporter-outfile=${reportFile("", target)}\``,
      script: `${where}: plain scripts (\`${script}\`) leave no report. Move its tests to node:test and run them with \`mkdir -p ${path.posix.dirname(fromPkg)} && node --test ${NODE_REPORTERS(fromPkg)} <test files>\``,
    }[runner] ?? `${where}: its test script (\`${script}\`) doesn't run a runner init knows (node --test, Vitest, Jest, Mocha, bun test) itself; add a \`style:test\` script that runs its tests and writes JUnit XML to \`${fromPkg}\``;
  });
  return lines.map((l) => `\n     - ${l}`).join("");
}

const RUNNER_NAMES = { node: "node --test", vitest: "Vitest", jest: "Jest", mocha: "Mocha", bun: "bun test" };

const NATIVE_CONFIGS = {
  go: ["stacks/go/.golangci.yml"],
  python: ["stacks/python/pyproject.toml"],
  ts: ["stacks/ts/eslint.config.mjs", "stacks/ts/.prettierrc.json", "stacks/ts/tsconfig.json"],
  jvm: ["stacks/jvm/build.gradle.kts"],
};

// A path segment that marks test code: a tsconfig, pyproject or migrations
// directory under one serves the tests, not the service.
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e|fixtures|testdata)(\/|$)/;

// What the project has: its stacks and their source directories, its
// migrations directories, its API spec. Directories are relative to the target.
function detect(root) {
  const SKIP_DIRS = new Set([...SKIP, "vendor", "venv", "target", "coverage", ".next", "out"]);
  const files = [];
  const walk = (rel, depth) => {
    if (depth > 6) return;
    for (const n of readdirSync(path.join(root, rel))) {
      if (SKIP_DIRS.has(n) || n.startsWith(".")) continue;
      const child = rel ? `${rel}/${n}` : n;
      const st = statSync(path.join(root, child));
      if (st.isDirectory()) walk(child, depth + 1);
      else files.push(child);
    }
  };
  walk("", 0);
  const dirOf = (f) => path.dirname(f).replace(/^\.$/, "");
  const srcOf = (d) => (existsSync(path.join(root, d, "src")) ? (d ? `${d}/src` : "src") : d || ".");
  const MARKERS = {
    go: (f) => path.basename(f) === "go.mod",
    // A requirements.txt or setup.py marks a Python project without pyproject.toml.
    python: (f) =>
      path.basename(f) === "pyproject.toml" ||
      (["setup.py", "requirements.txt"].includes(path.basename(f)) && files.some((x) => x.endsWith(".py") && x.startsWith(dirOf(f) ? `${dirOf(f)}/` : "") && path.basename(x) !== "setup.py")),
    ts: (f) => path.basename(f) === "tsconfig.json",
    jvm: (f) => /^(build\.gradle(\.kts)?|pom\.xml)$/.test(path.basename(f)),
  };
  const stacks = [];
  const sources = {};
  for (const s of STACK_NAMES) {
    // A test project's own tsconfig or pyproject doesn't make it a source directory.
    let dirs = files.filter(MARKERS[s]).map(dirOf).filter((d) => !TEST_PATH.test(d));
    // A monorepo root with no src/ of its own: its packages are the sources.
    dirs = dirs.filter((d) => !(dirs.some((o) => o !== d && (d === "" || o.startsWith(`${d}/`))) && !existsSync(path.join(root, d, "src"))));
    const srcs = [...new Set(dirs.map(srcOf))].sort();
    if (srcs.length === 0) continue;
    stacks.push(s);
    sources[s] = srcs.length === 1 ? srcs[0] : srcs;
  }

  // Migrations: every directory holding migration-named files under a path with a
  // `migrations` or `migration` segment (migrations/, migrations/<database>/ for a
  // service with several databases, TypeORM's migration/), or with Drizzle's
  // meta/_journal.json beside them (drizzle/). Prisma's are
  // <dir>/<version>_<name>/migration.sql. SQL under a test path (test/migrations,
  // src/test/resources/db/migration, testdata/) sets up tests and isn't applied
  // history: it is left out, and a project that wants one listed adds it by hand.
  const MIG = /^(V\d+__.+|\d+[_-].+)\.(sql|ts|js|mjs|py)$/;
  // golang-migrate's pairs (0001_init.up.sql) are migrations wherever they are;
  // Alembic's revisions (ab12cd34_init.py) are, under alembic/versions/.
  const GOMIGRATE = /^\d+_.+\.(up|down)\.sql$/;
  const ALEMBIC = /^[0-9a-f]{6,}_.+\.py$/;
  const counts = new Map();
  for (const f of files) {
    if (TEST_PATH.test(path.dirname(f))) continue;
    const parts = f.split("/");
    const name = parts.at(-1);
    let dir = null;
    if (GOMIGRATE.test(name) || (ALEMBIC.test(name) && parts.at(-2) === "versions" && parts.includes("alembic"))) {
      const d = parts.slice(0, -1).join("/");
      counts.set(d, (counts.get(d) ?? 0) + 1);
      continue;
    }
    if (MIG.test(name)) dir = parts.slice(0, -1);
    else if (name === "migration.sql" && /^\d+_/.test(parts.at(-2) ?? "")) dir = parts.slice(0, -2);
    const isMigDir = (d) => d.includes("migrations") || d.includes("migration") || existsSync(path.join(root, ...d, "meta/_journal.json"));
    if (dir && isMigDir(dir)) counts.set(dir.join("/"), (counts.get(dir.join("/")) ?? 0) + 1);
  }
  const migDirs = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));

  const specs = files.filter((f) => /(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/i.test(f) && !f.includes("fixtures/"));

  const migrations = migDirs.length === 0 ? null : migDirs.length === 1 ? migDirs[0][0] : migDirs.map(([d]) => d);
  return { files, stacks, sources, migrations, migrationCount: migDirs.reduce((n, [, c]) => n + c, 0), apis: specs.map((spec) => ({ spec, tests: {} })), specHelp: specs.length ? [] : specHelp(root, files) };
}

// No spec file: how each service could write one, from the framework it uses.
// Where the code already builds a spec (Nest's SwaggerModule), say which file
// and which route serves it. Returns [{ dir, en }].
function specHelp(root, files) {
  const text = (f) => {
    try {
      return readFileSync(path.join(root, f), "utf8");
    } catch {
      return "";
    }
  };
  const dirOf = (f) => path.dirname(f).replace(/^\.$/, "") || ".";
  const out = [];
  for (const f of files.filter((x) => path.basename(x) === "package.json")) {
    let pkg;
    try {
      pkg = JSON.parse(text(f));
    } catch {
      continue;
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const dir = dirOf(f);
    const inDir = (x) => dir === "." || x.startsWith(`${dir}/`);
    if (deps["@nestjs/swagger"]) {
      const file = files.find((x) => inDir(x) && /\.ts$/.test(x) && text(x).includes("SwaggerModule.createDocument"));
      const src = file ? text(file) : "";
      const route = src.match(/jsonDocumentUrl:\s*['"`]([^'"`]+)/)?.[1] ?? (src.match(/SwaggerModule\.setup\(\s*['"`]([^'"`]+)/)?.[1] ?? "api") + "-json";
      out.push(
        file
          ? {
              dir,
              en: `${file} already builds a spec (SwaggerModule.createDocument). Write it to a file: a script that creates the app and writes SwaggerModule.createDocument(app, config) as JSON, or save GET /${route.replace(/^\//, "")} from a running server.`,
            }
          : { dir, en: "has @nestjs/swagger: build the document with DocumentBuilder and SwaggerModule.createDocument(app, config), and write it as JSON." },
      );
    } else if (deps["@nestjs/core"])
      out.push({ dir, en: "NestJS: add @nestjs/swagger, build the document with SwaggerModule.createDocument(app, config) and write it as JSON." });
    else if (deps.fastify)
      out.push(
        deps["@fastify/swagger"]
          ? { dir, en: "Fastify with @fastify/swagger: after await app.ready(), write app.swagger() as JSON." }
          : { dir, en: "Fastify: register @fastify/swagger (route schemas become the spec), then write app.swagger() after await app.ready()." },
      );
    else if (deps.express)
      out.push({ dir, en: "Express routes carry no schema: write openapi.yaml by hand, or declare the routes with @asteasolutions/zod-to-openapi and generate it." });
  }
  for (const f of files) {
    const base = path.basename(f);
    const dir = dirOf(f);
    if (["pyproject.toml", "requirements.txt", "setup.py"].includes(base) && /fastapi/i.test(text(f)))
      out.push({ dir, en: 'FastAPI: python -c "import json; from <module> import app; print(json.dumps(app.openapi()))" > openapi.json' });
    else if (base === "go.mod" && text(f).includes("gin-gonic/gin"))
      out.push({ dir, en: "Gin: annotate the handlers for swaggo/swag and run swag init --v3.1 (OpenAPI 3), or write openapi.yaml by hand." });
    else if (/^(build\.gradle(\.kts)?|pom\.xml)$/.test(base) && text(f).includes("spring-boot"))
      out.push({ dir, en: "Spring Boot: add springdoc-openapi and save GET /v3/api-docs.yaml, or generate it in the build with springdoc-openapi-gradle-plugin / -maven-plugin." });
  }
  return out;
}

// --- running the template's checks on the project ------------------------------

// The template's scripts (this checkout or package), run for the target project.
const runScript = (name, a) =>
  spawnSync(process.execPath, [path.join(TEMPLATE, "tooling/scripts", `${name}.mjs`), ...a], { cwd: target, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, STYLE_PROJECT: target } });

// Findings per rule id from every template check, with every rule on.
const measure = () => measureAt(target);

function installStyle() {
  if (!install) return notes.push(`--no-install: run \`npm --prefix ${DIR} install\` before \`${STYLE_BIN} check\`.`);
  const r = spawnSync("npm", ["--prefix", DIR, "install", "--no-audit", "--no-fund", "--silent"], { cwd: target, encoding: "utf8" });
  if (r.status !== 0) notes.push(`npm --prefix ${DIR} install failed: ${r.stderr.trim().split("\n").pop()}`);
}

const findings = (n) => `${String(n)} finding${n === 1 ? "" : "s"}`;

function finishNew() {
  if (lockNow) runScript("check-migrations", ["--update", "--start", "--all-rules"]);
  installStyle();
  const stack = JSON.parse(readFileSync(inTarget(`${DIR}/project.json`), "utf8")).stacks[0];
  const setup = { go: "", python: "(cd stacks/python && uv sync)", ts: "npm install", jvm: "(the JVM stack builds in Docker: no setup)" }[stack];
  console.log(`
Next:
  1. ${setup || "(no setup for this stack)"}
  2. make check          every rule is at error; the example code passes
  3. make test-db        the contract tests, against a local Postgres in Docker
  4. Replace the example domain (orders, regions, payments) with yours: the spec in
     contracts/api/openapi.yaml with its x- extensions from the first operation,
     migrations from V1, the contract helpers' data setup.
  5. Run make check and make test-db in CI.
${notes.map((n) => `note: ${n}`).join("\n")}`);
}

function finishExisting() {
  const found = globalThis.found;
  // With --lock, every migration present now is applied history.
  if (found.migrations && lockNow) runScript("check-migrations", ["--update", "--start", "--all-rules"]);
  installStyle();
  // Every rule starts at error: which to turn down, and why, is the project's
  // call. levels.json lists the failing rules at error with their counts, the
  // place to make that call; the report gives the command.
  const measured = measure();
  const rules = JSON.parse(read("rules/rules.json")).rules;
  writeFileSync(inTarget(`${DIR}/levels.json`), json(sortLevels({ $comment: LEVELS_COMMENT, ...measuredLevels(measured, (id) => Boolean(rules[id]), today, "the project adopted the rules") })));
  const report = adoptionReport(found, measured, { locked: lockNow, by: "init" });
  writeFileSync(inTarget(`${DIR}/ADOPTION.md`), report.en);
  console.log(report.text);
}

// The command a person runs to turn the failing rules down for now.
const deferCommand = (ids) => `${cmd().run} level ${ids.join(" ")} warn --reason="<why the project isn't ready>" --for=${String(graceDays)}d`;
const baselineCommand = () => `${cmd().run} level --baseline`;

// What a person has left to do, and what the project looks like now: init
// writes it, and every upgrade rewrites it from the project as it is then
// (levels: the project's levels.json, which an upgrade reports beside the counts).
function adoptionReport(found, measured, { locked, by, levels = null, configured = {} }) {
  const list = (v) => [v].flat().map((d) => `\`${d}\``).join(", ");
  const warned = [...measured].sort();
  const refs = found.stacks.flatMap((s) => NATIVE_CONFIGS[s]).map((f) => `\`${DIR}/node_modules/${PKG_JSON.name}/${f}\``).join(", ");
  const table = (head, fmt) => `${head}\n|---|---|\n${warned.map(([id, n]) => fmt(id, n)).join("\n")}`;
  const en = [
    "# Adopting the backend rules",
    "",
    `Written by style-template ${PKG_JSON.version}'s ${by} on ${today}. \`style upgrade\` rewrites it from the project as it is then.`,
    "",
    by === "init" ? "## What init found" : "## The project",
    "",
    "| | |",
    "|---|---|",
    ...found.stacks.map((s) => `| ${s} sources | ${list(found.sources[s])} |`),
    `| Migrations | ${found.migrations ? `${list(found.migrations)} (${found.migrationCount === undefined ? "" : `${String(found.migrationCount)} `}${lockState(locked)})` : "none"} |`,
    `| API specs | ${found.apis.length ? found.apis.map((a) => `\`${a.spec}\``).join(", ") : "none found"} |`,
    "",
    `Wrong, or a service or migrations directory missing? Fix ${DIR}/project.json: \`sources\` per stack, \`migrations\` (a directory or a list), \`apis\` (one entry per API spec). Init recognizes migrations named V1__x.sql, 0001_x.sql (.ts, .js, .py), 0001_x.up.sql, <version>_x/migration.sql and Alembic revisions, under a migration(s) path or beside Drizzle's meta/_journal.json. \n\n${locked && by === "upgrade" ? `The migrations are locked (BE-007): a recorded migration never changes. \`${cmd().lock}\` records new ones.` : locked ? `The migrations are locked as they are today (BE-007): an edit made before today isn't caught, and a finding in a locked migration isn't reported (it can't be fixed). A migrations directory added later is locked by \`${cmd().lockWith("--migrations")}\` (or \`style upgrade\`).` : `The migrations are not locked: while the project is in development they may still change. Before the first release, run \`${cmd().lockWith("--migrations")}\` once (step 6); from then on a recorded migration never changes (BE-007).`}`,
    "",
    "## Rule levels",
    "",
    levels
      ? warned.length === 0
        ? "No findings: the check passes."
        : `Findings per rule today, at the level \`${DIR}/levels.json\` gives it (a rule it doesn't list is at error, and fails the check). To defer the ones at error: \`${deferCommand(warned.filter(([id]) => (levels[id]?.level ?? "error") === "error").map(([id]) => id))}\`.\n\n| Rule | Findings | Level |\n|---|---|---|\n${warned.map(([id, n]) => `| ${id} | ${String(n)} | ${levels[id]?.level ?? "error"} |`).join("\n")}`
      : warned.length === 0
      ? "No findings: every rule is at error, and the check passes."
      : `Every rule is at error, so the check fails until these are fixed or turned down. \`${DIR}/levels.json\` lists each of them at error with its count, and no date. Which rules to defer, and why, is your call. To turn some down for now (a reason is required):\n\n\`\`\`bash\n${deferCommand(warned.map(([id]) => id))}\n\`\`\`\n\n\`${baselineCommand()}\` rewrites the list from the check's findings later on.\n\n${table("| Rule | Findings |", (id, n) => `| ${id} | ${String(n)} |`)}`,
    "",
    "## Left for a person",
    "",
    `1. Commit ${DIR}/ with its package-lock.json. In CI, and after a fresh clone, run \`${cmd().install}\`${by === "init" ? " (init already installed it here)" : ""}, then \`${cmd().check}\` in CI. ${DIR}/node_modules isn't committed, and until it is installed \`style\` doesn't run and the agents' protect hook (.claude/settings.json) reports an error on every edit. Add the step to the project's setup instructions (README or CONTRIBUTING), for example:\n\n   \`\`\`bash\n   ${cmd().install}   # the backend rules (.style/), after every fresh clone\n   \`\`\``,
    warned.length === 0
      ? `2. Every rule passes today. When one fails later, fix it, or turn it down for now with \`${cmd().run} level <id> warn --reason=…\` (a reviewed decision).`
      : `2. Fix the findings, or turn a rule down for now with \`${cmd().run} level <id> warn --reason=…\` (a reviewed decision). \`${cmd().run} level\` lists what is turned down; \`${cmd().run} level <id> error\` sets a rule back.`,
    found.apis.length ? `3. Add the x- extensions to ${found.apis.length > 1 ? "each API spec" : "the API spec"} (x-roles, x-list, idempotency…): the spec lint lists what is missing. ${SPEC_DRIFT}` : `3. Export each API's spec to a file, commit it, and list it in \`apis\` in ${DIR}/project.json; then add its x- extensions. ${SPEC_DRIFT}${found.specHelp.length ? found.specHelp.map((h) => `\n   - \`${h.dir}\`: ${h.en}`).join("") : ""}`,
    `4. When you write contract tests, set each API's \`tests\` in \`apis\` in ${DIR}/project.json (its test directory per stack) so the spec lint asks for them.`,
    `5. Compare your linter configs with the template's: ${refs}.`,
    locked
      ? `6. A change that adds a migration runs \`${cmd().lock}\` as its last step and commits the lock with it; CI runs \`${cmd().lockWith("--ci")}\`, which fails on a migration that isn't recorded (${CI_EXAMPLE}). To change a migration the branch already locked, drop its line from the lock and lock again.`
      : `6. Before the first release, run \`${cmd().lockWith("--migrations")}\` once and commit ${DIR}/locks/. From then on a change that adds a migration runs \`${cmd().lock}\` as its last step and commits the lock with it; CI runs \`${cmd().lockWith("--ci")}\`, which fails on a migration that isn't recorded (${CI_EXAMPLE}).`,
    `7. Make the test run leave a report per stack, so BE-026 can tell when a test disappears or is skipped (paths: \`testReports\` in ${DIR}/project.json):${testReportsFor(found, configured).how.map((h) => `\n   - ${h}`).join("")}\n   Then run ${runTests(found)} and \`${cmd().lock}\`: the first run writes ${DIR}/locks/tests.lock; commit it. From then on a change that adds tests runs ${runTests(found)}, then \`${cmd().lock}\` (it only adds), and commits ${DIR}/locks/tests.lock with them. A test removed on purpose leaves the lock through \`${cmd().lockWith("--accept-removals")}\`, after running its suite: a person's call, which the protect hook refuses to agents. Locally \`${cmd().run} tests\` checks the suites that ran. After CI's full test run, \`${cmd().lockWith("--ci")}\` fails on a locked test that didn't run or was skipped, and on a test that ran but isn't locked (${CI_EXAMPLE}).`,
    ...(notes.length ? ["", "## Notes", "", ...notes.map((n) => `- ${n}`)] : []),
    "",
  ].join("\n");
  // The console gets plain text; the Markdown is for reading in the repo.
  const text = consoleText(
    [
      ["Found", [...found.stacks.map((s) => [`${s} sources`, [found.sources[s]].flat()]), ["migrations", found.migrations ? [...[found.migrations].flat(), `(${String(found.migrationCount)} ${lockState(lockNow)})`] : ["none found", `have some? set migrations in ${DIR}/project.json, then ${cmd().lockWith("--migrations")}`]], ["API spec", found.apis.length ? found.apis.map((a) => a.spec) : ["none found", ...found.specHelp.map((h) => `${h.dir}: ${h.en.split(": ")[0].split(". ")[0]}`)]]], `Wrong or missing something? Edit ${DIR}/project.json (${DIR}/ADOPTION.md says how).`],
      warned.length === 0
        ? ["Rule levels", [["", "no findings: every rule is at error"]]]
        : ["Findings", [["at error", warned.map(([id, n]) => `${id} (${String(n)})`).join(", ")]], `Listed at error in ${DIR}/levels.json, so the check fails until they are fixed or turned down. To defer some:\n  ${deferCommand(warned.map(([id]) => id))}`],
    ],
    [
      install ? `commit ${DIR}/ with its package-lock.json (already installed here)` : `npm --prefix ${DIR} install (writes package-lock.json), then commit ${DIR}/ with it`,
      `after a fresh clone: ${cmd().install}; in CI also ${cmd().check}, then ${runTests(found) === "the tests" ? "the tests" : cmd().test} and ${cmd().lockWith("--ci")}`,
      ...(warned.length ? [`fix the findings, or turn rules down with ${cmd().run} level (a reason is required)`] : []),
      found.apis.length ? `add the x- extensions to ${found.apis.length > 1 ? "each API spec" : "the API spec"}` : `export the API spec to a file and list it in apis in ${DIR}/project.json (how, per service: ${DIR}/ADOPTION.md)`,
      lockNow
        ? `in each change that adds a migration: ${cmd().lock}, and commit the lock`
        : `before the first release: ${cmd().lockWith("--migrations")}, then ${cmd().lock} in each change that adds one`,
      runTests(found) === "the tests"
        ? `make the tests write their reports, run them, then ${cmd().lock} to record them in ${DIR}/locks/tests.lock (BE-026: ${DIR}/ADOPTION.md, step 7)`
        : `${cmd().test} runs the tests and writes their reports (check ${DIR}/ADOPTION.md, step 7), then ${cmd().lock} records them in ${DIR}/locks/tests.lock (BE-026)`,
    ],
    `${DIR}/ADOPTION.md`,
  );
  return { en, text };
}

const lockState = (locked) => (locked ? "locked" : "not locked: run lock --migrations before the first release");
// Where a project finds the CI that checks the locks, and the spec drift check.
const CI_EXAMPLE = `a GitHub Actions example: ${DIR}/node_modules/${PKG_JSON.name}/docs/GUIDE.md, section 13`;
const SPEC_DRIFT = `A spec generated from the code is committed too: CI regenerates it and fails when \`git status --porcelain\` lists it (changed, or new and not committed), which \`git diff\` alone misses (${CI_EXAMPLE}).`;

// Plain-text summary for the terminal: labelled sections, a short to-do list,
// the notes, and where the full report is.
function consoleText(sections, todo, report) {
  const width = Math.max(...sections.flatMap(([, rows]) => rows.map(([k]) => k.length)));
  const out = [""];
  for (const [title, rows, footer] of sections) {
    out.push(title);
    // A list value gets one item per line, aligned under the first.
    for (const [k, v] of rows) [v].flat().forEach((item, i) => out.push(`  ${(i ? "" : k).padEnd(width)}  ${item}`));
    if (footer) out.push(`  ${footer}`);
    out.push("");
  }
  if (todo.length) out.push("Next", ...todo.map((t, i) => `  ${String(i + 1)}. ${t}`), "");
  if (notes.length) out.push("Notes", ...notes.map((n) => `  - ${n}`), "");
  out.push(`Full report: ${report}`);
  return out.join("\n").replaceAll("`", "");
}

// --- upgrading a project init set up before ------------------------------------

// A level init wrote (its reason is generated), as opposed to one a person wrote.
const moves = []; // [from, to] relative to the target: an older layout moving into .style/
const removals = []; // an older layout's template files, relative to the target

// --- keeping project.json in step with the project -----------------------------

const within = (a, b) => b === "." || a === b || a.startsWith(`${b}/`);
const overlaps = (a, b) => within(a, b) || within(b, a);
const shaped = (xs) => (xs.length === 0 ? null : xs.length === 1 ? xs[0] : xs);
const JVM_REPORT = /(^|\/)(build\/test-results\/test|target\/surefire-reports)$/;

// Brings the fields init detects (stacks, sources, testReports, migrations,
// apis) up to the project as it is now; `style sync` and upgrade share it. What
// appeared is added. A source directory that is gone is taken out, and its
// stack with it once none is left. An entry that still exists stays as the
// project has it, whether or not detection would find it, and a detected
// directory inside (or around) a listed one isn't added: a person narrowed it.
// A migrations directory with a lock and an API spec stay even when they are
// gone, since dropping one would stop a check: they are reported (`!`) for a
// person. apis[].tests, jobs and layers are never detected, so never touched.
function syncDetected(proj, found, locking) {
  const changes = [];
  const note = (sign, field, value, why = "") => changes.push({ sign, field, value, why });
  const there = (d) => existsSync(inTarget(d));
  proj.stacks ??= [];
  proj.sources ??= {};
  proj.testReports ??= {};
  const defaults = testReportsFor(found).paths;
  for (const s of STACK_NAMES) {
    const cur = [proj.sources[s] ?? []].flat();
    const kept = cur.filter(there);
    for (const d of cur.filter((d) => !there(d))) note("-", `sources.${s}`, d, "gone");
    const add = [found.sources[s] ?? []].flat().filter((d) => !kept.some((k) => overlaps(k, d)));
    for (const d of add) note("+", `sources.${s}`, d);
    const next = [...kept, ...add];
    if (next.length === 0) {
      delete proj.sources[s];
      if (proj.stacks.includes(s)) note("-", "stacks", s, "no sources left");
      if (s in proj.testReports) note("-", `testReports.${s}`, [proj.testReports[s]].flat().join(", "), "its stack is gone");
      delete proj.testReports[s];
      proj.stacks = proj.stacks.filter((x) => x !== s);
      continue;
    }
    if (kept.length !== cur.length || add.length > 0) proj.sources[s] = shaped(next);
    if (!proj.stacks.includes(s)) {
      note("+", "stacks", s);
      proj.stacks = STACK_NAMES.filter((x) => x === s || proj.stacks.includes(x));
    }
    if (!(s in proj.testReports)) {
      if (defaults[s] === undefined) continue;
      proj.testReports[s] = defaults[s];
      note("+", `testReports.${s}`, [defaults[s]].flat().join(", "));
    } else if (s === "jvm") {
      // One report directory per build module: follow the modules.
      const reports = [proj.testReports.jvm].flat();
      const live = reports.filter((r) => !JVM_REPORT.test(r) || there(r.replace(JVM_REPORT, "") || "."));
      const fresh = [defaults.jvm ?? []].flat().filter((r) => !reports.includes(r));
      for (const r of reports.filter((r) => !live.includes(r))) note("-", "testReports.jvm", r, "its module is gone");
      for (const r of fresh) note("+", "testReports.jvm", r);
      if (live.length !== reports.length || fresh.length > 0) proj.testReports.jvm = shaped([...live, ...fresh]);
    }
  }

  const lockOf = (d) => `${DIR}/locks/${d}.lock`;
  const curM = [proj.migrations ?? []].flat();
  const keptM = curM.filter((d) => there(d) || there(lockOf(d)));
  for (const d of curM.filter((d) => !keptM.includes(d))) note("-", "migrations", d, "gone");
  for (const d of keptM.filter((d) => !there(d))) note("!", "migrations", d, `gone, but ${lockOf(d)} records its migrations (BE-007): restore it, or a person takes it out of migrations and deletes that lock`);
  const addedMigrations = [found.migrations ?? []].flat().filter((d) => !curM.includes(d));
  for (const d of addedMigrations) note("+", "migrations", d, locking ? "locked as a baseline" : "not locked: the project doesn't lock its migrations yet");
  if (keptM.length !== curM.length || addedMigrations.length > 0) proj.migrations = shaped([...keptM, ...addedMigrations]);

  proj.apis ??= [];
  for (const a of proj.apis) if (!there(a.spec)) note("!", "apis", a.spec, "gone: export the spec again, or a person removes its entry");
  const addedApis = found.apis.filter((a) => !proj.apis.some((known) => known.spec === a.spec));
  for (const a of addedApis) note("+", "apis", a.spec, "no tests yet: set its tests once it has contract tests");
  proj.apis.push(...addedApis);
  return { changes, addedMigrations, addedSpecs: addedApis.map((a) => a.spec), writes: changes.some((c) => c.sign !== "!") };
}

const changeLine = (c) => `${c.sign} ${c.field}: ${c.value}${c.why ? ` (${c.why})` : ""}`;

// style sync: project.json, and the style scripts in the package.json files (a
// package that appeared and runs tests gets its style:test, like init gives
// one). Levels, AGENTS.md, the hook, the reports and the installed template
// are upgrade's.
function runSync() {
  const file = inTarget(`${DIR}/project.json`);
  if (!existsSync(file)) fail(`style sync: ${target} has no ${DIR}/project.json; ${existsSync(inTarget("rules/project.json")) ? `it has an older layout, which \`style upgrade\` moves into ${DIR}/` : "set it up with init first"}.`);
  const proj = JSON.parse(readFileSync(file, "utf8"));
  if (proj.template) fail("style sync: that is the template itself.");
  if ("spec" in proj || "tests" in proj) fail(`style sync: ${DIR}/project.json was written by an older version (spec, tests); run \`${STYLE_BIN} upgrade\` first.`);
  const locking = isLocking();
  const found = detect(target);
  const { changes, addedMigrations, writes: changed } = syncDetected(proj, found, locking);
  if (changed && !dryRun) {
    writeFileSync(file, json(proj));
    if (locking) for (const d of addedMigrations) runScript("check-migrations", [d, "--update", "--start", "--all-rules"]);
  }
  // The scripts go by the stacks the project has now, and by testReports.ts as
  // it is written (planScripts reads it), so they come after project.json.
  planScripts({ ...found, stacks: proj.stacks });
  const scripts = writes.filter((w) => path.basename(w.rel) === "package.json");
  if (!dryRun) for (const w of scripts) writeFileSync(inTarget(w.rel), w.content);
  for (const w of scripts) changes.push({ sign: "+", field: "scripts", value: w.rel, why: w.rel === "package.json" ? "the style scripts" : "style:test" });
  if (changes.length === 0) return console.log(`style sync: ${DIR}/project.json and the style scripts match the project; nothing to change.`);
  const wrote = [...(changed ? [`${DIR}/project.json`] : []), ...scripts.map((w) => w.rel)];
  console.log(`style sync${dryRun ? " (dry run)" : ""}: ${wrote.length ? `${dryRun ? "would update" : "updated"} ${wrote.join(", ")}` : "nothing to write"}.`);
  for (const c of changes) console.log(`  ${changeLine(c)}`);
  for (const n of notes) console.log(`note: ${n}`.replaceAll("`", ""));
  if (wrote.length && !dryRun) console.log(`Next: \`${cmd().check}\` (new sources may bring findings), then commit ${wrote.join(", ")}${locking && addedMigrations.length ? ` and ${DIR}/locks/` : ""}.`.replaceAll("`", ""));
}

const testMigrations = [];

function planUpgrade() {
  const legacy = !existsSync(inTarget(`${DIR}/project.json`)) && existsSync(inTarget("rules/project.json"));
  if (!legacy && !existsSync(inTarget(`${DIR}/project.json`))) fail(`init --upgrade: ${target} has no ${DIR}/project.json; set it up with init first.`);
  const projRel = legacy ? "rules/project.json" : `${DIR}/project.json`;
  const proj = JSON.parse(readFileSync(inTarget(projRel), "utf8"));
  if (proj.template) fail("init --upgrade: that is the template itself.");
  proj.kind ??= existsSync(inTarget("style.mk")) ? "existing" : "skeleton";
  // Older project.json files carry spec and tests, which become apis, and
  // jobsCode, which no check reads: drop it.
  const hasOldApis = "spec" in proj || "tests" in proj;
  const hasOldFields = hasOldApis || "jobsCode" in proj;
  if (hasOldApis) proj.apis = apisFromOld(proj);
  delete proj.spec;
  delete proj.tests;
  delete proj.jobsCode;
  const existing = proj.kind === "existing";

  if (legacy) {
    // An older init wrote rules/, tooling/, style.mk and locks beside the
    // migrations: the project's decisions move into .style/, the rest goes.
    const prot = JSON.parse(readFileSync(inTarget("rules/protected.json"), "utf8"));
    const keep = prot.paths.filter((p) => !/^(rules|tooling)\/\*\*$|^style\.mk$|^AGENTS\.md$|migrations\.lock$|\.lock$/.test(p));
    const protectedPaths = [...new Set([...STYLE_PROTECTED, ".claude/settings.json", SKILL_PATH, ...keep])];
    planStyleDir({ ...proj }, {
      gates: existing ? { check: `${STYLE_BIN} check` } : { check: "make check", "test-db": "make test-db" },
      protectedPaths,
    });
    // A CODEOWNERS the older init wrote (its header says so) follows the new paths;
    // one a person wrote is theirs.
    const owners = inTarget("CODEOWNERS");
    if (existsSync(owners) && readFileSync(owners, "utf8").includes("# Generated from rules/protected.json")) {
      const lines = ["# Changes to what passing means need a review from the rules owners.", `# Generated from ${DIR}/protected.json; keep the two in step. Replace the team placeholder.`];
      for (const p of protectedPaths) lines.push(`${p.startsWith("**") ? p : `/${p}`} @your-org/backend-rules`);
      plan("CODEOWNERS", `${lines.join("\n")}\n`, true);
      const i = notes.findIndex((n) => n.startsWith("Add to CODEOWNERS"));
      if (i >= 0) notes.splice(i, 1);
    }
    writes.splice(writes.findIndex((w) => w.rel === `${DIR}/levels.json`), 1);
    if (existsSync(inTarget("rules/levels.json"))) moves.push(["rules/levels.json", `${DIR}/levels.json`]);
    if (existsSync(inTarget("rules/ADOPTION.md"))) moves.push(["rules/ADOPTION.md", `${DIR}/ADOPTION.md`]);
    if (existsSync(inTarget("rules/ADOPTION.zh-CN.md"))) removals.push("rules/ADOPTION.zh-CN.md");
    for (const d of [proj.migrations ?? []].flat()) {
      const old = path.join(path.dirname(d), `${path.basename(d)}.lock`);
      if (existsSync(inTarget(old))) moves.push([old, `${DIR}/locks/${d}.lock`]);
    }
    removals.push("rules", ...(existing ? ["tooling", "style.mk"] : []));
    if (!existing) notes.push("A project made from an older skeleton keeps its tooling/ and Makefile: run init on an empty directory and compare.");
  }

  // An older init protected all of .style/, its reports too: protect what
  // defines passing instead, so a person can keep ADOPTION.md current.
  let unprotectedNotes = false;
  if (!legacy && existsSync(inTarget(`${DIR}/protected.json`))) {
    const prot = JSON.parse(readFileSync(inTarget(`${DIR}/protected.json`), "utf8"));
    const i = prot.paths.indexOf(`${DIR}/**`);
    if (i >= 0) {
      prot.paths.splice(i, 1, ...STYLE_PROTECTED.filter((p) => !prot.paths.includes(p)));
      plan(`${DIR}/protected.json`, json(prot), true);
      unprotectedNotes = true;
    }
  }

  // What init detects is brought up to the project as it is now (syncDetected).
  // New migrations directories are locked as a baseline if the project locks
  // its migrations already; new API specs join apis with no tests yet.
  const found = existing ? detect(target) : null;
  proj.apis ??= [];
  const synced = found ? syncDetected(proj, found, legacy || isLocking()) : { changes: [], addedMigrations: [], addedSpecs: [], writes: false };
  const added = synced.addedMigrations;
  if (synced.writes || legacy || hasOldFields) {
    proj.migrations ??= null;
    const i = writes.findIndex((w) => w.rel === `${DIR}/project.json`);
    if (i >= 0) writes.splice(i, 1);
    plan(`${DIR}/project.json`, json({ ...proj, $comment: PROJECT_COMMENT }), true);
  }
  // An older init listed migrations directories under a test path. Whether one
  // stays is the project's decision, so upgrade names them and leaves them.
  testMigrations.push(...[proj.migrations ?? []].flat().filter((d) => TEST_PATH.test(d)));
  if (!legacy && opt("source")) {
    const p = JSON.parse(readFileSync(inTarget(`${DIR}/package.json`), "utf8"));
    p.dependencies[PKG_JSON.name] = SOURCE;
    plan(`${DIR}/package.json`, json(p), true);
  }
  planAgents();
  planHook();
  planSkill();
  planScripts(found);
  globalThis.upgradeState = { legacy, added, addedSpecs: synced.addedSpecs, layout: synced.changes.filter((c) => !(c.sign === "+" && (c.field === "migrations" || c.field === "apis"))), locking: legacy || isLocking(), unprotectedNotes, proj, existing };
}

// The project locks its migrations once any lock is recorded.
function isLocking() {
  const dir = inTarget(`${DIR}/locks`);
  const any = (d) => readdirSync(d, { withFileTypes: true }).some((e) => (e.isDirectory() ? any(path.join(d, e.name)) : e.name.endsWith(".lock")));
  return existsSync(dir) && any(dir);
}

function finishUpgrade() {
  const { legacy, added, addedSpecs, layout, locking, unprotectedNotes, proj, existing } = globalThis.upgradeState;
  for (const [from, to] of moves) {
    mkdirSync(path.dirname(inTarget(to)), { recursive: true });
    renameSync(inTarget(from), inTarget(to));
  }
  for (const r of removals) rmSync(inTarget(r), { recursive: true, force: true });
  // A project that locks already: new directories' migrations are history now.
  // Existing locks aren't touched.
  if (locking) for (const d of added) runScript("check-migrations", [d, "--update", "--start", "--all-rules"]);
  if (legacy || opt("source")) installStyle();

  // Only levels init wrote move; a person's are left alone.
  const measured = measure();
  const levelsFile = inTarget(`${DIR}/levels.json`);
  const levels = existsSync(levelsFile) ? JSON.parse(readFileSync(levelsFile, "utf8")) : { $comment: LEVELS_COMMENT };
  // A level an older init wrote goes once its rule passes; nothing is turned
  // down: a rule failing at error is reported, and deferring it is a person's call.
  const raised = [];
  for (const [id, v] of Object.entries(levels)) {
    if (id.startsWith("$") || !GENERATED.test(String(v.reason ?? ""))) continue;
    if (!measured.has(id)) {
      delete levels[id];
      raised.push(id);
    }
  }
  const failing = [...measured].sort().filter(([id]) => !levels[id] || levels[id].level === "error");
  // A newly failing rule is listed at error with its count, like init does.
  const rules = JSON.parse(read("rules/rules.json")).rules;
  Object.assign(levels, measuredLevels(new Map(failing.filter(([id]) => !levels[id])), (id) => Boolean(rules[id]), today, "the rules were upgraded"));
  writeFileSync(levelsFile, json(sortLevels(levels)));

  // init suggests CODEOWNERS for .style/; an upgrade keeps suggesting it until
  // a CODEOWNERS file names .style/.
  const owned = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"].some((f) => existsSync(inTarget(f)) && readFileSync(inTarget(f), "utf8").includes(`/${DIR}/`));
  if (!owned && !notes.some((n) => n.startsWith("Add to CODEOWNERS"))) notes.push(CODEOWNERS_NOTE);
  const list = (xs) => xs.map((x) => `\`${x}\``).join(", ");
  const en = [
    "# Upgrading the backend rules",
    "",
    `Written by style-template ${PKG_JSON.version}'s upgrade on ${today}.`,
    "",
    "## What changed",
    "",
    ...(legacy ? [`- Moved the older layout into ${DIR}/: project.json, levels.json, the locks (${String(moves.filter(([, t]) => t.includes("/locks/")).length)}); removed ${list(removals)}.`] : []),
    `- New migrations directories${locking ? ", locked as a baseline" : " (not locked: the project doesn't lock its migrations yet)"}: ${added.length ? list(added) : "none"}.`,
    ...(testMigrations.length
      ? [`- Migrations directories under a test path: ${list(testMigrations)}. Init no longer lists these (they set up tests and aren't applied history), and upgrade leaves a listed one alone. To stop checking one, a person removes it from \`migrations\` in ${DIR}/project.json and deletes its lock (${testMigrations.map((d) => `\`${DIR}/locks/${d}.lock\``).join(", ")}) if it has one.`]
      : []),
    `- New API specs, added to \`apis\` in ${DIR}/project.json with no tests yet (set each one's \`tests\` once it has contract tests): ${addedSpecs.length ? list(addedSpecs) : "none"}.`,
    ...(layout.length ? [`- ${DIR}/project.json brought in step with the project (\`${cmd().run} sync\` does this alone): ${layout.map((c) => `\`${changeLine(c)}\``).join("; ")}.`] : []),
    `- Back at error (no findings left): ${raised.length ? raised.join(", ") : "none"}.`,
    `- Failing at error: ${failing.length ? `${failing.map(([id, n]) => `${id} (${String(n)})`).join(", ")}. Fix them, or defer some: \`${deferCommand(failing.map(([id]) => id))}\` (all at once: \`${baselineCommand()}\`)` : "none"}.`,
    ...(unprotectedNotes ? [`- ${DIR}/protected.json protects ${STYLE_PROTECTED.map((p) => `\`${p}\``).join(", ")} instead of all of ${DIR}/: ADOPTION.md and UPGRADE.md are notes a person may edit.`] : []),
    ...(existing ? [`- ${DIR}/ADOPTION.md rewritten from the project as it is now.`] : []),
    "- Kept: the project's layout and every level a person wrote.",
    ...(notes.length ? ["", "## Notes", "", ...notes.map((n) => `- ${n}`)] : []),
    "",
  ].join("\n");
  // The reports are English only; an older init's or upgrade's Chinese copies go.
  writeFileSync(inTarget(`${DIR}/UPGRADE.md`), en);
  // ADOPTION.md describes the project as it is now, not as init found it.
  if (existing) {
    const now = detect(target);
    const found = { ...now, stacks: proj.stacks ?? now.stacks, sources: proj.sources ?? now.sources, migrations: proj.migrations ?? null, migrationCount: undefined, apis: proj.apis ?? [], specHelp: (proj.apis ?? []).length ? [] : now.specHelp };
    writeFileSync(inTarget(`${DIR}/ADOPTION.md`), adoptionReport(found, measured, { locked: locking || isLocking(), by: "upgrade", levels, configured: proj.testReports ?? {} }).en);
  }
  rmSync(inTarget(`${DIR}/UPGRADE.zh-CN.md`), { force: true });
  rmSync(inTarget(`${DIR}/ADOPTION.zh-CN.md`), { force: true });
  console.log(
    consoleText(
      [
        [
          "Changed",
          [
            ...(legacy ? [["layout", `moved into ${DIR}/`]] : []),
            ["new migrations", added.length ? added.join(", ") : "none"],
            ["new API specs", addedSpecs.length ? addedSpecs.join(", ") : "none"],
            ...(layout.length ? [["project.json", layout.map(changeLine)]] : []),
            ["back at error", raised.length ? raised.join(", ") : "none"],
            ["failing at error", failing.length ? failing.map(([id, n]) => `${id} (${String(n)})`).join(", ") : "none"],
          ],
        ],
      ],
      [],
      `${DIR}/UPGRADE.md`,
    ),
  );
}

// --- run (last, so every constant above is defined) ---------------------------

const QUIET = /^(\.git|\.gitignore|README.*|LICENSE.*|\.DS_Store)$/;
const entries = existsSync(target) ? readdirSync(target) : [];
const isNew = entries.every((n) => QUIET.test(n));
const setUp = existsSync(inTarget(`${DIR}/project.json`)) || existsSync(inTarget("rules/project.json"));
if (sync) {
  runSync();
  process.exit(0);
}
if (!upgrade && setUp)
  fail(
    `init: ${target} was set up before.\n  A newer template:            ${STYLE_BIN} upgrade\n  Start the rule levels over:  ${STYLE_BIN} level --baseline (failing rules listed at error)\n  The project's layout changed: ${STYLE_BIN} sync (updates ${DIR}/project.json)\n  Fix what init detected:      edit ${DIR}/project.json`,
  );

if (upgrade) planUpgrade();
else if (isNew) await planNew();
else planExisting();

// Stop before writing anything if a file is in the way.
const clashes = writes.filter((w) => !w.merge && existsSync(inTarget(w.rel))).map((w) => w.rel);
if (clashes.length > 0) fail(`init: these files already exist in ${target}; move them aside or merge by hand:\n  ${clashes.join("\n  ")}`);

if (dryRun) {
  console.log(`init (dry run): ${upgrade ? "upgrade of" : isNew ? "new" : "existing"} project at ${target}. Would write:`);
  for (const w of writes) console.log(`  ${w.rel}${w.merge ? " (merged)" : ""}`);
  for (const [f, t] of moves) console.log(`  move ${f} → ${t}`);
  for (const r of removals) console.log(`  remove ${r}`);
  for (const n of notes) console.log(`note: ${n}`);
  process.exit(0);
}

for (const w of writes) {
  const dest = inTarget(w.rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  if (w.from) cpSync(w.from, dest);
  else writeFileSync(dest, w.content);
}
console.log(`init: wrote ${String(writes.length)} files to ${target}.`);

if (upgrade) finishUpgrade();
else if (isNew) finishNew();
else finishExisting();
