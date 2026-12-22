#!/usr/bin/env node
// Claude Code PreToolUse hook: refuses edits to the files in rules/protected.json.
//
// Exit 2 blocks the tool call and shows the message to the agent. File tools
// (Edit, Write, MultiEdit, NotebookEdit) are checked by path. Bash is checked
// by a heuristic: a command that names a protected path and also writes
// (redirect, sed -i, mv, cp, rm, an inline script...) is refused. It can't
// catch every shell trick; CODEOWNERS review is the backstop.
//
// A deliberate rule change: start the session with STYLE_RULE_CHANGE=1. The
// agent can't set that for itself; hooks run with Claude Code's environment.

import { readFileSync } from "node:fs";
import path from "node:path";

import { PROJECT } from "./lib/context.mjs";
import { loadProtected } from "./lib/protected.mjs";

if (process.env.STYLE_RULE_CHANGE === "1") process.exit(0);

const ROOT = process.env.CLAUDE_PROJECT_DIR ?? PROJECT.root;
const match = loadProtected(ROOT);
const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const tool = input.tool_name ?? "";
const ti = input.tool_input ?? {};

const WRITES = [/(^|[^<>&0-9])>>?\s*\S/, /\bsed\s+(-\w*\s+)*-i/, /\bperl\s+-\w*i/, /\btee\b/, /\b(mv|cp|rm|truncate|install|ln)\s/, /\b(python3?|node|ruby)\s+(-[ce]|-\s|<<)/, /<<\s*['"]?\w+/, /\bgit\s+(checkout|restore|apply|stash)\b/];

function refuse(rel, glob) {
  process.stderr.write(
    `BLOCKED: ${rel} is protected (protected.json: "${glob}"). It defines what passing means, ` +
      "so changing it to get a gate to pass is not allowed. Fix the code instead. If the rule itself is " +
      "wrong, stop and tell the person: a rule change is a reviewed change made on purpose.\n",
  );
  process.exit(2);
}

const rel = (p) => path.relative(ROOT, path.resolve(input.cwd ?? ROOT, p));

if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
  const file = ti.file_path ?? ti.notebook_path;
  if (file) {
    const r = rel(file);
    const glob = !r.startsWith("..") && match(r);
    if (glob) refuse(r, glob);
  }
} else if (tool === "Bash") {
  const cmd = String(ti.command ?? "");
  // `style level <ids> <level>` writes levels.json without naming it; listing is fine.
  if (/\bstyle\s+(?:--\s+)?level\s+(?!--all\b)[^\s|;&]/.test(cmd) || /\blevel\.mjs\s+(?!--all\b)[^\s|;&]/.test(cmd)) {
    process.stderr.write(
      "BLOCKED: `style level` with arguments changes levels.json, which is protected. Turning a rule down " +
        "to get a gate to pass is not allowed. Fix the code instead, or tell the person which rule blocks you and why.\n",
    );
    process.exit(2);
  }
  // `style lock --accept-removals` takes tests out of the tests lock without
  // naming it. Adding to a lock only tightens the check; taking out loosens it.
  if (/--accept-removals\b/.test(cmd) && /\bstyle\b|check-tests/.test(cmd)) {
    process.stderr.write(
      "BLOCKED: --accept-removals takes tests out of the tests lock, which is protected. Removing a test is a person's " +
        "call: restore the test, or tell the person which tests no longer run and why they should go.\n",
    );
    process.exit(2);
  }
  if (WRITES.some((re) => re.test(cmd))) {
    for (const token of cmd.split(/[\s'"`;|&()<>=]+/).filter((t) => t.includes("/") || t.includes("."))) {
      const r = rel(token);
      const glob = !r.startsWith("..") && match(r);
      if (glob) refuse(r, glob);
    }
  }
}
process.exit(0);
