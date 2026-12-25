// A Vitest reporter that writes the run as JUnit XML, for the tests check
// (BE-026, `style tests`). Init's style:test script names it on the command
// line, so the project's Vitest config stays as it is:
//
//   STYLE_JUNIT_FILE=<report> vitest run --reporter=default --reporter=<this file>
//
// Each test is named like Vitest's own JUnit reporter does ("describe > test"),
// with its file's absolute path as the classname, which the check cuts back to
// the project: the id is the same from a workspace package as from the root.
// A skipped or todo test is <skipped/>. Vitest 3 and later call
// onTestRunEnd; Vitest 1 and 2 call onFinished.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const escape = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Vitest 1 and 2: a file's tasks, suites flattened into "describe > test".
function flatten(task, base = "") {
  const name = base ? `${base} > ${task.name}` : task.name;
  if (task.type === "suite") return task.tasks.flatMap((child) => flatten(child, name));
  return [{ name, skipped: task.mode === "skip" || task.mode === "todo", failed: task.result?.state === "fail" }];
}

export default class JunitReporter {
  constructor() {
    const file = process.env.STYLE_JUNIT_FILE;
    if (!file) throw new Error("vitest-junit.mjs: set STYLE_JUNIT_FILE to the report's path");
    this.outputFile = path.resolve(file);
    this.written = false;
  }

  onTestRunEnd(testModules) {
    this.write(
      testModules.map((m) => ({
        file: m.moduleId,
        tests: [...m.children.allTests()].map((t) => {
          const state = t.result().state;
          return { name: t.fullName, skipped: state === "skipped" || t.options.mode === "skip" || t.options.mode === "todo", failed: state === "failed" };
        }),
      })),
    );
  }

  onFinished(files = []) {
    this.write(files.map((f) => ({ file: f.filepath, tests: f.tasks.flatMap((t) => flatten(t)) })));
  }

  write(modules) {
    if (this.written) return;
    this.written = true;
    const suites = modules.map(({ file, tests }) => {
      const cases = tests.map((t) => {
        const open = `<testcase classname="${escape(file)}" name="${escape(t.name)}"`;
        if (t.skipped) return `    ${open}><skipped/></testcase>`;
        if (t.failed) return `    ${open}><failure/></testcase>`;
        return `    ${open}/>`;
      });
      return [`  <testsuite name="${escape(file)}" tests="${String(cases.length)}">`, ...cases, "  </testsuite>"].join("\n");
    });
    mkdirSync(path.dirname(this.outputFile), { recursive: true });
    writeFileSync(this.outputFile, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`);
  }
}
