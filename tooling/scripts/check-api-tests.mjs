#!/usr/bin/env node
// BE-008 to BE-025: the API spec and the tests agree.
//
// For every operation in the OpenAPI spec, in every stack:
//   - a list operation (`x-list: true`) has a query-budget test: a call to that
//     stack's assertQueryBudget helper naming the operationId (BE-008, N+1);
//   - and is paged (BE-016): a `limit` query parameter with minimum >= 1,
//     a default, and a maximum no larger than MAX_PAGE_SIZE, or up to
//     HARD_MAX_PAGE_SIZE with an `x-max-page-size-reason` (a batch endpoint
//     another service pages through); an `after` cursor
//     parameter; and an assertPageBounds(…"operationId"…) endpoint test.
//   - a write operation (post/put/patch/delete) has an idempotency test: a call
//     to that stack's assertIdempotent helper naming the operationId (BE-009);
//   - and an endpoint test through the framework: a call to its
//     assertIdempotentEndpoint helper, which sends real HTTP requests with and
//     without the Idempotency-Key header (BE-010 to BE-013);
//   - and a declared key lifetime (`x-idempotency-ttl`) with a test of the
//     cleanup job through the assertKeyExpiry helper (BE-014).
//   - every operation needs a caller (global `security`, or its own), unless it
//     says `security: []` with an x-public-reason (BE-017); every stack has a
//     route-coverage test (assertRouteCoverage), which checks every served
//     route is in this spec and refuses anonymous callers;
//   - every operation lists its required roles in x-roles ([] = any caller;
//     a public operation must say []), and every stack has a role-coverage
//     test (assertRoleCoverage) checking 403 without them (BE-019);
//   - an x-row-scope operation has an assertRowScoped(…"operationId"…) test
//     in every stack (BE-020), and each of its filter query parameters (any
//     but limit and after) a test that the filter narrows the caller's scope
//     and never widens it: assertDepthFilter(…"operationId", "param"…) for an
//     `x-filter: depth` parameter, assertScopedFilter(…) for any other;
//   - a search parameter (`x-filter: search`, on any operation) has an
//     assertSearchFilter(…"operationId", "param"…) test: the keyword is
//     matched literally, so % or _ in it never widen the match (BE-025),
//     and within a row-scoped list it stays inside the scope (BE-020);
//   - a list with a sort parameter (`x-sort: true`) has an
//     assertSortedPaging(…"operationId", "param"…) test: every order pages
//     each row once, and a cursor from one order is refused by another (BE-016);
//   - a write marked x-idempotency: natural has an
//     assertNaturallyIdempotent(…"operationId"…) test instead of the key-based
//     ones (BE-023). A POST may be natural only when it names the required
//     request field it is deduplicated on (`x-natural-key`), and then needs an
//     assertNaturalKeyDedup(…"operationId"…) test: a repeat returns the same
//     resource, the key reused with another body is refused, concurrent
//     repeats store one row;
//   - an x-write-scope operation has assertScopedWrites(…"operationId"…) (BE-022),
//     and an x-tree operation assertTreeIntegrity(…"operationId"…) (BE-021)
//     and assertConcurrentTreeWrites(…"operationId"…) (BE-024); an operation
//     that writes the tree's roots (`x-tree: {table, roots: true}`) needs
//     assertRootRegionWrites(…"operationId"…) instead, which covers its
//     idempotency, integrity and races (BE-021, BE-023, BE-024);
//   - an x-owner-scoped operation has an assertOwnerScoped(…"operationId"…)
//     test in every stack (BE-018).
// The helpers do the real work (count SQL statements, repeat a request); this
// lint only makes sure no operation is left without one. A test that names an
// operation but never runs, or passes vacuously, is caught by the helpers'
// own self-test in `make verify` (the deliberately broken implementations).
//
//   - a write that needs no deduplication at all (no side effects, or repeats
//     that are harmless) says so with `x-idempotency: none` and an
//     `x-idempotency-reason`; without the reason it is a BE-009 finding.
//
// With no spec argument it checks every API project.json lists, each spec
// against the directories of its own contract tests.
//
// Usage: node tooling/scripts/check-api-tests.mjs [spec.yaml|spec.json] [--json]
//          [--tests=<stack>=<dir> ...]  check only these stacks, reading their tests
//                                       from <dir> (a project's own test directory)
//          [--spec-only]                check only what the spec itself declares

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { LineCounter, parseDocument } from "yaml";

