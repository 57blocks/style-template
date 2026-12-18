#!/usr/bin/env node
// Claude Code hook: puts the project's agent rules back in front of the agent
// where AGENTS.md alone doesn't reach.
//
//   SessionStart (matcher "compact")  after the context is compacted, the rules
//                                     loaded at the start may have been summarized
//                                     away; print them again (plain stdout).
//   SubagentStart (--subagent)        a subagent starts without the session's
//                                     instructions; hand it the rules as
//                                     additionalContext (JSON on stdout).
//
// The rules are the style-template section of the project's AGENTS.md (between
// its markers), or the whole AGENTS.md when it has no section (the template
// itself). verify keeps both under the size Claude Code shows from a hook
// whole (10,000 characters); anything longer would be cut to a preview.
//
// Other agents don't run these hooks; they read AGENTS.md as usual.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { PROJECT } from "./lib/context.mjs";

const MARK = "<!-- style-template:rules -->";
const END = "<!-- /style-template:rules -->";

const root = process.env.CLAUDE_PROJECT_DIR ?? PROJECT.root;
const file = path.join(root, "AGENTS.md");
if (!existsSync(file)) process.exit(0);

const text = readFileSync(file, "utf8");
const start = text.indexOf(MARK);
const end = start >= 0 ? text.indexOf(END, start) : -1;
const rules = (start >= 0 && end > start ? text.slice(start + MARK.length, end) : text).trim();
const note = "These are this project's rules for agents (from AGENTS.md), repeated here so they stay in view.";

if (process.argv.includes("--subagent")) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: `${note}\n\n${rules}` } }));
} else {
  console.log(`${note}\n\n${rules}`);
}
