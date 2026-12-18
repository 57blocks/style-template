// Tests for tooling/scripts/rules.mjs: one rule's text instead of all of RULES.md.
// node --test tooling/scripts/rules.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RULES = path.join(HERE, "rules.mjs");
const RULES_MD = readFileSync(path.join(HERE, "../../rules/RULES.md"), "utf8");

const rules = (args, env = {}) => spawnSync("node", [RULES, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("a rule prints its title, why, sections and enforcement, far shorter than RULES.md", () => {
  const r = rules(["be-016"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^# BE-016: /);
  assert.match(r.stdout, /^## Paging \(BE-016\)$/m);
  assert.match(r.stdout, /^## Sorting a paged list \(BE-016\)$/m);
  assert.match(r.stdout, /^## Enforced by$/m);
  assert.ok(r.stdout.length * 10 < RULES_MD.length);
});

test("a static rule gives its reason bullet and its native rules", () => {
  const r = rules(["STY-004"]);
  assert.match(r.stdout, /^## Why\n\n- \*\*STY-004\.\*\*/m);
  assert.match(r.stdout, /- ts: .*eslint-comments\/require-description/);
});

test("a rule explained in a list item or a bold lead paragraph is found there", () => {
  assert.match(rules(["BE-011"]).stdout, /## In RULES\.md\n\n- The same helper then sends the request 10 times/);
  assert.match(rules(["BE-019"]).stdout, /## In RULES\.md\n\n\*\*BE-019: every operation declares/);
});

test("a review rule prints its REVIEW.md section and names the reviewer", () => {
  const r = rules(["REV-004"]);
  assert.match(r.stdout, /^## REV-004: A test asserts the exact value$/m);
  assert.match(r.stdout, /A reviewer: `style review`/);
});

test("several ids print one after another", () => {
  const r = rules(["STY-001", "BE-007"]);
  assert.match(r.stdout, /^# STY-001: [\s\S]*\n---\n\n# BE-007: /m);
});

test("the project's level for a rule is shown", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rules-"));
  mkdirSync(path.join(root, ".style"));
  writeFileSync(path.join(root, ".style/project.json"), "{}");
  writeFileSync(path.join(root, ".style/levels.json"), JSON.stringify({ "BE-016": { level: "warn", reason: "Lists stay internal for now." } }));
  const r = rules(["BE-016"], { STYLE_PROJECT: root });
  assert.match(r.stdout, /^Level in this project: warn\. Lists stay internal for now\.$/m);
});

test("an unknown id or a non-id is an error", () => {
  const r = rules(["BE-999", "nonsense"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no rule BE-999, NONSENSE/);
});

test("no id prints where the rule files are", () => {
  const r = rules([]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /rules\/RULES\.md\n.*rules\/REVIEW\.md\nOne rule: style rules <id>/);
});
