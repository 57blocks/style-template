#!/usr/bin/env node
// style level: read and change rule levels (levels.json) without editing JSON.
//
//   style level                       the rules turned down, with reason and date
//   style level --all                 every rule, with its title
//   style level <ids> <level> [--reason=<why>] [--until=YYYY-MM-DD | --for=<n>d]
//   style level --baseline            regenerate the file from today's findings:
//                                     every failing rule listed at error with its
//                                     count, every other entry gone
//
// <ids> is one or more rule ids or globs (BE-002, BE-00*, STY-*). <level> is
// error, warn or off. error removes the entry: the default needs no reason.
// warn and off need a reason; an entry that has one keeps it unless --reason is
// given. --until sets the expiry, --for counts days from today, --no-until
// drops it.
//
// Changing a level is a person's decision: the protect hook refuses this command
// with arguments from an agent, like any other edit to levels.json.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { configFile, configName, PKG, PROJECT } from "./lib/context.mjs";
import { sortLevels } from "./lib/levels.mjs";
import { GENERATED, measure, measuredLevels } from "./lib/measure.mjs";
import { globToRegExp } from "./lib/protected.mjs";

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const today = opt("today") ?? new Date().toISOString().slice(0, 10);
const LEVELS = ["error", "warn", "off"];
const CATALOG = JSON.parse(readFileSync(path.join(PKG, "rules/rules.json"), "utf8")).rules;
const FILE = configFile("levels.json");
const NAME = configName("levels.json");

const fail = (msg) => {
  console.error(`style level: ${msg}`);
  process.exit(2);
};

const raw = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
const positional = args.filter((a) => !a.startsWith("--"));

const KNOWN = /^--(all|baseline|no-until|(reason|until|for|today)=.*)$/;
const unknown = args.filter((a) => a.startsWith("--") && !KNOWN.test(a));
if (unknown.length) fail(`unknown option ${unknown.join(", ")}. Options: --all, --baseline, --reason=, --until=, --for=, --no-until.`);

if (args.includes("--baseline")) baseline();
else if (positional.length === 0) list(args.includes("--all"));
else set(positional);

// --until, or --for counted from today; undefined when neither is given.
function untilOption(defaultDays) {
  const days = opt("for") ?? (defaultDays === undefined ? undefined : String(defaultDays));
  let until = opt("until");
  if (days !== undefined && until === undefined) {
    if (!/^\d+d?$/.test(days)) fail(`--for takes a number of days, like --for=30d (got "${days}").`);
    until = new Date(Date.parse(`${today}T00:00:00Z`) + Number.parseInt(days, 10) * 86_400_000).toISOString().slice(0, 10);
  }
  if (until !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(until)) fail(`--until takes YYYY-MM-DD (got "${until}").`);
  if (until !== undefined && until < today) fail(`--until ${until} is in the past.`);
  return until;
}

// The file as init writes it from today's findings: every failing rule listed
// at error with its count, nothing else, no dates. What it replaces is listed.
function baseline() {
  console.log("style level: running the checks…");
  const measured = measure(PROJECT.root);
  const next = { ...Object.fromEntries(Object.entries(raw).filter(([k]) => k.startsWith("$"))), ...measuredLevels(measured, (id) => Boolean(CATALOG[id]), today) };
  const ids = new Set([...Object.keys(raw), ...Object.keys(next)].filter((k) => !k.startsWith("$")));
  const changes = [];
  for (const id of [...ids].sort()) {
    const [a, b] = [raw[id], next[id]];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    const count = `${String(measured.get(id))} finding${measured.get(id) === 1 ? "" : "s"}`;
    if (!b) changes.push(`${id}: entry removed, no findings${a.level !== "error" ? ` (was ${a.level})` : ""}`);
    else if (!a) changes.push(`${id}: listed at error (${count})`);
    else changes.push(`${id}: ${a.level === "error" ? "count updated" : `${a.level} → error`} (${count})${GENERATED.test(String(a.reason)) ? "" : `, replacing "${a.reason}"`}`);
  }
  writeFileSync(FILE, `${JSON.stringify(sortLevels(next), null, 2)}\n`);
  if (changes.length === 0) console.log(`style level: ${NAME} already matches today's findings.`);
  else console.log(`style level: ${NAME} regenerated from today's findings\n${changes.map((c) => `  ${c}`).join("\n")}`);
  console.log(measured.size === 0 ? "No findings: every rule passes." : "Every listed rule is at error. To defer one: style level <id> warn --reason=\"why\" [--for=90d].");
}

function list(all) {
  const rows = Object.keys(CATALOG)
    .sort()
    .map((id) => {
      const e = raw[id];
      const expired = e?.until && e.level !== "error" && e.until < today;
      return { id, level: e && !expired ? e.level : "error", note: e ? (expired ? `expired ${e.until}: back at error` : [e.until && `until ${e.until}`, e.reason].filter(Boolean).join(": ")) : all ? CATALOG[id].title : "" };
    })
    .filter((r) => all || r.level !== "error" || r.note);
  if (rows.length === 0) console.log(`Every rule is at error (${NAME} turns none down).`);
  for (const r of rows) console.log(`${r.id.padEnd(7)}  ${r.level.padEnd(5)}  ${r.note}`);
  if (!all) console.log(`\n${String(Object.keys(CATALOG).length - rows.length)} other rules at error. --all lists every rule.`);
}

function set(pos) {
  const level = pos.at(-1);
  if (!LEVELS.includes(level)) fail(`the last argument is the level: error, warn or off (got "${level}").`);
  const patterns = pos.slice(0, -1);
  if (patterns.length === 0) fail("name the rules: style level <ids> <level>, e.g. style level BE-002 BE-003 warn --reason=…");
  const ids = new Set();
  for (const p of patterns) {
    const re = globToRegExp(p.toUpperCase());
    const hit = Object.keys(CATALOG).filter((id) => re.test(id));
    if (hit.length === 0) fail(`no rule matches ${p}. Rule ids look like BE-002 or STY-004; \`style level --all\` lists them.`);
    for (const id of hit) ids.add(id);
  }
  const reason = opt("reason");
  const until = untilOption();

  const changes = [];
  for (const id of [...ids].sort()) {
    const before = raw[id];
    if (level === "error") {
      if (before) {
        delete raw[id];
        changes.push(`${id}: ${before.level} → error`);
      }
      continue;
    }
    // A generated reason is a count, not a decision: lowering needs a real one.
    const why = reason ?? (GENERATED.test(String(before?.reason ?? "")) ? undefined : before?.reason);
    if (!String(why ?? "").trim()) fail(`${id} at ${level} needs a reason: --reason="why the project isn't ready for it".`);
    const entry = { level, reason: why };
    const keepUntil = args.includes("--no-until") ? undefined : (until ?? before?.until);
    if (keepUntil) entry.until = keepUntil;
    if (JSON.stringify(before) !== JSON.stringify(entry)) {
      raw[id] = entry;
      changes.push(`${id}: ${before?.level ?? "error"} → ${level}${entry.until ? ` until ${entry.until}` : ""}`);
    }
  }
  if (changes.length === 0) {
    console.log("style level: nothing to change.");
    return;
  }
  writeFileSync(FILE, `${JSON.stringify(sortLevels(raw), null, 2)}\n`);
  console.log(`style level: ${NAME}\n${changes.map((c) => `  ${c}`).join("\n")}`);
}
