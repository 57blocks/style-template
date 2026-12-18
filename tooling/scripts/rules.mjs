#!/usr/bin/env node
// One rule's text, so an agent with a finding reads that rule, not the whole of
// RULES.md (tens of thousands of characters).
//
// For each id it prints: the title; why the rule exists (the rule's bullet in
// RULES.md); the RULES.md sections about it (a `#### … (BE-016)` heading); for a
// review rule, its section of REVIEW.md; what enforces it in each language
// (rules.json); and its level when this project has turned it down.
//
// Usage: node tooling/scripts/rules.mjs <id> [<id> ...]
//        node tooling/scripts/rules.mjs        prints where the rule files are
// Exit 2 for an unknown id.

import { readFileSync } from "node:fs";
import path from "node:path";

import { PKG } from "./lib/context.mjs";
import { loadLevels } from "./lib/levels.mjs";

const RULE = /^(?:STY|BE|REV)-\d{3}$/;
const ids = process.argv.slice(2).map((a) => a.toUpperCase());
const read = (f) => readFileSync(path.join(PKG, "rules", f), "utf8");

if (ids.length === 0) {
  console.log(path.join(PKG, "rules/RULES.md"));
  console.log(path.join(PKG, "rules/REVIEW.md"));
  console.log("One rule: style rules <id>, e.g. style rules BE-016.");
  process.exit(0);
}

const catalog = JSON.parse(read("rules.json")).rules;
const unknown = ids.filter((id) => !RULE.test(id) || !catalog[id]);
if (unknown.length) {
  console.error(`rules: no rule ${unknown.join(", ")}. The ids are in ${path.join(PKG, "rules/rules.json")}.`);
  process.exit(2);
}

const rulesMd = read("RULES.md");
const reviewMd = read("REVIEW.md");
const { levels } = loadLevels([]);
console.log(ids.map(ruleText).join("\n\n---\n\n"));

function ruleText(id) {
  const rule = catalog[id];
  const parts = [`# ${id}: ${rule.title}`];
  const level = levels.get(id);
  if (level) parts.push(`Level in this project: ${level.level}. ${level.reason}${level.until ? ` Until ${level.until}.` : ""}`);
  const why = bullets(rulesMd, id);
  if (why.length) parts.push(`## Why\n\n${why.join("\n")}`);
  for (const section of sections(rulesMd, (heading) => heading.startsWith("#### ") && mentions(heading, id))) parts.push(section.replace(/^####/, "##"));
  const found = why.length + parts.length;
  // Rules proven by tests are often explained in a list item "… (BE-010) …" or a
  // paragraph "**BE-019: …**" rather than under a heading of their own.
  if (found <= 2) {
    const more = [...items(rulesMd, id), ...leads(rulesMd, id)];
    if (more.length) parts.push(`## In RULES.md\n\n${more.join("\n\n")}`);
  }
  if (rule.enforcement === "review") parts.push(...sections(reviewMd, (heading) => heading.startsWith(`## ${id}:`)));
  const by = Object.entries(rule.native).map(([lang, natives]) => `- ${lang}: ${natives.join(", ")}`);
  parts.push(by.length ? `## Enforced by\n\n${by.join("\n")}` : "## Enforced by\n\nA reviewer: `style review` (rules/REVIEW.md).");
  return parts.join("\n\n");
}

// The `- **ID.** …` bullets that give a rule's reason, with their continuation lines.
function bullets(text, id) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith(`- **${id}.**`)) continue;
    const bullet = [lines[i]];
    for (let j = i + 1; j < lines.length && lines[j].startsWith("  "); j++) bullet.push(lines[j]);
    out.push(bullet.join("\n"));
  }
  return out;
}

// List items that name the rule as "(ID)", with their continuation lines
// (indented deeper than the item's marker).
function items(text, id) {
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:- |\d+\. )/);
    if (!m) continue;
    const item = [lines[i].trimStart()];
    for (let j = i + 1; j < lines.length && lines[j].trim() && lines[j].match(/^\s*/)[0].length > m[1].length && !/^\s*(?:- |\d+\. )/.test(lines[j]); j++) item.push(lines[j].trim());
    if (item.join(" ").includes(`(${id})`)) out.push(item.join("\n"));
  }
  return out;
}

// Paragraphs that open with the rule in bold: "**ID: …**".
function leads(text, id) {
  return text.split(/\n\s*\n/).filter((p) => p.startsWith(`**${id}:`)).map((p) => p.trim());
}

// Markdown sections whose heading passes `keep`, each up to the next heading of
// the same or a higher level.
function sections(text, keep) {
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const level = lines[i].match(/^(#+) /)?.[1].length;
    if (!level || !keep(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !(lines[end].match(/^(#+) /)?.[1].length <= level)) end++;
    out.push(lines.slice(i, end).join("\n").trim());
  }
  return out;
}

// A heading names the id itself ("(BE-016)", "(BE-008, BE-016, BE-020)").
function mentions(heading, id) {
  return new RegExp(String.raw`\b${id}\b`).test(heading);
}
