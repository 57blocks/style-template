// A Jest reporter that writes the run as JUnit XML, for the tests check
// (BE-026, `style tests`). Jest has none built in. In a Jest config:
//
//   reporters: ["default", ["<rootDir>/<to the repo>/.style/node_modules/style-template/tooling/reporters/jest-junit.cjs",
//                           { outputFile: "<to the repo>/.style/.gates/reports/ts/<package>.xml" }]]
//
// outputFile is relative to the config's rootDir. Each test is named by its
// file's absolute path, which the check cuts back to the project, and its
// describe blocks and title; a skipped, pending or todo test is <skipped/>.
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const SKIPPED = new Set(["skipped", "pending", "todo", "disabled"]);

const escape = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

class JunitReporter {
  constructor(globalConfig, options = {}) {
    if (!options.outputFile) throw new Error("jest-junit.cjs: set outputFile in the reporter's options");
    this.outputFile = path.resolve(globalConfig.rootDir, options.outputFile);
  }

  onRunComplete(_contexts, results) {
    const suites = results.testResults.map((file) => {
      const cases = file.testResults.map((test) => {
        const open = `<testcase classname="${escape(file.testFilePath)}" name="${escape([...test.ancestorTitles, test.title].join(" › "))}"`;
        if (SKIPPED.has(test.status)) return `    ${open}><skipped/></testcase>`;
        if (test.status === "failed") return `    ${open}><failure/></testcase>`;
        return `    ${open}/>`;
      });
      return [`  <testsuite name="${escape(file.testFilePath)}" tests="${String(cases.length)}">`, ...cases, "  </testsuite>"].join("\n");
    });
    mkdirSync(path.dirname(this.outputFile), { recursive: true });
    writeFileSync(this.outputFile, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`);
  }
}

module.exports = JunitReporter;
