#!/usr/bin/env node
// Generates rules/ENFORCEMENT.md: for every rule and every language it covers,
// what enforces it (the native lint rule and the file that turns it on, or the
// contract helper), where a fixture proves it fires, and where an
// expect-clean fixture proves it stays quiet. Built from rules/rules.json, the
// fixture markers and the helper table, so it can't drift from them: verify
// runs this with --check and fails when the page is out of date. It writes the
// page in English and in Chinese (ENFORCEMENT.zh-CN.md) from the same data.
//
// Usage: node tooling/scripts/enforcement.mjs [--check]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { loadLevels } from "./lib/levels.mjs";
import { CONTRACT_FILES, expectations, HELPER_RULES, ROOT, RUNTIME_FIXTURES, STACKS, walk } from "./lib/rules-data.mjs";

const OUT = { en: "rules/ENFORCEMENT.md", zh: "rules/ENFORCEMENT.zh-CN.md" };
const { rules: RULES } = JSON.parse(readFileSync(path.join(ROOT, "rules/rules.json"), "utf8"));
const LANGS = ["go", "python", "ts", "java", "kotlin", "sql", "api", "jobs"];
const STRINGS = {
  en: {
    langs: { go: "Go", python: "Python", ts: "TypeScript", java: "Java", kotlin: "Kotlin", sql: "SQL", api: "API spec", jobs: "Jobs" },
    title: "# How each rule is enforced",
    switch: "[中文版](ENFORCEMENT.zh-CN.md)",
    intro: [
      "For every rule and every language it covers: what enforces it, where a fixture",
      "proves it fires (an `expect:` marker, or a broken implementation that fails",
      "its contract test), and where an `expect-clean:` fixture proves it stays quiet",
      "on code it once flagged by mistake. Why each rule exists is in",
      "[RULES.md](RULES.md). Any finding can be suppressed only with the rule id and",
      "a reason (STY-004); rules with their own escape say so below.",
    ],
    header: "| Language | Enforced by | Proven to fire | Kept clean |",
    escape: "Escape: ",
    review: () => "Checked in review, not by a tool: see [REVIEW.md](REVIEW.md) and `style review`.",
    golden: "golden",
    more: (n, where) => `and ${String(n)} more in ${where}`,
    level: (l) => `Level in this project: **${l.level}**. ${l.reason}${l.until ? ` Until ${l.until}.` : ""} See [levels.json](levels.json).`,
    ruleTitle: (rule) => rule.title,
    ruleEscape: (rule) => rule.escape,
  },
  zh: {
    langs: { go: "Go", python: "Python", ts: "TypeScript", java: "Java", kotlin: "Kotlin", sql: "SQL", api: "API 规范", jobs: "定时任务" },
    title: "# 每条规则如何落地",
    switch: "[English](ENFORCEMENT.md)",
    intro: [
      "每条规则在它覆盖的每种语言里：由什么执行；哪个反面用例证明它会触发（一个",
      "`expect:` 标记，或一个让契约测试失败的错误实现）；哪个 `expect-clean:` 用例证明",
      "它在曾经误报过的正确代码上保持沉默。每条规则为什么存在，见",
      "[RULES.zh-CN.md](RULES.zh-CN.md)。任何检查结果只能用规则编号加理由来压制",
      "（STY-004）；有专门放行方式的规则会在下面注明。",
    ],
    header: "| 语言 | 由什么执行 | 证明会触发 | 证明不误报 |",
    escape: "放行方式：",
    review: () => "由评审检查，不由工具检查：见 [REVIEW.zh-CN.md](REVIEW.zh-CN.md) 和 `style review`。",
    golden: "正确实现",
    more: (n, where) => `另有 ${String(n)} 条，见 ${where}`,
    level: (l) => `本项目中的级别：**${l.level}**：${l.reason}${l.until ? `（到 ${l.until} 为止）` : ""}。见 [levels.json](levels.json)。`,
    ruleTitle: (rule) => rule.title_zh ?? rule.title,
    ruleEscape: (rule) => rule.escape_zh ?? rule.escape,
  },
};
const RUNTIME_STACK = { go: "go", python: "python", ts: "ts", java: "java" };

