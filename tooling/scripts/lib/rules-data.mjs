// Data the rule tooling shares: where each stack keeps its tests and what its
// contract helpers are called (the spec lint), which rules each helper proves,
// and the fixture markers (verify, and the enforcement page generated from both).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Where each stack keeps its tests, and what its helpers are called.
export const STACKS = {
  go: { dir: "stacks/go/internal", file: /_test\.go$/, budget: "AssertQueryBudget", idem: "AssertIdempotent", endpoint: "AssertIdempotentEndpoint", expiry: "AssertKeyExpiry", paging: "AssertPageBounds", owner: "AssertOwnerScoped", routes: "AssertRouteCoverage", roles: "AssertRoleCoverage", rowScope: "AssertRowScoped", filter: "AssertScopedFilter", depthFilter: "AssertDepthFilter", sorted: "AssertSortedPaging", search: "AssertSearchFilter", natural: "AssertNaturallyIdempotent", naturalKey: "AssertNaturalKeyDedup", writeScope: "AssertScopedWrites", tree: "AssertTreeIntegrity", concurrentTree: "AssertConcurrentTreeWrites", roots: "AssertRootRegionWrites", singleFlight: "AssertSingleFlight" },
  python: { dir: "stacks/python/tests", file: /^test_.*\.py$/, budget: "assert_query_budget", idem: "assert_idempotent", endpoint: "assert_idempotent_endpoint", expiry: "assert_key_expiry", paging: "assert_page_bounds", owner: "assert_owner_scoped", routes: "assert_route_coverage", roles: "assert_role_coverage", rowScope: "assert_row_scoped", filter: "assert_scoped_filter", depthFilter: "assert_depth_filter", sorted: "assert_sorted_paging", search: "assert_search_filter", natural: "assert_naturally_idempotent", naturalKey: "assert_natural_key_dedup", writeScope: "assert_scoped_writes", tree: "assert_tree_integrity", concurrentTree: "assert_concurrent_tree_writes", roots: "assert_root_region_writes", singleFlight: "assert_single_flight" },
  ts: { dir: "stacks/ts/test", file: /[.-](test|spec)\.ts$/, budget: "assertQueryBudget", idem: "assertIdempotent", endpoint: "assertIdempotentEndpoint", expiry: "assertKeyExpiry", paging: "assertPageBounds", owner: "assertOwnerScoped", routes: "assertRouteCoverage", roles: "assertRoleCoverage", rowScope: "assertRowScoped", filter: "assertScopedFilter", depthFilter: "assertDepthFilter", sorted: "assertSortedPaging", search: "assertSearchFilter", natural: "assertNaturallyIdempotent", naturalKey: "assertNaturalKeyDedup", writeScope: "assertScopedWrites", tree: "assertTreeIntegrity", concurrentTree: "assertConcurrentTreeWrites", roots: "assertRootRegionWrites", singleFlight: "assertSingleFlight" },
  java: { dir: "stacks/jvm/src/test/java", file: /Test\.java$/, budget: "assertQueryBudget", idem: "assertIdempotent", endpoint: "assertIdempotentEndpoint", expiry: "assertKeyExpiry", paging: "assertPageBounds", owner: "assertOwnerScoped", routes: "assertRouteCoverage", roles: "assertRoleCoverage", rowScope: "assertRowScoped", filter: "assertScopedFilter", depthFilter: "assertDepthFilter", sorted: "assertSortedPaging", search: "assertSearchFilter", natural: "assertNaturallyIdempotent", naturalKey: "assertNaturalKeyDedup", writeScope: "assertScopedWrites", tree: "assertTreeIntegrity", concurrentTree: "assertConcurrentTreeWrites", roots: "assertRootRegionWrites", singleFlight: "assertSingleFlight" },
};

// The rules each helper proves, by its key in STACKS.
export const HELPER_RULES = {
  budget: ["BE-008"],
  idem: ["BE-009"],
  endpoint: ["BE-010", "BE-011", "BE-012", "BE-013"],
  expiry: ["BE-014"],
  singleFlight: ["BE-015"],
  paging: ["BE-016"],
  sorted: ["BE-016"],
  routes: ["BE-017"],
  owner: ["BE-018"],
  roles: ["BE-019"],
  rowScope: ["BE-020"],
  filter: ["BE-020"],
  depthFilter: ["BE-020"],
  tree: ["BE-021"],
  writeScope: ["BE-022"],
  natural: ["BE-023"],
  naturalKey: ["BE-023"],
  roots: ["BE-021", "BE-023", "BE-024"],
  concurrentTree: ["BE-024"],
  search: ["BE-025"],
};

// The file that defines each stack's contract helpers, and its broken implementations.
export const CONTRACT_FILES = {
  go: "stacks/go/internal/repository/ordertest/contract.go",
  python: "stacks/python/tests/contract.py",
  ts: "stacks/ts/test/contract.ts",
  java: "stacks/jvm/src/test/java/com/example/order/repository/OrderContract.java",
};
export const RUNTIME_FIXTURES = {
  go: "stacks/go/fixtures/runtime",
  python: "stacks/python/fixtures/runtime",
  ts: "stacks/ts/fixtures/runtime",
  java: "stacks/jvm/fixtures/runtime",
};

export const ID = String.raw`(?:STY|BE)-\d+`;
export const LANG_OF = { ".go": "go", ".py": "python", ".ts": "ts", ".java": "java", ".kt": "kotlin", ".sql": "sql", ".yaml": "api" };

export function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// Every `expect: ID` / `expect-clean: ID` marker in the fixtures, with the line it applies to.
export function expectations() {
  const dirs = ["stacks/go/fixtures/violations", "stacks/python/fixtures/violations", "stacks/ts/fixtures/violations", "stacks/jvm/fixtures/violations", "contracts/db/fixtures", "contracts/api/fixtures", "contracts/deploy/fixtures"];
  const out = [];
  for (const file of dirs.flatMap((d) => walk(path.join(ROOT, d)))) {
    const lang = path.relative(ROOT, file).startsWith("contracts/deploy/") ? "jobs" : LANG_OF[path.extname(file)];
    if (!lang) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((l, i) => {
      // expect: ID fires on the next code line; expect-clean: ID must not (a
      // known false positive, kept fixed once fixed).
      const m = l.match(new RegExp(String.raw`(?://|#|--)\s*expect(-clean)?:\s*(${ID}(?:\s*,\s*${ID})*)`));
      if (!m) return;
      let target = i + 1;
      while (target < lines.length && new RegExp(String.raw`expect(-clean)?:\s*${ID}`).test(lines[target])) target++;
      for (const sty of m[2].split(",").map((s) => s.trim()))
        out.push({ lang, file: path.relative(ROOT, file), line: target + 1, sty, clean: m[1] !== undefined });
    });
  }
  return out;
}