import { STACKS as BASE_STACKS } from "./lib/rules-data.mjs";
import { report } from "./lib/levels.mjs";
import { PROJECT } from "./lib/context.mjs";
import { LINT_STACK, loadProject } from "./lib/project.mjs";

// The project being checked (lib/context.mjs).
const ROOT = PROJECT.root;
const args = process.argv.slice(2);
const json = args.includes("--json");
const project = loadProject();
const specArg = args.find((a) => !a.startsWith("--"));
// Every API project.json lists, each spec against its own tests. A spec on
// the command line is checked alone, with the tests of the API that lists it
// (the template checks its own specs against every stack's tests).
const apis = project.apis.map((a) => ({ spec: path.join(ROOT, a.spec), tests: a.tests }));
const runs = specArg ? [{ spec: path.resolve(specArg), tests: apis.find((a) => a.spec === path.resolve(specArg))?.tests }] : apis;
if (runs.length === 0) {
  console.error("check-api-tests: project.json lists no API; nothing to check.");
  process.exit(0);
}
if (specArg && !project.template && !runs[0].tests && !args.some((a) => a.startsWith("--tests=") || a === "--spec-only")) {
  console.error(`check-api-tests: ${specArg} is no API's spec in project.json: add it to \`apis\` with its tests, or say which tests with --tests=<stack>=<dir> (--spec-only for the spec alone).`);
  process.exit(2);
}

// Where each stack keeps one API's tests, and what its helpers are called: a
// copy, since project.json, --tests and --spec-only change it for this run.
function stacksFor(testsDirs = {}) {
  const STACKS = Object.fromEntries(Object.entries(BASE_STACKS).map(([k, v]) => [k, { ...v }]));
  // project.json says which stacks the project has and where their tests are;
  // --tests and --spec-only override it for one run.
  if (!project.template) {
    const chosen = Object.fromEntries(
      Object.entries(testsDirs)
        .filter(([s]) => LINT_STACK[s] && STACKS[LINT_STACK[s]])
        .map(([s, dir]) => [LINT_STACK[s], { ...STACKS[LINT_STACK[s]], dir: path.join(ROOT, dir) }]),
    );
    for (const k of Object.keys(STACKS)) delete STACKS[k];
    Object.assign(STACKS, chosen);
  }
  if (args.includes("--spec-only")) for (const k of Object.keys(STACKS)) delete STACKS[k];
  const testDirs = args.filter((a) => a.startsWith("--tests=")).map((a) => a.slice("--tests=".length).split("="));
  if (testDirs.length > 0) {
    const chosen = Object.fromEntries(
      testDirs.map(([stack, dir]) => {
        if (!BASE_STACKS[stack] || !dir) {
          console.error(`--tests=${stack}=${dir ?? ""}: want --tests=<${Object.keys(BASE_STACKS).join("|")}>=<dir>`);
          process.exit(2);
        }
        return [stack, { ...BASE_STACKS[stack], dir: path.resolve(dir) }];
      }),
    );
    for (const k of Object.keys(STACKS)) delete STACKS[k];
    Object.assign(STACKS, chosen);
  }
  return STACKS;
}
const WRITE = new Set(["post", "put", "patch", "delete"]);
// The largest page any list operation may allow (BE-016).
const MAX_PAGE_SIZE = 100;
const HARD_MAX_PAGE_SIZE = 10_000;

