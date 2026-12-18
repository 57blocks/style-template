// What the project's code fails today: findings per rule id from every template
// check, with every rule on (levels ignored). Init's report, `style level
// --baseline` and upgrade read it.

import { spawnSync } from "node:child_process";
import path from "node:path";

import { PKG } from "./context.mjs";

const CHECKS = ["check-sg", "check-api-tests", "check-migrations", "check-sql"];

export function measure(root) {
  const measured = new Map();
  for (const name of CHECKS) {
    const r = spawnSync(process.execPath, [path.join(PKG, "tooling/scripts", `${name}.mjs`), "--json", "--all-rules"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, STYLE_PROJECT: root } });
    let found = [];
    try {
      found = JSON.parse(r.stdout || "[]");
    } catch {
      // A check that can't run (a missing tool) says so on stderr; it counts nothing.
    }
    for (const f of found) {
      const id = f.message.match(/^((?:STY|BE)-\d{3})\b/)?.[1];
      if (id) measured.set(id, (measured.get(id) ?? 0) + 1);
    }
  }
  return measured;
}

// A level written from a measurement says so in its reason; upgrade removes it
// once its rule has no findings. A level a person wrote is never touched.
export const GENERATED = /^\d+ findings? when the (project adopted|rules were upgraded|levels were baselined)/;
export const generatedReason = (n, today, when = "the levels were baselined") => `${String(n)} finding${n === 1 ? "" : "s"} when ${when} on ${today}.`;

// levels.json from a measurement: each failing rule listed at error with its
// count, no date. Nothing is turned down: that is the project's decision, made
// with \`style level <id> warn --reason=…\`.
export function measuredLevels(measured, known, today, when) {
  const out = {};
  for (const [id, n] of [...measured].sort()) if (known(id)) out[id] = { level: "error", reason: generatedReason(n, today, when) };
  return out;
}
