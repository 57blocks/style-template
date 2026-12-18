// Tests for tooling/scripts/agents-hook.mjs: the rules again after compaction
// and for subagents. node --test tooling/scripts/agents-hook.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents-hook.mjs");

function project(agents) {
  const root = mkdtempSync(path.join(tmpdir(), "agents-hook-"));
  if (agents !== undefined) writeFileSync(path.join(root, "AGENTS.md"), agents);
  return root;
}
const hook = (root, ...args) => spawnSync("node", [HOOK, ...args], { encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: root } });

const WITH_SECTION = "# Team notes\n\nOur own text.\n\n<!-- style-template:rules -->\n## Backend rules (style-template)\n\n- Run the gate.\n<!-- /style-template:rules -->\n\nMore of our own.\n";

test("after compaction it prints only the style-template section", () => {
  const r = hook(project(WITH_SECTION));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /## Backend rules \(style-template\)\n\n- Run the gate\./);
  assert.doesNotMatch(r.stdout, /Our own text|More of our own|style-template:rules/);
});

test("for a subagent it is additionalContext in the SubagentStart shape", () => {
  const out = JSON.parse(hook(project(WITH_SECTION), "--subagent").stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "SubagentStart");
  assert.match(out.hookSpecificOutput.additionalContext, /- Run the gate\./);
});

test("an AGENTS.md with no section is printed whole (the template itself)", () => {
  const r = hook(project("# AGENTS.md — code rules\n\n- Layout: rules/ first.\n"));
  assert.match(r.stdout, /# AGENTS\.md — code rules\n\n- Layout: rules\/ first\./);
});

test("no AGENTS.md: nothing to add", () => {
  const r = hook(project(undefined), "--subagent");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