function walk(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// `helper(` followed, within the same call, by the quoted operationId.
const calls = (text, helper, op) =>
  new RegExp(String.raw`\b${helper}\s*\([^;]{0,400}?["']${op}["']`).test(text);

// helper(…"op"…"param"…): a call naming both the operation and the parameter.
const callsWith = (text, helper, op, param) =>
  new RegExp(String.raw`\b${helper}\s*\([^;]{0,400}?["']${op}["'][^;]{0,200}?["']${param}["']`).test(text);

const PAGING = new Set(["limit", "after"]);

const findings = [];
for (const run of runs) checkSpec(path.resolve(run.spec), stacksFor(run.tests));

// Adds the findings of one spec against its stacks' tests.
function checkSpec(spec, STACKS) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(readFileSync(spec, "utf8"), { lineCounter });
  const ops = [];
  for (const pathItem of doc.get("paths")?.items ?? []) {
    for (const methodItem of pathItem.value?.items ?? []) {
      const method = String(methodItem.key.value).toLowerCase();
      const opNode = methodItem.value;
      const idNode = opNode?.items?.find((i) => i.key?.value === "operationId");
      if (!idNode) continue;
      ops.push({
        id: String(idNode.value.value),
        line: lineCounter.linePos(idNode.key.range[0]).line,
        list: opNode.get("x-list") === true,
        maxPageReason: String(opNode.get("x-max-page-size-reason") ?? "").trim(),
        ttl: opNode.get("x-idempotency-ttl"),
        params: opNode.get("parameters")?.toJS(doc) ?? [],
        security: opNode.get("security")?.toJS(doc),
        publicReason: opNode.get("x-public-reason"),
        ownerScoped: opNode.get("x-owner-scoped") === true,
        roles: opNode.get("x-roles")?.toJS(doc),
        method,
        natural: opNode.get("x-idempotency") === "natural",
        noIdempotency: opNode.get("x-idempotency") === "none",
        noIdempotencyReason: String(opNode.get("x-idempotency-reason") ?? "").trim(),
        naturalKey: opNode.get("x-natural-key"),
        requiredBody: opNode.getIn(["requestBody", "content", "application/json", "schema", "required"])?.toJS?.(doc) ?? [],
        writeScope: opNode.get("x-write-scope") !== undefined,
        tree: opNode.get("x-tree") !== undefined && opNode.get("x-tree")?.get?.("roots") !== true,
        roots: opNode.get("x-tree")?.get?.("roots") === true,
        // x-row-scope: "<attribute>" or { attribute, hierarchy }.
        rowScope: ((v) => (v && typeof v === "object" ? v.attribute : v))(opNode.get("x-row-scope")?.toJS?.(doc) ?? opNode.get("x-row-scope")),
        write: WRITE.has(method),
      });
    }
  }

  const tests = Object.fromEntries(
    Object.entries(STACKS).map(([stack, s]) => [
      stack,
      walk(path.resolve(ROOT, s.dir))
        .filter((f) => s.file.test(path.basename(f)))
        .map((f) => readFileSync(f, "utf8"))
        .join("\n"),
    ]),
  );

  const file = path.relative(ROOT, spec);
  const globalSecurity = doc.get("security")?.toJS(doc);

  for (const [stack, s] of Object.entries(STACKS))
    if (!new RegExp(String.raw`\b${s.routes}\s*\(`).test(tests[stack]))
      findings.push({ file, line: 1, native: "api-tests:BE-017", message: `BE-017: ${s.dir} has no ${s.routes}(…) test: nothing checks that every served route is in this spec and refuses anonymous callers.` });
  for (const [stack, s] of Object.entries(STACKS))
    if (!new RegExp(String.raw`\b${s.roles}\s*\(`).test(tests[stack]))
      findings.push({ file, line: 1, native: "api-tests:BE-019", message: `BE-019: ${s.dir} has no ${s.roles}(…) test: nothing checks that callers without an operation's x-roles get 403.` });
  for (const op of ops) {
    const security = op.security ?? globalSecurity;
    if (!Array.isArray(security))
      findings.push({ file, line: op.line, native: "api-tests:BE-017", message: `BE-017: ${op.id} has no security requirement (neither its own nor a global one): say who may call it.` });
    else if (security.length === 0 && !op.publicReason)
      findings.push({ file, line: op.line, native: "api-tests:BE-017", message: `BE-017: ${op.id} is public (security: []) with no x-public-reason: say why anyone may call it.` });
    if (!Array.isArray(op.roles) || !op.roles.every((r) => typeof r === "string" && r !== ""))
      findings.push({ file, line: op.line, native: "api-tests:BE-019", message: `BE-019: ${op.id} has no x-roles list: say which roles it needs ([] for any authenticated caller).` });
    else if (Array.isArray(security) && security.length === 0 && op.roles.length > 0)
      findings.push({ file, line: op.line, native: "api-tests:BE-019", message: `BE-019: ${op.id} is public (security: []) but requires roles ${op.roles.join(", ")}: an anonymous caller has none.` });
    if (op.natural && op.method === "post" && !op.naturalKey)
      findings.push({ file, line: op.line, native: "api-tests:BE-023", message: `BE-023: ${op.id} is a POST marked x-idempotency: natural with no x-natural-key. A POST creates something new each time unless a request field identifies it: name that field in x-natural-key, or use an Idempotency-Key (BE-009..014).` });
    else if (op.natural && op.method === "post" && !op.requiredBody.includes(op.naturalKey))
      findings.push({ file, line: op.line, native: "api-tests:BE-023", message: `BE-023: ${op.id}'s x-natural-key ${String(op.naturalKey)} is not a required field of its JSON request body; a key the client may leave out deduplicates nothing.` });
    const naturalPost = op.natural && op.method === "post";
    if (op.write && op.noIdempotency && !op.noIdempotencyReason)
      findings.push({ file, line: op.line, native: "api-tests:BE-009", message: `BE-009: ${op.id} is marked x-idempotency: none with no x-idempotency-reason. Say why a repeated request needs no deduplication (it has no side effects, or a repeat is harmless and why).` });
    for (const [stack, s] of Object.entries(STACKS)) {
      if (op.roots && !calls(tests[stack], s.roots, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-021", message: `BE-021: ${op.id} writes the roots of a hierarchy with no ${s.roots}(…"${op.id}"…) test in ${s.dir}. Add one: repeats, existing non-root codes and races must leave the tree valid.` });
      if (naturalPost && op.naturalKey && !calls(tests[stack], s.naturalKey, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-023", message: `BE-023: ${op.id} is deduplicated on ${String(op.naturalKey)} with no ${s.naturalKey}(…"${op.id}"…) test in ${s.dir}. Add one: repeats return the same resource, the key reused with another body is refused, concurrent repeats store one row.` });
      if (op.natural && !naturalPost && !op.roots && !calls(tests[stack], s.natural, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-023", message: `BE-023: ${op.id} is naturally idempotent with no ${s.natural}(…"${op.id}"…) test in ${s.dir}. Add one: it repeats the request and checks the state is the same.` });
      if (op.writeScope && !calls(tests[stack], s.writeScope, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-022", message: `BE-022: ${op.id} is a scoped write with no ${s.writeScope}(…"${op.id}"…) test in ${s.dir}. Add one: writes outside the caller's subtree must change nothing.` });
      if (op.tree && !calls(tests[stack], s.tree, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-021", message: `BE-021: ${op.id} writes a hierarchy with no ${s.tree}(…"${op.id}"…) test in ${s.dir}. Add one: cycles and deleting non-empty nodes must be refused.` });
      if (op.tree && !calls(tests[stack], s.concurrentTree, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-024", message: `BE-024: ${op.id} writes a hierarchy with no ${s.concurrentTree}(…"${op.id}"…) test in ${s.dir}. Add one: racing writes must not leave a cycle, an orphan or a 5xx.` });
    }
    for (const [stack, s] of Object.entries(STACKS)) {
      for (const p of op.params.filter((q) => q.in === "query" && q["x-filter"] === "search"))
        if (!callsWith(tests[stack], s.search, op.id, p.name))
          findings.push({ file, line: op.line, native: "api-tests:BE-025", message: `BE-025: ${op.id} searches by ${p.name} with no ${s.search}(…"${op.id}", "${p.name}"…) test in ${s.dir}. Add one: % and _ in the keyword must match literally, never as wildcards.` });
      for (const p of op.params.filter((q) => q.in === "query" && q["x-sort"] === true))
        if (!callsWith(tests[stack], s.sorted, op.id, p.name))
          findings.push({ file, line: op.line, native: "api-tests:BE-016", message: `BE-016: ${op.id} sorts by ${p.name} with no ${s.sorted}(…"${op.id}", "${p.name}"…) test in ${s.dir}. Add one: every order must page each row once, and a cursor must be refused by another order.` });
      for (const p of op.rowScope ? op.params.filter((q) => q.in === "query" && !PAGING.has(q.name) && q["x-sort"] !== true && q["x-filter"] !== "search") : []) {
        const helper = p["x-filter"] === "depth" ? s.depthFilter : s.filter;
        if (!callsWith(tests[stack], helper, op.id, p.name))
          findings.push({ file, line: op.line, native: "api-tests:BE-020", message: `BE-020: ${op.id} is row-scoped and filters by ${p.name} with no ${helper}(…"${op.id}", "${p.name}"…) test in ${s.dir}. Add one: the filter must narrow the caller's scope, never widen it.` });
      }
    }
    for (const [stack, s] of Object.entries(STACKS))
      if (op.rowScope && !calls(tests[stack], s.rowScope, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-020", message: `BE-020: ${op.id} is row-scoped by ${String(op.rowScope)} with no ${s.rowScope}(…"${op.id}"…) test in ${s.dir}. Add one: other scopes, and callers without the attribute, must see nothing.` });
    for (const [stack, s] of Object.entries(STACKS))
      if (op.ownerScoped && !calls(tests[stack], s.owner, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-018", message: `BE-018: ${op.id} is owner-scoped with no ${s.owner}(…"${op.id}"…) test in ${s.dir}. Add one: another caller must not see the owner's data.` });
    if (op.list) {
      const limit = op.params.find((p) => p.name === "limit" && p.in === "query")?.schema ?? null;
      const after = op.params.find((p) => p.name === "after" && p.in === "query");
      const problems = [];
      if (!limit) problems.push("no `limit` query parameter");
      else {
        if (!(limit.minimum >= 1)) problems.push("`limit` has no minimum >= 1");
        const ceiling = op.maxPageReason ? HARD_MAX_PAGE_SIZE : MAX_PAGE_SIZE;
        if (!(limit.maximum >= 1 && limit.maximum <= ceiling))
          problems.push(
            op.maxPageReason || limit.maximum > HARD_MAX_PAGE_SIZE
              ? `\`limit\` maximum must be between 1 and ${String(HARD_MAX_PAGE_SIZE)}`
              : `\`limit\` maximum must be between 1 and ${String(MAX_PAGE_SIZE)}, or up to ${String(HARD_MAX_PAGE_SIZE)} with an x-max-page-size-reason saying who pages through it`,
          );
        if (!(limit.default >= 1 && limit.default <= (limit.maximum ?? 0))) problems.push("`limit` has no default within its range");
      }
      if (!after) problems.push("no `after` cursor parameter");
      if (problems.length)
        findings.push({ file, line: op.line, native: "api-tests:BE-016", message: `BE-016: ${op.id} is a list operation but ${problems.join("; ")}. An unbounded list endpoint lets one request read the whole table.` });
    }
    if (op.write && !op.natural && !op.noIdempotency && !/^P(T?\d+[DHM])+$/.test(String(op.ttl ?? "")))
      findings.push({ file, line: op.line, native: "api-tests:BE-014", message: `BE-014: ${op.id} is a write operation with no x-idempotency-ttl (an ISO 8601 duration such as PT24H): how long is its Idempotency-Key honoured?` });
    for (const [stack, s] of Object.entries(STACKS)) {
      if (op.list && !calls(tests[stack], s.budget, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-008", message: `BE-008: ${op.id} is a list operation with no ${s.budget}(…"${op.id}"…) test in ${s.dir}. Add one: it fails on N+1 queries.` });
      if (op.list && !calls(tests[stack], s.paging, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-016", message: `BE-016: ${op.id} is a list operation with no ${s.paging}(…"${op.id}"…) endpoint test in ${s.dir}. Add one: it checks the default, the maximum and the cursor.` });
      if (op.write && !op.natural && !op.noIdempotency && !calls(tests[stack], s.idem, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-009", message: `BE-009: ${op.id} is a write operation with no ${s.idem}(…"${op.id}"…) test in ${s.dir}. Add one: it repeats the request and checks nothing happens twice.` });
      if (op.write && !op.natural && !op.noIdempotency && !calls(tests[stack], s.endpoint, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-010", message: `BE-010: ${op.id} is a write operation with no ${s.endpoint}(…"${op.id}"…) test in ${s.dir}. Add one: it sends the HTTP request with and without Idempotency-Key.` });
      if (op.write && !op.natural && !op.noIdempotency && !calls(tests[stack], s.expiry, op.id))
        findings.push({ file, line: op.line, native: "api-tests:BE-014", message: `BE-014: ${op.id} is a write operation with no ${s.expiry}(…"${op.id}"…) test in ${s.dir}. Add one: it runs the key cleanup job on an expired and a fresh key.` });
    }
  }
}

// Rule levels (rules/levels.json) decide which findings fail, warn or are dropped.
report(findings, { json });