// Config files that turn native rules on, per language, most specific first.
const CONFIGS = {
  go: ["stacks/go/.golangci.yml"],
  python: ["stacks/python/pyproject.toml"],
  ts: ["stacks/ts/eslint.config.mjs"],
  java: ["stacks/jvm/config/checkstyle.xml", "stacks/jvm/config/pmd.xml", "stacks/jvm/build.gradle.kts"],
  kotlin: ["stacks/jvm/config/detekt.yml", "stacks/jvm/build.gradle.kts"],
  sql: [],
  api: [],
  jobs: [],
};
const TOOL_FILES = {
  "migration-checksum": "tooling/scripts/check-migrations.mjs",
  "jobs:": "tooling/scripts/check-jobs.mjs",
  "api-tests:": "tooling/scripts/check-api-tests.mjs",
  "test-lock": "tooling/scripts/check-tests.mjs",
};

const read = (f) => (existsSync(path.join(ROOT, f)) ? readFileSync(path.join(ROOT, f), "utf8") : "");
const link = (file, line) => `[${path.basename(file)}${line ? `:${String(line)}` : ""}](../${file}${line ? `#L${String(line)}` : ""})`;
const sgRuleFiles = Object.fromEntries(
  walk(path.join(ROOT, "tooling/ast-grep/rules"))
    .map((f) => [readFileSync(f, "utf8").match(/^id:\s*(\S+)/m)?.[1], path.relative(ROOT, f)])
    .filter(([id]) => id),
);

// Where a native rule is turned on.
function source(lang, native) {
  if (sgRuleFiles[native]) return `ast-grep \`${native}\` (${link(sgRuleFiles[native])})`;
  for (const [prefix, file] of Object.entries(TOOL_FILES)) if (native.startsWith(prefix)) return `\`${native}\` (${link(file)})`;
  if (native === "prettier") return `Prettier (${link("stacks/ts/.prettierrc.json")})`;
  if (native.startsWith("squawk:")) return `squawk \`${native.slice("squawk:".length)}\``;
  if (native === "ImportControl") return `Checkstyle \`ImportControl\` (${link("stacks/jvm/config/import-control.xml")})`;
  if (native.startsWith("importlinter:")) return `import-linter contract \`${native.slice("importlinter:".length)}\` (${link("stacks/python/pyproject.toml")})`;
  const file = CONFIGS[lang].find((f) => read(f).includes(native.split("/").at(-1) ?? native)) ?? CONFIGS[lang][0];
  return file ? `\`${native}\` (${link(file)})` : `\`${native}\``;
}

// Lines in a stack's files that call one of the helpers.
function calls(files, helpers, { bare = false } = {}) {
  const out = [];
  for (const f of files) {
    readFileSync(f, "utf8")
      .split("\n")
      .forEach((l, i) => {
        // A call, not the helper's own definition (func X(, def x(, function x(, static … x().
        // A broken fixture may pass the helper as a value (a parametrized table), so there a bare name counts.
        const called = helpers.some((h) => new RegExp(bare ? String.raw`\b${h}\b` : String.raw`\b${h}\s*\(`).test(l));
        const defined = helpers.some((h) => new RegExp(String.raw`(\b(func|def|function)\s+|\bstatic\s+[\w<>?, ]+\s+)${h}\s*\(`).test(l));
        if (called && !defined) out.push({ file: path.relative(ROOT, f), line: i + 1 });
      });
  }
  return out;
}

