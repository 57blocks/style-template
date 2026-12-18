#!/usr/bin/env node
// style upgrade [<version>] [--no-bump] [--dry-run] [init options]
//
// Moves a project to a newer template in one command:
//   1. finds the newest release (the highest vX.Y.Z tag of the git dependency,
//      or the registry's latest version), or takes <version>;
//   2. points the dependency in .style/package.json at it and installs it
//      (npm --prefix .style install, which updates the lock);
//   3. runs the upgrade with the new version's code: `style upgrade --no-bump`
//      from the freshly installed package, which is init --upgrade.
//
// --no-bump skips 1 and 2: the upgrade runs with the installed version (after
// the dependency was changed by hand). --dry-run says where it would move and
// stops. A project still on an older init's layout has no .style/package.json:
// it goes straight to init --upgrade.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PKG, PROJECT } from "./lib/context.mjs";

const args = process.argv.slice(2);
const noBump = args.includes("--no-bump");
const dryRun = args.includes("--dry-run");
const wanted = args.find((a) => !a.startsWith("--"));
const passOn = args.filter((a) => a !== "--no-bump" && a !== wanted);
const NAME = JSON.parse(readFileSync(path.join(PKG, "package.json"), "utf8")).name;
const STYLE_PKG = path.join(PROJECT.root, ".style/package.json");
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

const fail = (msg) => {
  console.error(`style upgrade: ${msg}`);
  process.exit(2);
};
const runInit = () => spawnSync(process.execPath, [path.join(PKG, "tooling/scripts/init.mjs"), PROJECT.root, "--upgrade", ...passOn], { stdio: "inherit" }).status ?? 2;

if (noBump || !existsSync(STYLE_PKG)) process.exit(runInit());

const pkg = JSON.parse(readFileSync(STYLE_PKG, "utf8"));
const current = pkg.dependencies?.[NAME];
if (typeof current !== "string") fail(`.style/package.json doesn't depend on ${NAME}.`);

const next = resolve(current, wanted);
if (next === current) {
  console.log(`style upgrade: ${NAME} is at ${shown(current)}, the newest release.`);
  process.exit(dryRun ? 0 : runInit());
}
console.log(`style upgrade: ${NAME} ${shown(current)} → ${shown(next)}`);
if (dryRun) process.exit(0);

pkg.dependencies[NAME] = next;
writeFileSync(STYLE_PKG, `${JSON.stringify(pkg, null, 2)}\n`);
const inst = spawnSync("npm", ["--prefix", ".style", "install", "--no-audit", "--no-fund"], { cwd: PROJECT.root, stdio: "inherit" });
if (inst.status !== 0) {
  pkg.dependencies[NAME] = current;
  writeFileSync(STYLE_PKG, `${JSON.stringify(pkg, null, 2)}\n`);
  fail(`npm --prefix .style install failed; .style/package.json is back at ${shown(current)}.`);
}
// The new version's code runs the upgrade: this process is still the old one.
const bin = path.join(PROJECT.root, ".style/node_modules/.bin/style");
process.exit(spawnSync(bin, ["upgrade", "--no-bump", ...passOn], { cwd: PROJECT.root, stdio: "inherit" }).status ?? 2);

// --- versions -----------------------------------------------------------------

function shown(spec) {
  return spec.includes("#") ? spec.slice(spec.lastIndexOf("#") + 1) : spec;
}

// The dependency spec at the newest release, or at `version` when given.
function resolve(spec, version) {
  if (/^(file|link):/.test(spec)) fail(`the dependency is ${spec}, a local path: point .style/package.json at a git URL with a tag or a registry version first.`);
  const git = gitSource(spec);
  if (!git) {
    if (version) return version.replace(/^v/, "");
    const r = spawnSync("npm", ["view", NAME, "version"], { encoding: "utf8" });
    if (r.status !== 0) fail(`npm view ${NAME} version failed: ${r.stderr.trim().split("\n").pop()}`);
    return r.stdout.trim();
  }
  const tags = listTags(git.urls);
  const releases = tags.filter((t) => SEMVER.test(t)).sort(bySemver);
  let tag;
  if (version) {
    tag = tags.find((t) => t === version || t === `v${version}` || t === version.replace(/^v/, ""));
    if (!tag) fail(`no tag ${version} in ${git.urls[0]}. Releases: ${releases.slice(-5).join(", ") || "none"}.`);
  } else {
    tag = releases.at(-1);
    if (!tag) fail(`no vX.Y.Z tag in ${git.urls[0]}.`);
  }
  return `${git.base}#${tag}`;
}

function bySemver(a, b) {
  const [x, y] = [a, b].map((t) => t.match(SEMVER).slice(1).map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// A git dependency: the spec without its #ref, and the URLs to list tags from.
function gitSource(spec) {
  const base = spec.replace(/#.*$/, "");
  const host = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };
  const short = base.match(/^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/);
  if (short && (short[1] || !/^\d/.test(base))) {
    const h = host[short[1] ?? "github"];
    return { base, urls: [`git@${h}:${short[2]}.git`, `https://${h}/${short[2]}.git`] };
  }
  const plus = base.match(/^git\+(.+)$/);
  if (plus) return { base, urls: [plus[1]] };
  if (/^(git:\/\/|git@|ssh:\/\/)/.test(base) || /\.git$/.test(base)) return { base, urls: [base] };
  return null;
}

function listTags(urls) {
  for (const url of urls) {
    const r = spawnSync("git", ["ls-remote", "--tags", "--refs", url], { encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (r.status === 0) return [...r.stdout.matchAll(/refs\/tags\/(\S+)/g)].map((m) => m[1]);
  }
  return fail(`can't list the tags of ${urls.join(" or ")}: check access to the repository.`);
}
