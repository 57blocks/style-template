// Where things are: the package (this template's code and rule texts) and the
// project being checked, which are different places once a project depends on
// the template.
//
//   template layout  the style-template repo itself: config in rules/, a
//                    migrations directory's lock beside it.
//   .style layout    a project init set up: config in .style/ (project.json,
//                    levels.json, gate-policy.json, protected.json, locks/),
//                    the template installed in .style/node_modules.
//
// The project is $STYLE_PROJECT, else the nearest directory upward from the
// working directory with a .style/project.json, else the template itself.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function findProject() {
  const at = (root) => ({ root, config: path.join(root, ".style"), layout: "style" });
  if (process.env.STYLE_PROJECT) {
    const root = path.resolve(process.env.STYLE_PROJECT);
    return existsSync(path.join(root, ".style/project.json")) ? at(root) : { root, config: path.join(root, "rules"), layout: "template" };
  }
  for (let d = process.cwd(); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, ".style/project.json"))) return at(d);
    if (path.dirname(d) === d) break;
  }
  return { root: PKG, config: path.join(PKG, "rules"), layout: "template" };
}

export const PROJECT = findProject();

// A config file of the project (project.json, levels.json, …).
export const configFile = (name) => path.join(PROJECT.config, name);

// A config file, shown relative to the project root in messages.
export const configName = (name) => path.relative(PROJECT.root, configFile(name));

// A migrations directory's lock. In the template it sits beside the directory,
// named after it; in a project every lock is under .style/locks/, at the
// directory's path, so init never writes into the project's own directories.
export function lockFile(dir) {
  const abs = path.resolve(PROJECT.root, dir);
  if (PROJECT.layout === "style") return path.join(PROJECT.config, "locks", `${path.relative(PROJECT.root, abs)}.lock`);
  return path.join(path.dirname(abs), `${path.basename(abs)}.lock`);
}

// The tests lock (BE-026): rules/tests.lock in the template, .style/locks/tests.lock
// in a project. Both are protected with the rest of their directory.
export const testsLockFile = () => (PROJECT.layout === "style" ? path.join(PROJECT.config, "locks", "tests.lock") : path.join(PROJECT.config, "tests.lock"));

// A tool the template depends on (ast-grep, squawk): node_modules/.bin in the
// package or any directory above it (where npm hoists a dependency's dependencies).
export function findBin(name) {
  for (let d = PKG; ; d = path.dirname(d)) {
    const b = path.join(d, "node_modules/.bin", name);
    if (existsSync(b)) return b;
    if (path.dirname(d) === d) return null;
  }
}

// The project's own copy of the template is the one in .style/node_modules,
// pinned by .style/package.json. A copy in another node_modules (a root
// dependency left from setting the project up) is another version, and an older
// one skips what it doesn't understand instead of failing. A source checkout of
// the template is never refused. Returns why this copy mustn't run, or null.
export function strayCopy(pkgDir = PKG, project = PROJECT) {
  if (project.layout !== "style" || !pkgDir.split(path.sep).includes("node_modules")) return null;
  const name = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).name;
  const own = path.join(project.config, "node_modules", name);
  const bin = path.relative(project.root, path.join(project.config, "node_modules/.bin/style"));
  if (!existsSync(own))
    return `the project's copy of the template isn't installed: run \`npm --prefix ${path.relative(project.root, project.config)} ci\`, then ${bin}.`;
  if (realpathSync(own) === realpathSync(pkgDir)) return null;
  return `this is the template in ${pkgDir}, not the project's copy (${path.relative(project.root, own)}, pinned in its package.json). Run ${bin}, or the package.json scripts (npm run style:check), and remove the other dependency on ${name}.`;
}
