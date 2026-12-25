// Test reports, read into one shape for BE-026 (check-tests.mjs).
//
// Each stack's test run writes a report the check reads afterwards:
//   JUnit XML     pytest --junitxml, node --test's junit reporter, Gradle's
//                 build/test-results/test/*.xml (a directory of them)
//   go test -json one JSON event per line; no extra tool needed
//
// readReports(path) returns [{ id, status }], status "run" or "skipped". A
// failed test counts as run: the test command has already failed the run, and
// the test still exists. The id is `<suite>::<name>`, stable across machines:
// absolute file paths are cut back to the project.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export function readReports(target, root) {
  // A list (one per module): read the ones there are; null only when none is.
  if (Array.isArray(target)) {
    const found = target.map((t) => readReports(t, root)).filter(Boolean);
    return found.length ? found.flat() : null;
  }
  if (!existsSync(target)) return null;
  const files = statSync(target).isDirectory()
    ? readdirSync(target)
        .filter((n) => n.endsWith(".xml"))
        .sort()
        .map((n) => path.join(target, n))
    : [target];
  if (files.length === 0) return null;
  return files.flatMap((f) => {
    const text = readFileSync(f, "utf8");
    return text.trimStart().startsWith("<") ? junitTests(text, root) : goJsonTests(text);
  });
}

// ---------- JUnit XML ----------

// A small reader for the subset test runners write: nested <testsuite>s, and
// <testcase>s that are self-closing or hold <skipped>, <failure>, <error> or
// output. Enough here; no XML dependency.
export function junitTests(xml, root) {
  const tests = [];
  const suites = [];
  let open = null; // the <testcase> being read, until its end tag
  const tag = /<(\/?)(testsuite|testcase|skipped)\b([^>]*?)(\/?)>/g;
  for (let m; (m = tag.exec(xml)); ) {
    const [, closing, name, rawAttrs, selfClosing] = m;
    if (name === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attrs(rawAttrs).name ?? "");
    } else if (name === "testcase") {
      if (closing) {
        if (open) tests.push(open);
        open = null;
        continue;
      }
      const a = attrs(rawAttrs);
      const test = { id: `${junitSuite(a, suites, root)}::${normalizeName(a.name ?? "")}`, status: "run" };
      if (selfClosing) tests.push(test);
      else open = test;
    } else if (name === "skipped" && open && !closing) {
      open.status = "skipped";
    }
  }
  return tests;
}

// The suite part of an id. node --test names every top-level classname "test"
// and gives the file instead; pytest and Gradle give a dotted classname; the
// template's Jest, Vitest and Mocha reporters (and Vitest's own, with
// classnameTemplate "{filepath}") give the file's absolute path, cut back to the project like node --test's.
function junitSuite(a, suites, root) {
  const file = a.file ? projectPath(a.file, root) : null;
  const named = a.classname && a.classname !== "test" ? a.classname : null;
  const classname = named && path.isAbsolute(named) ? projectPath(named, root) : named;
  // Bun names its file-level <testsuite> after the file it already gives.
  if (file) return [file, ...suites.filter((s) => s && projectPath(s, root) !== file)].join("::");
  return classname ?? suites.filter(Boolean).join("::");
}

// node --test runs compiled JS (dist-test/test/x.test.js): name the source it
// came from, so a rebuild into another directory doesn't change the id. A
// test written in JS (no .ts beside it) keeps its own name.
function projectPath(file, root) {
  const rel = (root && path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join("/").replace(/(^|\/)dist-test\//, "$1");
  if (!rel.endsWith(".js")) return rel;
  const ts = rel.replace(/\.js$/, ".ts");
  return root && existsSync(path.join(root, rel)) && !existsSync(path.join(root, ts)) ? rel : ts;
}

function attrs(raw) {
  const out = {};
  for (const m of raw.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = unescape(m[2]);
  return out;
}

const unescape = (s) =>
  s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e) => {
    const named = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[e.toLowerCase()];
    if (named) return named;
    return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });

// ---------- go test -json ----------

// One event per line. A test's last pass/fail/skip event settles it; package
// events (no Test field) are left out: a package with no test files reports
// "skip", and that isn't a test.
export function goJsonTests(text) {
  const status = new Map();
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e.Test || !["pass", "fail", "skip"].includes(e.Action)) continue;
    status.set(`${e.Package}::${normalizeName(e.Test)}`, e.Action === "skip" ? "skipped" : "run");
  }
  return [...status].map(([id, s]) => ({ id, status: s }));
}

// The text `go test -v` would have printed, from a -json report: the Makefile
// shows it so a person (or an agent) reads the run as usual.
export function goJsonOutput(text) {
  let out = "";
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line);
      if (e.Action === "output" || e.Action === "build-output") out += e.Output;
    } catch {
      // a line the test binary printed outside the JSON stream
    }
  }
  return out;
}

// What plain `go test` (without -v) would have printed, from a -json report:
// build errors, each failing test's own output, then one line per package
// (ok, FAIL, or no test files). A passing run reads as a short list.
export function goJsonSummary(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // a line the test binary printed outside the JSON stream
    }
  }
  const failed = new Set(events.filter((e) => e.Test && e.Action === "fail").map((e) => `${e.Package}\0${e.Test}`));
  let out = "";
  for (const e of events) {
    if (e.Action === "build-output") out += e.Output;
    else if (e.Action !== "output") continue;
    else if (e.Test) {
      if (failed.has(`${e.Package}\0${e.Test}`) && !/^=== (RUN|PAUSE|CONT|NAME)/.test(e.Output)) out += e.Output;
    } else if (e.Output !== "PASS\n") out += e.Output;
  }
  return out;
}

// ---------- test names ----------

// The name part of a test id, as the lock records it: the name as the runner
// reports it. Each parameterized case (test_x[parent], TestX/case) is locked on
// its own, so dropping one case is caught. A name with a generated part (a
// timestamp, a random seed) changes every run and shows up as removed: give
// such cases fixed names rather than loosening the id.
export function normalizeName(name) {
  return name;
}