function runtimeCell(rule, stack, golden) {
  const s = STACKS[stack];
  const helpers = Object.entries(HELPER_RULES)
    .filter(([key, ids]) => ids.includes(rule) && s[key])
    .map(([key]) => s[key]);
  if (helpers.length === 0) return null;
  const tests = calls(walk(path.join(ROOT, s.dir)).filter((f) => s.file.test(path.basename(f))), helpers);
  const broken = [...new Set(calls(walk(path.join(ROOT, RUNTIME_FIXTURES[stack])), helpers, { bare: true }).map((c) => c.file))].sort();
  return {
    by: `${helpers.map((h) => `\`${h}\``).join(", ")} (${link(CONTRACT_FILES[stack])}); ${golden}: ${tests.slice(0, 2).map((t) => link(t.file, t.line)).join(", ") || "—"}`,
    fires: broken.map((f) => link(f)).join(", ") || "—",
  };
}

const marks = expectations();
// The project's rule levels (rules/levels.json), shown on the rules turned down.
const { levels: LEVELS } = loadLevels([]);
const cell = (list) => (list.length ? list.slice(0, 3).map((m) => link(m.file, m.line)).join(", ") + (list.length > 3 ? ` (+${String(list.length - 3)})` : "") : "—");

function render(L) {
  const t = STRINGS[L];
  const lines = [
    t.title,
    "",
    t.switch,
    "",
    "<!-- Generated by tooling/scripts/enforcement.mjs from rules/rules.json, the fixture markers",
    "     and the contract helpers. Do not edit: run `make enforcement`. `make verify` fails when",
    "     this page is out of date. -->",
    "",
    ...t.intro,
    "",
  ];
  for (const [id, rule] of Object.entries(RULES)) {
    lines.push(`## ${id}: ${t.ruleTitle(rule)}`, "");
    if (t.ruleEscape(rule)) lines.push(`${t.escape}${t.ruleEscape(rule)}`, "");
    if (LEVELS.has(id)) lines.push(t.level(LEVELS.get(id)), "");
    if (rule.enforcement === "review") {
      lines.push(t.review(id), "");
      continue;
    }
    lines.push(t.header, "|---|---|---|---|");
    for (const lang of LANGS) {
      const natives = rule.native[lang];
      if (!natives) continue;
      const fire = marks.filter((m) => m.sty === id && m.lang === lang && !m.clean);
      const clean = marks.filter((m) => m.sty === id && m.lang === lang && m.clean);
      if (natives.includes("runtime") && RUNTIME_STACK[lang]) {
        const r = runtimeCell(id, RUNTIME_STACK[lang], t.golden);
        lines.push(`| ${t.langs[lang]} | ${r ? r.by : "runtime"} | ${r ? r.fires : "—"} | ${cell(clean)} |`);
        continue;
      }
      const by =
        natives.length > 6
          ? `${natives.slice(0, 6).map((n) => source(lang, n)).join("<br>")}<br>${t.more(natives.length - 6, link(CONFIGS[lang][0] ?? "rules/rules.json"))}`
          : natives.map((n) => source(lang, n)).join("<br>");
      // STY-001 and BE-026 are proven by whole fixtures, not by markers on a line.
      const formatter =
        id === "STY-001"
          ? `${link(`stacks/${lang === "kotlin" || lang === "java" ? "jvm" : lang}/fixtures/unformatted`)}`
          : id === "BE-026"
            ? link("contracts/tests/fixtures/tests.lock")
            : null;
      const kept = id === "BE-026" ? link("contracts/tests/fixtures/clean.lock") : cell(clean);
      lines.push(`| ${t.langs[lang]} | ${by} | ${formatter ?? cell(fire)} | ${kept} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const stale = [];
for (const L of Object.keys(OUT)) {
  const text = render(L);
  if (process.argv.includes("--check")) {
    if (read(OUT[L]) !== text) stale.push(OUT[L]);
  } else {
    writeFileSync(path.join(ROOT, OUT[L]), text);
    console.log(`wrote ${OUT[L]}`);
  }
}
if (stale.length > 0) {
  console.error(`${stale.join(", ")} out of date: run \`make enforcement\` (node tooling/scripts/enforcement.mjs) and commit it.`);
  process.exit(1);
}
