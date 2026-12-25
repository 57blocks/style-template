// A Mocha reporter that writes the run as JUnit XML, for the tests check
// (BE-026, `style tests`), and prints Mocha's spec output as usual. Mocha's
// own xunit reporter names no file, so a test outside a describe has no
// suite. Init's style:test script names this one on the command line, so the
// project's .mocharc stays as it is:
//
//   STYLE_JUNIT_FILE=<report> mocha --reporter <this file>
//
// Each test is named by its file's absolute path, which the check cuts back to
// the project, and its describe blocks and title; a pending test is <skipped/>.
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

// The project's Mocha, which is running this reporter.
const Mocha = require(require.resolve("mocha", { paths: [process.cwd()] }));

const escape = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

class JunitReporter extends Mocha.reporters.Spec {
  constructor(runner, options) {
    super(runner, options);
    const file = process.env.STYLE_JUNIT_FILE;
    if (!file) throw new Error("mocha-junit.cjs: set STYLE_JUNIT_FILE to the report's path");
    const outputFile = path.resolve(file);
    const byFile = new Map();
    const add = (test, state) => {
      if (test.type === "hook") return;
      const name = test.titlePath().join(" › ");
      const cases = byFile.get(test.file ?? "") ?? byFile.set(test.file ?? "", []).get(test.file ?? "");
      cases.push({ name, state });
    };
    runner.on("pass", (t) => add(t, "pass"));
    runner.on("fail", (t) => add(t, "fail"));
    runner.on("pending", (t) => add(t, "skip"));
    runner.once("end", () => {
      const suites = [...byFile].map(([file, cases]) => {
        const lines = cases.map(({ name, state }) => {
          const open = `<testcase classname="${escape(file)}" name="${escape(name)}"`;
          if (state === "skip") return `    ${open}><skipped/></testcase>`;
          if (state === "fail") return `    ${open}><failure/></testcase>`;
          return `    ${open}/>`;
        });
        return [`  <testsuite name="${escape(file)}" tests="${String(lines.length)}">`, ...lines, "  </testsuite>"].join("\n");
      });
      mkdirSync(path.dirname(outputFile), { recursive: true });
      writeFileSync(outputFile, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`);
    });
  }
}

module.exports = JunitReporter;
