// How findings are shown to a person: grouped by rule, the fix said once, the
// places listed under it, errors before warnings, one summary line.
//
//   ✖ BE-001  A handler never touches the database                  2 errors
//       packages/platform/src/modules/health/health.controller.ts:3
//       packages/facilitator/src/.../discovery-usage.controller.ts:3
//       Fix: Call a service, and keep queries in a repository (…).
//
// STYLE_FORMAT=lines (or --format=lines) keeps one line per finding,
// `file:line: [warning: ]message`: the gate parses that, and it greps well.
// Color only on a terminal, and never with NO_COLOR.

export const linesFormat = (args = process.argv.slice(2)) => process.env.STYLE_FORMAT === "lines" || args.includes("--format=lines");

const ruleOf = (m) => m.match(/^((?:STY|BE)-\d{3})\b/)?.[1] ?? null;

// "BE-001: a handler never touches the database. Call a service…" → head, rest.
function split(message, id) {
  const body = id ? message.slice(id.length).replace(/^:\s*/, "") : message;
  const cut = body.search(/\.\s/);
  const head = cut < 0 ? body.replace(/\.$/, "") : body.slice(0, cut);
  const rest = cut < 0 ? "" : body.slice(cut + 1).trim();
  return { head: head.charAt(0).toUpperCase() + head.slice(1), rest };
}

export function formatLines(findings) {
  return findings.map((f) => `${f.file}:${String(f.line)}: ${f.level === "warn" ? "warning: " : ""}${f.message}`).join("\n");
}

// findings: [{ file, line, message, level }]; until: Map id → date (warn levels);
// skipped: ["API spec: …"]. Returns the text; the caller prints it.
export function formatGrouped(findings, { until = new Map(), skipped = [], color = process.stderr.isTTY && !process.env.NO_COLOR } = {}) {
  const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = paint("31");
  const yellow = paint("33");
  const dim = paint("2");
  const bold = paint("1");

  const groups = new Map();
  for (const f of findings) {
    const id = ruleOf(f.message);
    const key = `${f.level === "warn" ? 1 : 0} ${id ?? "~"}`;
    if (!groups.has(key)) groups.set(key, { id, level: f.level === "warn" ? "warn" : "error", items: [] });
    groups.get(key).items.push(f);
  }

  const out = [];
  for (const key of [...groups.keys()].sort()) {
    const g = groups.get(key);
    const parts = g.items.map((f) => ({ f, ...split(f.message, g.id) }));
    const n = g.items.length;
    const mark = g.level === "warn" ? yellow("⚠") : red("✖");
    const count = g.level === "warn" ? yellow(`${String(n)} warning${n === 1 ? "" : "s"}${until.get(g.id) ? `, warn until ${until.get(g.id)}` : ""}`) : red(`${String(n)} error${n === 1 ? "" : "s"}`);
    const sameText = parts.every((p) => p.head === parts[0].head && p.rest === parts[0].rest);
    if (g.id) out.push(`${mark} ${bold(g.id)}  ${sameText ? parts[0].head : ""}  ${dim("·")} ${count}`.replace(/ {2}(?= {2})/, ""));
    else out.push(`${mark} ${bold("Other")}  ${dim("·")} ${count}`);
    for (const p of parts) out.push(`    ${p.f.file}:${String(p.f.line)}${sameText ? "" : `  ${p.head}${p.rest ? `. ${dim(p.rest)}` : ""}`}`);
    if (sameText && parts[0].rest) out.push(`    ${dim(`Fix: ${parts[0].rest}`)}`);
    out.push("");
  }

  if (skipped.length) out.push(dim(`Skipped: ${skipped.join("; ")}.`));
  const errors = findings.filter((f) => f.level !== "warn").length;
  const warnings = findings.length - errors;
  const ids = (lvl) => [...new Set(findings.filter((f) => (f.level === "warn") === (lvl === "warn")).map((f) => ruleOf(f.message) ?? "other"))].sort().join(", ");
  if (findings.length === 0) out.push(color ? "\x1b[32m✔ No findings.\x1b[0m" : "✔ No findings.");
  else
    out.push(
      [errors ? red(`✖ ${String(errors)} error${errors === 1 ? "" : "s"} (${ids("error")})`) : null, warnings ? yellow(`${String(warnings)} warning${warnings === 1 ? "" : "s"} (${ids("warn")})`) : null]
        .filter(Boolean)
        .join(dim(" · ")) + (errors ? red(": fails.") : dim(": passes (warnings don't fail)")),
    );
  return out.join("\n");
}
