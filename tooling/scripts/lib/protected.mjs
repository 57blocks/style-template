// Matches repo-relative paths against rules/protected.json.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// "**" matches any number of path segments, "*" anything within one segment.
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function loadProtected(root) {
  // A project keeps its list in .style/, the template in rules/.
  const file = [".style/protected.json", "rules/protected.json"].map((f) => path.join(root, f)).find(existsSync);
  const { paths } = file ? JSON.parse(readFileSync(file, "utf8")) : { paths: [] };
  const rules = paths.map((p) => ({ glob: p, re: globToRegExp(p) }));
  return (rel) => rules.find((r) => r.re.test(rel.split(path.sep).join("/")))?.glob ?? null;
}
