// Rule levels: a project turns a rule down while it isn't ready for it.
//
// rules/levels.json maps a rule id to { level, reason, until }:
//   error  the default: a finding fails the check;
//   warn   the finding is reported and doesn't fail;
//   off    the rule isn't checked.
// Anything below error needs a reason. `until` (YYYY-MM-DD) is optional; once
// it has passed the rule is back at error and the check says so, so "off for
// now" can't quietly become "off for good". The file is protected: changing it
// is a reviewed decision, never an agent's way to get a gate to pass.
//
// The lint scripts call report() last. `--levels=<file>` reads another file;
// `--all-rules` ignores levels (the template's own self-test runs every rule).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { configFile } from "./context.mjs";
import { formatGrouped, formatLines, linesFormat } from "./format.mjs";

const LEVELS = new Set(["error", "warn", "off"]);
const RULE_ID = /^(?:STY|BE|REV)-\d{3}$/;

// The levels in effect, and the problems with the file itself.
export function loadLevels(args = process.argv.slice(2), today = new Date().toISOString().slice(0, 10)) {
  const levels = new Map();
  const problems = [];
  if (args.includes("--all-rules")) return { levels, problems, file: null };
  const given = args.find((a) => a.startsWith("--levels="));
  const file = given ? path.resolve(given.slice("--levels=".length)) : configFile("levels.json");
  if (!existsSync(file)) return { levels, problems, file };
  const rel = path.relative(process.cwd(), file);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    problems.push({ file: rel, line: 1, native: "levels", message: `levels: ${rel} is not valid JSON: ${e.message}` });
    return { levels, problems, file };
  }
  for (const [id, v] of Object.entries(raw)) {
    if (id.startsWith("$")) continue;
    const where = { file: rel, line: 1, native: "levels" };
    if (!RULE_ID.test(id)) {
      problems.push({ ...where, message: `levels: "${id}" is not a rule id` });
      continue;
    }
    if (!v || !LEVELS.has(v.level)) {
      problems.push({ ...where, message: `levels: ${id} has level ${JSON.stringify(v?.level)}; want error, warn or off` });
      continue;
    }
    if (v.level !== "error" && !String(v.reason ?? "").trim()) {
      problems.push({ ...where, message: `${id}: levels sets it to ${v.level} with no reason. Say why the project isn't ready for this rule.` });
      continue;
    }
    if (v.until !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(v.until))) {
      problems.push({ ...where, message: `levels: ${id} has until ${JSON.stringify(v.until)}; want YYYY-MM-DD` });
      continue;
    }
    if (v.until !== undefined && v.level !== "error" && v.until < today) {
      problems.push({ ...where, message: `${id}: its ${v.level} level expired on ${v.until} and the rule is back at error. Make it pass, or extend the date with a new reason.` });
      continue;
    }
    levels.set(id, { level: v.level, reason: v.reason, until: v.until });
  }
  return { levels, problems, file };
}

// levels.json as written: $-keys ($comment) first, then the rules by id.
export function sortLevels(levels) {
  const keys = Object.keys(levels);
  return Object.fromEntries([...keys.filter((k) => k.startsWith("$")), ...keys.filter((k) => !k.startsWith("$")).sort()].map((k) => [k, levels[k]]));
}

// The expiry of each rule at warn, for the grouped output.
export const untilOf = (levels) => new Map([...levels].filter(([, v]) => v.level === "warn" && v.until).map(([id, v]) => [id, v.until]));

const ruleOf = (f) => f.message.match(/^((?:STY|BE)-\d{3})\b/)?.[1] ?? null;

// Applies the levels to findings, prints them, and exits: 1 if any finding is at error.
export function report(findings, { json, args = process.argv.slice(2) } = {}) {
  const { levels, problems } = loadLevels(args);
  const shown = [...problems.map((p) => ({ ...p, level: "error" }))];
  for (const f of findings) {
    const level = levels.get(ruleOf(f))?.level ?? "error";
    if (level !== "off") shown.push({ ...f, level });
  }
  if (json) console.log(JSON.stringify(shown));
  else if (linesFormat(args)) {
    if (shown.length) console.error(formatLines(shown));
  } else if (shown.length) console.error(formatGrouped(shown, { until: untilOf(levels) }));
  process.exit(shown.some((f) => f.level === "error") ? 1 : 0);
}
