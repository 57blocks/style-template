#!/usr/bin/env node
// Prints what `go test` would have shown, from a `go test -json` report: one
// line per package and the output of each failing test (`--verbose`: everything
// `go test -v` prints). The Makefile's Go test target writes the JSON report for
// BE-026 (check-tests.mjs) and calls this so the run still reads as usual.
//
// Usage: node tooling/scripts/go-test-text.mjs <report.jsonl> [--verbose]

import { existsSync, readFileSync } from "node:fs";

import { goJsonOutput, goJsonSummary } from "./lib/test-reports.mjs";

const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
const render = process.argv.includes("--verbose") ? goJsonOutput : goJsonSummary;
if (file && existsSync(file)) process.stdout.write(render(readFileSync(file, "utf8")));
