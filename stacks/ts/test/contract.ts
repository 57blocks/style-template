// Contract test helpers: each one checks a rule against a running app or a
// repository, and names the rule in its failure messages.
// tooling/scripts/check-api-tests.mjs checks that every operation in
// contracts/api/openapi.yaml is tested with the helpers it needs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { parse as parseYaml } from "yaml";

// The test database `make test-db` starts.
export function testDatabaseUrl(): string {
  const url = process.env.STYLE_TEST_DATABASE_URL;
  if (url === undefined) {
    throw new Error(
      "database tests need STYLE_TEST_DATABASE_URL (run `make db-up`)",
    );
  }
  return url;
}

// How long a helper waits for one HTTP response before failing the test.
const REQUEST_TIMEOUT_MS = 5000;

// A fresh deadline for one request: a signal made once would expire for
// every request sent after it.
export function requestTimeout(): AbortSignal {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

// A pg Pool that counts the SQL statements sent through it: every client's
// query is counted, so pool.query, a transaction on pool.connect(), and a
// library given this pool (Kysely's PostgresDialect, Drizzle's node-postgres
// driver) all count.
export function countingPool(): { pool: Pool; counter: { count: number } } {
  const pool = new Pool({ connectionString: testDatabaseUrl() });
  const counter = { count: 0 };
  pool.on("connect", (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args
    ) => {
      counter.count++;
      return query(...args);
    };
  });
  return { pool, counter };
}

// Kysely on a pool or dialect of its own (PGlite, another driver): either pass
// `log` to the constructor (new Kysely({ dialect, log })), or, for an instance
// the test didn't build, count on a copy: db.withPlugin(plugin). The plugin
// counts each executed query once (transformResult); `log` also counts failed ones.
export function kyselyQueryCounter(): {
  counter: { count: number };
  log: (event: { level: "query" | "error" }) => void;
  plugin: {
    transformQuery<N>(args: { node: N }): N;
    transformResult<R>(args: { result: R }): Promise<R>;
  };
} {
  const counter = { count: 0 };
  return {
    counter,
    log: () => counter.count++,
    plugin: {
      transformQuery: (args) => args.node,
      transformResult: (args) => {
        counter.count++;
        return Promise.resolve(args.result);
      },
    },
  };
}

// Prisma: counts the SQL statements, not the model calls, so the queries an
// include adds are counted. The client must be made with
// log: [{ emit: "event", level: "query" }].
export function prismaQueryCounter(prisma: {
  $on(event: "query", listener: () => void): void;
}): { count: number } {
  const counter = { count: 0 };
  prisma.$on("query", () => counter.count++);
  return counter;
}

export async function reset(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE order_items, orders RESTART IDENTITY CASCADE");
}

// Fails if `op` sends more statements for 10 rows than for 1 (N+1), or more than budget.
export async function assertQueryBudget(
  op: string,
  budget: number,
  counter: { count: number },
  seed: (n: number) => Promise<void>,
  list: () => Promise<number>,
): Promise<void> {
  const measure = async (n: number): Promise<number> => {
    await seed(n);
    counter.count = 0;
    const listed = await list();
    assert.equal(
      listed,
      n,
      `BE-008: ${op} listed ${String(listed)} rows after seeding ${String(n)}; the test doesn't exercise the list`,
    );
    return counter.count;
  };
  const one = await measure(1);
  const ten = await measure(10);
  assert.ok(
    ten <= one,
    `BE-008: ${op} sent ${String(ten)} statements for 10 rows and ${String(one)} for 1: the count grows with the rows (N+1). Load related rows in one query (= ANY($1)) or a join.`,
  );
  assert.ok(
    one <= budget,
    `BE-008: ${op} sent ${String(one)} statements, over its budget of ${String(budget)}`,
  );
}

// Fails if repeating `op` with the same idempotency key does anything twice.
export async function assertIdempotent(
  op: string,
  create: (key: string) => Promise<string>,
  stored: (key: string) => Promise<number>,
): Promise<void> {
  const first = await create("key-1");
  const again = await create("key-1");
  assert.equal(
    again,
    first,
    `BE-009: repeating ${op} with the same idempotency key created a second result (${first}, then ${again})`,
  );
  assert.equal(
    await stored("key-1"),
    1,
    `BE-009: ${op} stored more or less than one row for one key`,
  );
  assert.notEqual(
    await create("key-2"),
    first,
    `BE-009: ${op} returned the same result for a different key; the test doesn't exercise the write`,
  );
}

// One of two different createOrder request bodies.
export function body(variant: number): string {
  return JSON.stringify({ customerId: variant + 1 });
}

// Makes one createOrder request as caller (X-User-Id): undefined key leaves
// the Idempotency-Key header out, variant picks the body (see body).
export type Send = (
  caller: string,
  key: string | undefined,
  variant: number,
) => Promise<{ status: number; id: string; orderStatus: string }>;

export const ALICE = "alice";
export const BOB = "bob";
// The region admin the region helpers act as, and the role they send.
export const REGION_ADMIN = "rae";
export const REGION_ADMIN_ROLE = "region-admin";

// Fails unless the write endpoint requires Idempotency-Key and passes it
// through, refuses a reused key with another body with 422,
// scopes keys to the caller and survives concurrent retries.
export async function assertIdempotentEndpoint(
  op: string,
  send: Send,
  stored: (key: string) => Promise<number>,
): Promise<void> {
  const missing = await send(ALICE, undefined, 0);
  assert.ok(
    missing.status >= 400 && missing.status <= 499,
    `BE-010: ${op} without an Idempotency-Key header returned ${String(missing.status)}, want 4xx`,
  );
  const first = await send(ALICE, "http-key-1", 0);
  const again = await send(ALICE, "http-key-1", 0);
  assert.ok(
    first.status < 300 && again.status < 300,
    `BE-010: ${op} returned ${String(first.status)} then ${String(again.status)}, want 2xx`,
  );
  assert.equal(
    again.id,
    first.id,
    `BE-010: repeating ${op} with the same Idempotency-Key header created a second result (${first.id}, then ${again.id}); is the header passed to the repository?`,
  );
  assert.equal(
    await stored("http-key-1"),
    1,
    `BE-010: ${op} stored more or less than one row for the Idempotency-Key header's value`,
  );
  assert.notEqual(
    (await send(ALICE, "http-key-2", 0)).id,
    first.id,
    `BE-010: ${op} returned the same result for a different Idempotency-Key; the test doesn't exercise the write`,
  );
  await assertBodyMismatch(op, send, stored, first.id);
  await assertCallerScope(op, send, first.id);
  await assertConcurrentRetries(op, send, stored);
}

// A reused key with a different body is a client bug, not a retry.
async function assertBodyMismatch(
  op: string,
  send: Send,
  stored: (key: string) => Promise<number>,
  firstId: string,
): Promise<void> {
  const mismatch = await send(ALICE, "http-key-1", 1);
  assert.equal(
    mismatch.status,
    422,
    `BE-012: ${op} with a reused Idempotency-Key and a different body returned ${String(mismatch.status)}, want 422; store a fingerprint of the request with the key and compare it`,
  );
  const n = await stored("http-key-1");
  assert.equal(
    n,
    1,
    `BE-012: ${op} with a reused key and a different body left ${String(n)} rows for the key, want 1`,
  );
  const again = await send(ALICE, "http-key-1", 0);
  assert.equal(
    again.id,
    firstId,
    `BE-012: after a mismatched body, ${op} with the original body returned ${again.id}, want ${firstId}`,
  );
}

// Bob reuses Alice's key with another body: he must get his own new
// order, not hers and not a 422 that reveals her key exists.
async function assertCallerScope(
  op: string,
  send: Send,
  alicesId: string,
): Promise<void> {
  const bob = await send(BOB, "http-key-1", 1);
  assert.ok(
    bob.status < 300,
    `BE-013: ${op} as another caller with an Idempotency-Key Alice used returned ${String(bob.status)}, want 2xx; scope keys to the caller`,
  );
  assert.notEqual(
    bob.id,
    alicesId,
    `BE-013: ${op} as another caller with Alice's Idempotency-Key returned Alice's result ${bob.id}; scope keys to the caller`,
  );
  const again = await send(BOB, "http-key-1", 1);
  assert.equal(
    again.id,
    bob.id,
    `BE-013: repeating ${op} as Bob created a second result (${bob.id}, then ${again.id})`,
  );
}

export const CONCURRENT_RETRIES = 10;

// Sends one request CONCURRENT_RETRIES times at once, as a client that retries
// on timeout would: all must succeed with one result and one row.
async function assertConcurrentRetries(
  op: string,
  send: Send,
  stored: (key: string) => Promise<number>,
): Promise<void> {
  const key = "http-key-concurrent";
  const results = await Promise.all(
    Array.from({ length: CONCURRENT_RETRIES }, () => send(ALICE, key, 0)),
  );
  const failed = results.filter((r) => r.status >= 300).map((r) => r.status);
  assert.equal(
    failed.length,
    0,
    `BE-011: ${String(CONCURRENT_RETRIES)} concurrent ${op} requests with one Idempotency-Key: ${String(failed.length)} failed (status ${failed.join(", ")}). A retry racing the first request must get its result, not an error: use INSERT ... ON CONFLICT, not check-then-insert.`,
  );
  const ids = new Set(results.map((r) => r.id));
  assert.equal(
    ids.size,
    1,
    `BE-011: ${String(CONCURRENT_RETRIES)} concurrent ${op} requests with one Idempotency-Key returned ${String(ids.size)} different results`,
  );
  const n = await stored(key);
  assert.equal(
    n,
    1,
    `BE-011: ${String(CONCURRENT_RETRIES)} concurrent ${op} requests with one Idempotency-Key stored ${String(n)} rows, want 1`,
  );
}

// Sends POST url/orders with the Idempotency-Key header when key is defined.
export function postOrder(url: string): Send {
  return async (caller, key, variant) => {
    const res = await fetch(`${url}/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-User-Id": caller,
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      body: body(variant),
      signal: requestTimeout(),
    });
    const out = (await res.json()) as { id?: number; status?: string };
    return {
      status: res.status,
      id: String(out.id),
      orderStatus: String(out.status),
    };
  };
}

// A retried write answers with the order as stored now, not as first
// created: setStatus changes the stored order's status behind the API's back.
export async function assertReplayReturnsStored(
  op: string,
  send: Send,
  setStatus: (id: string, status: string) => Promise<void>,
): Promise<void> {
  const key = "http-key-replay";
  const storedStatus = "shipped";
  const first = await send(ALICE, key, 0);
  assert.equal(
    first.status,
    201,
    `BE-010: ${op} returned ${String(first.status)}, want 201; the test doesn't exercise the write`,
  );
  await setStatus(first.id, storedStatus);
  const again = await send(ALICE, key, 0);
  assert.ok(
    again.id === first.id && again.orderStatus === storedStatus,
    `BE-010: retrying ${op} returned order ${again.id} with status "${again.orderStatus}", want order ${first.id} with its stored status "${storedStatus}": answer a retry with the stored row`,
  );
}

// The probe job single-flight tests run: a lock id no real job uses, so it
// never contends with one, and one order of PROBE_OWNER's for it to delete.
export const PROBE_LOCK_ID = "7300101";
export const PROBE_JOB = "single-flight probe";
export const PROBE_OWNER = "single-flight-probe";

// Stores the one order the probe job deletes.
export async function seedProbe(pool: Pool): Promise<void> {
  await pool.query("INSERT INTO orders (status, owner_id) VALUES ('new', $1)", [
    PROBE_OWNER,
  ]);
}

// How many of the probe job's orders are still there.
export async function pendingProbe(pool: Pool): Promise<number> {
  return Number(
    (
      await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM orders WHERE owner_id = $1",
        [PROBE_OWNER],
      )
    ).rows[0]?.n,
  );
}

// A scheduled job takes its advisory lock: while another session holds
// it, a run skips and changes nothing; with it free, the run works; and
// afterwards no session holds it. Checked through pg_locks, not a try-lock:
// advisory locks are re-entrant per session, so a try from the pool can land
// on the session that leaked the lock and succeed.
export async function assertSingleFlight(
  job: string,
  pool: Pool,
  lockId: string,
  seed: () => Promise<void>,
  pending: () => Promise<number>,
  run: () => Promise<boolean>,
): Promise<void> {
  await seed();
  const other = await pool.connect();
  try {
    const got = (
      await other.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS ok",
        [lockId],
      )
    ).rows[0]?.ok;
    assert.ok(got, `BE-015: lock ${lockId} was already held before ${job} ran`);
    assert.equal(
      await run(),
      false,
      `BE-015: ${job} ran while another instance held its advisory lock ${lockId}; take pg_try_advisory_lock first and skip when it's taken`,
    );
    const n = await pending();
    assert.equal(
      n,
      1,
      `BE-015: ${job} changed data while another instance held its lock (${String(n)} rows left of 1)`,
    );
    await other.query("SELECT pg_advisory_unlock($1)", [lockId]);
  } finally {
    other.release();
  }
  assert.ok(await run(), `BE-015: ${job} skipped with its lock free`);
  const left = await pending();
  assert.equal(
    left,
    0,
    `BE-015: ${job} ran but left ${String(left)} rows of 1 unprocessed`,
  );
  const holders = Number(
    (
      await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = $1",
        [lockId],
      )
    ).rows[0]?.n,
  );
  assert.equal(
    holders,
    0,
    `BE-015: ${job} finished but its advisory lock ${lockId} is still held by ${String(holders)} session(s): every later run would skip. Unlock on the same connection, even on error`,
  );
}

// A row's key and a cursor: an integer id or a string code, whatever the list pages by.
export type PageKey = number | string;
export type PageGet = (
  query: string,
) => Promise<{ status: number; ids: PageKey[]; nextAfter: PageKey | null }>;

// The region seedRegions puts the others under.
export const SEED_ROOT = "pg";

// Replace the regions tree with n regions a region admin covering SEED_ROOT
// sees: SEED_ROOT itself and n-1 children of it.
export async function seedRegions(pool: Pool, n: number): Promise<void> {
  await pool.query("TRUNCATE payments, order_items, orders, regions");
  await pool.query("INSERT INTO regions (code, parent) VALUES ($1, NULL)", [
    SEED_ROOT,
  ]);
  await pool.query(
    "INSERT INTO regions (code, parent) SELECT $2 || '-' || lpad(i::text, 4, '0'), $2 FROM generate_series(1, $1::int - 1) AS i",
    [n, SEED_ROOT],
  );
}

// Sends GET url/admin/regions?query as a region admin covering scopes (none =
// no region header) and reads {items: [{code}], nextAfter}.
export function getRegions(url: string, scopes: string[]): PageGet {
  return async (query) => {
    const headers: Record<string, string> = {
      "X-User-Id": REGION_ADMIN,
      "X-User-Roles": REGION_ADMIN_ROLE,
    };
    if (scopes.length > 0) headers["X-User-Region"] = scopes.join(",");
    const res = await fetch(`${url}/admin/regions?${query}`, {
      headers,
      signal: requestTimeout(),
    });
    const out = (res.ok ? await res.json() : {}) as {
      items?: { code: string }[];
      nextAfter?: string | null;
    };
    return {
      status: res.status,
      ids: (out.items ?? []).map((r) => r.code),
      nextAfter: out.nextAfter ?? null,
    };
  };
}

// Empty the order tables and store n of Alice's orders without items.
export async function seedOrders(pool: Pool, n: number): Promise<void> {
  await reset(pool);
  await pool.query(
    "INSERT INTO orders (status, owner_id) SELECT 'new', $2 FROM generate_series(1, $1)",
    [n, ALICE],
  );
}

// Sends GET url/orders?query as caller and reads {items: [{id}], nextAfter}.
export function getOrders(url: string, caller = ALICE): PageGet {
  return async (query) => {
    const res = await fetch(`${url}/orders?${query}`, {
      headers: { "X-User-Id": caller },
      signal: requestTimeout(),
    });
    const out = (res.ok ? await res.json() : {}) as {
      items?: { id: number }[];
      nextAfter?: number | null;
    };
    return {
      status: res.status,
      ids: (out.items ?? []).map((o) => o.id),
      nextAfter: out.nextAfter ?? null,
    };
  };
}

// A list endpoint is paged. With more rows than the maximum page: no
// limit returns the default page size; limit=max returns max; limit above max,
// zero, negative or not a number, and a cursor that can't be one (after=-1) are
// a 4xx (not silently "everything"); and following nextAfter with limit=max
// visits every row exactly once and ends.
export async function assertPageBounds(
  op: string,
  maxSize: number,
  defaultSize: number,
  seed: (n: number) => Promise<void>,
  get: PageGet,
): Promise<void> {
  const total = maxSize + 50;
  await seed(total);
  const dflt = await get("");
  assert.ok(
    dflt.status === 200 && dflt.ids.length === defaultSize,
    `BE-016: ${op} without limit returned ${String(dflt.status)} with ${String(dflt.ids.length)} rows, want 200 with the default page of ${String(defaultSize)}; never return the whole table by default`,
  );
  const max = await get(`limit=${String(maxSize)}`);
  assert.ok(
    max.status === 200 && max.ids.length === maxSize,
    `BE-016: ${op} with limit=${String(maxSize)} returned ${String(max.status)} with ${String(max.ids.length)} rows, want 200 with ${String(maxSize)}`,
  );
  for (const q of [
    `limit=${String(maxSize + 1)}`,
    "limit=0",
    "limit=-1",
    "limit=abc",
    "after=-1",
  ]) {
    const r = await get(q);
    assert.ok(
      r.status >= 400 && r.status <= 499,
      `BE-016: ${op} with ${q} returned ${String(r.status)} with ${String(r.ids.length)} rows, want 4xx; reject a page outside 1..${String(maxSize)} and a cursor no page issued`,
    );
  }
  const seen = new Set<PageKey>();
  let query = `limit=${String(maxSize)}`;
  for (let i = 0; i < Math.floor(total / maxSize) + 2; i++) {
    const r = await get(query);
    assert.equal(
      r.status,
      200,
      `BE-016: ${op} with ${query} returned ${String(r.status)} while paging`,
    );
    for (const id of r.ids) {
      assert.ok(
        !seen.has(id),
        `BE-016: paging ${op} returned row ${String(id)} twice; the cursor must move past every row`,
      );
      seen.add(id);
    }
    if (r.nextAfter === null) break;
    query = `limit=${String(maxSize)}&after=${encodeURIComponent(String(r.nextAfter))}`;
  }
  assert.equal(
    seen.size,
    total,
    `BE-016: following nextAfter through ${op} visited ${String(seen.size)} of ${String(total)} rows`,
  );
}

export interface Route {
  method: string;
  path: string;
}

// The routes the app serves, for assertRouteCoverage and assertRoleCoverage.
// One reader per framework; this file imports none of them, so a project on any
// of them can use it.

const join = (...parts: string[]): string =>
  `/${parts
    .flatMap((p) => p.split("/"))
    .filter((p) => p !== "")
    .join("/")}`;

// Nest: the controllers' decorator metadata ("path" and "method" are Nest's
// PATH_METADATA and METHOD_METADATA; the method is Nest's RequestMethod number).
const NEST_METHODS = [
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "ALL",
  "OPTIONS",
  "HEAD",
  "SEARCH",
];
export function routesOf(
  controllers: (new (...args: never[]) => unknown)[],
): Route[] {
  const meta = (key: string, target: object): unknown =>
    (
      Reflect as unknown as { getMetadata(k: string, t: object): unknown }
    ).getMetadata(key, target);
  const out: Route[] = [];
  for (const ctrl of controllers) {
    const base = (meta("path", ctrl) as string | undefined) ?? "";
    for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
      const fn: unknown = (ctrl.prototype as Record<string, unknown>)[name];
      if (typeof fn !== "function" || name === "constructor") continue;
      const m = meta("method", fn) as number | undefined;
      if (m === undefined) continue;
      out.push({
        method: NEST_METHODS[m] ?? "ALL",
        path: join(base, (meta("path", fn) as string | undefined) ?? ""),
      });
    }
  }
  return out;
}

// Express 4 and 5: the router stack, routers mounted inside it included. A mount
// path is the layer's rawPath (Express 5) or read back from its regexp (Express 4).
interface ExpressLayer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: ExpressLayer[] };
  rawPath?: string | string[];
  regexp?: RegExp;
}
export function routesOfExpress(app: unknown): Route[] {
  // Express 5 has app.router; Express 4 kept it as app._router.
  const a = app as Record<string, { stack: ExpressLayer[] } | undefined>;
  const mount = (layer: ExpressLayer): string => {
    if (typeof layer.rawPath === "string") return layer.rawPath;
    // Express 4: ^\/orders\/?(?=\/|$), parameters as (?:([^\/]+?)).
    return (layer.regexp?.source ?? "")
      .replace(/^\^/, "")
      .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
      .replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, ":param")
      .replace(/\\(.)/g, "$1");
  };
  const out: Route[] = [];
  const walk = (stack: ExpressLayer[], prefix: string): void => {
    for (const layer of stack) {
      if (layer.route) {
        for (const p of [layer.route.path].flat())
          for (const [m, on] of Object.entries(layer.route.methods))
            if (on && m !== "_all")
              out.push({ method: m.toUpperCase(), path: join(prefix, p) });
      } else if (layer.handle?.stack)
        walk(layer.handle.stack, join(prefix, mount(layer)));
    }
  };
  walk((a.router ?? a["_router"])?.stack ?? [], "");
  return out;
}

// Fastify: call before registering the routes, then call what it returns once
// the app is ready (an onRoute hook collects them). The HEAD route Fastify adds
// for each GET is left out.
export function collectFastifyRoutes(app: {
  addHook(
    name: "onRoute",
    hook: (route: { method: string | string[]; url: string }) => void,
  ): unknown;
}): () => Route[] {
  const seen: Route[] = [];
  app.addHook("onRoute", (route) => {
    for (const m of [route.method].flat())
      seen.push({ method: m.toUpperCase(), path: route.url });
  });
  return () =>
    seen.filter(
      (r) =>
        !(
          r.method === "HEAD" &&
          seen.some((g) => g.method === "GET" && g.path === r.path)
        ),
    );
}

const PARAM = /\{[^}]+\}|:[A-Za-z_]+/g;

// "METHOD /path" (params as {}) → whether it needs a caller, and its x-roles.
function specOperations(
  specFile: string,
): Map<string, { protected: boolean; roles: string[] }> {
  const doc = parseYaml(readFileSync(specFile, "utf8")) as {
    security?: unknown[];
    paths: Record<
      string,
      Record<string, { security?: unknown[]; "x-roles"?: string[] }>
    >;
  };
  const ops = new Map<string, { protected: boolean; roles: string[] }>();
  for (const [p, item] of Object.entries(doc.paths)) {
    for (const [m, op] of Object.entries(item)) {
      ops.set(`${m.toUpperCase()} ${p.replace(PARAM, "{}")}`, {
        protected: (op.security ?? doc.security ?? []).length > 0,
        roles: op["x-roles"] ?? [],
      });
    }
  }
  return ops;
}

// The app serves only what the spec lists, and guards it: every
// served route is an operation in specFile, every operation is served, and
// every operation that needs a caller answers an anonymous request with 401.
export async function assertRouteCoverage(
  specFile: string,
  routes: Route[],
  anonymous: (method: string, path: string) => Promise<number>,
): Promise<void> {
  const ops = specOperations(specFile);
  const served = new Set<string>();
  const problems: string[] = [];
  for (const r of routes) {
    const key = `${r.method} ${r.path.replace(PARAM, "{}")}`;
    served.add(key);
    if (!ops.has(key))
      problems.push(
        `${key} is served but is not in ${specFile}: document it, with its security, or remove it`,
      );
    if (ops.get(key)?.protected ?? true) {
      const status = await anonymous(r.method, r.path.replace(PARAM, "1"));
      if (status !== 401)
        problems.push(
          `${r.method} ${r.path} answered an anonymous request with ${String(status)}, want 401`,
        );
    }
  }
  for (const key of ops.keys())
    if (!served.has(key))
      problems.push(`${key} is in ${specFile} but the app doesn't serve it`);
  assert.equal(problems.length, 0, `BE-017: ${problems.join("; ")}`);
}

// An operation never shows one caller another's data. Alice creates a
// resource and must see it; Bob must not, and his answer for her id must equal
// his answer for an id that doesn't exist, so he can't learn that it does.
export async function assertOwnerScoped(
  op: string,
  create: (caller: string) => Promise<string>,
  probe: (
    caller: string,
    id: string,
  ) => Promise<{ status: number; sees: boolean }>,
): Promise<void> {
  const id = await create(ALICE);
  const own = await probe(ALICE, id);
  assert.ok(
    own.status < 300 && own.sees,
    `BE-018: ${op} as the owner returned ${String(own.status)} without her resource ${id}; the test doesn't exercise the operation`,
  );
  const bob = await probe(BOB, id);
  assert.ok(
    !bob.sees,
    `BE-018: ${op} as another caller returned the owner's resource ${id}; filter by the caller`,
  );
  const missing = await probe(BOB, "999999999");
  assert.equal(
    bob.status,
    missing.status,
    `BE-018: ${op} as another caller answered ${String(bob.status)} for the owner's id but ${String(missing.status)} for a missing one: the difference tells him the id exists; answer both the same (404)`,
  );
}

// Every route enforces exactly the roles the spec lists in x-roles.
// For each protected operation: a caller with no roles gets 403 when x-roles is
// non-empty, and doesn't when it is empty; a caller holding the roles gets
// neither 401 nor 403. authed sends as a signed-in caller holding roles.
export async function assertRoleCoverage(
  specFile: string,
  routes: Route[],
  authed: (method: string, path: string, roles: string[]) => Promise<number>,
): Promise<void> {
  const ops = specOperations(specFile);
  const problems: string[] = [];
  for (const r of routes) {
    const op = ops.get(`${r.method} ${r.path.replace(PARAM, "{}")}`);
    if (!op?.protected) continue;
    const path = r.path.replace(PARAM, "1");
    const without = await authed(r.method, path, []);
    if (op.roles.length > 0 && without !== 403)
      problems.push(
        `${r.method} ${r.path} requires ${op.roles.join(",")} but a caller without them got ${String(without)}, want 403`,
      );
    if (op.roles.length === 0 && without === 403)
      problems.push(
        `${r.method} ${r.path} refused a caller with 403 though its x-roles is empty`,
      );
    const withRoles = await authed(r.method, path, op.roles);
    if (withRoles === 401 || withRoles === 403)
      problems.push(
        `${r.method} ${r.path} refused a caller holding ${op.roles.join(",")} with ${String(withRoles)}`,
      );
  }
  assert.equal(problems.length, 0, `BE-019: ${problems.join("; ")}`);
}

// An operation shows only rows whose scope attribute lies in the caller's
// scope: one of the caller's values, or below one of them in the hierarchy
// (eu → eu-west, eu-central; us → us-east). A row in eu-west is visible to
// callers scoped to eu-west, eu (its parent) and [us, eu-west] (any of
// several); it stays hidden from eu-central, us, an unknown region and a caller
// with no scope, and a row in eu stays hidden from eu-west (scope reaches down,
// never up). Hidden answers equal the answer for a row that doesn't exist.
export async function assertRowScoped(
  op: string,
  create: (region: string) => Promise<string>,
  probe: (
    scopes: string[],
    id: string,
  ) => Promise<{ status: number; sees: boolean }>,
): Promise<void> {
  const row = await create("eu-west");
  const visible: [string[], string][] = [
    [["eu-west"], "the row's own region"],
    [["eu"], "the parent region: a scope includes its sub-regions"],
    [["us", "eu-west"], "several regions: check every one, not just the first"],
  ];
  for (const [scopes, why] of visible) {
    const r = await probe(scopes, row);
    assert.ok(
      r.status < 300 && r.sees,
      `BE-020: ${op} hid row ${row} (region eu-west) from a caller scoped to [${scopes.join(",")}] (${why}); got ${String(r.status)}`,
    );
  }
  const parentRow = await create("eu");
  const hidden: [string[], string, string][] = [
    [["eu-central"], row, "a sibling region"],
    [["us"], row, "another region"],
    [["eu-west-9"], row, "an unknown region"],
    [
      [],
      row,
      "no scope at all: a missing claim must mean nothing, not everything",
    ],
    [
      ["eu-west"],
      parentRow,
      "a sub-region of the row's region: scope reaches down, never up",
    ],
  ];
  for (const [scopes, id, why] of hidden) {
    const r = await probe(scopes, id);
    assert.ok(
      !r.sees,
      `BE-020: ${op} showed row ${id} to a caller scoped to [${scopes.join(",")}] (${why})`,
    );
    const missing = await probe(scopes, "999999999");
    assert.equal(
      r.status,
      missing.status,
      `BE-020: ${op} answered a caller scoped to [${scopes.join(",")}] ${String(r.status)} for row ${id} but ${String(missing.status)} for a missing one: the difference reveals the row`,
    );
  }
}

// Stores one of Alice's orders and assigns it to region, as fulfilment would.
export function createInRegion(
  pool: Pool,
): (region: string) => Promise<string> {
  let n = 0;
  return async (region) => {
    n++;
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO orders (status, owner_id, region, idempotency_key) VALUES ('new', $3, $1, $2) RETURNING id",
      [region, `region-key-${String(n)}`, ALICE],
    );
    return String(rows[0]?.id);
  };
}

// Asks GET url/support/orders/{id} as a support agent covering scopes (none = no header).
export function supportProbe(
  url: string,
): (
  scopes: string[],
  id: string,
) => Promise<{ status: number; sees: boolean }> {
  return async (scopes, id) => {
    const headers: Record<string, string> = {
      "X-User-Id": "sam",
      "X-User-Roles": "support",
    };
    if (scopes.length > 0) headers["X-User-Region"] = scopes.join(",");
    const res = await fetch(`${url}/support/orders/${id}`, {
      headers,
      signal: requestTimeout(),
    });
    const out = (res.ok ? await res.json() : {}) as { id?: number };
    return { status: res.status, sees: res.ok && String(out.id) === id };
  };
}

// Restore the seed regions tree (migration V9).
export async function resetRegions(pool: Pool): Promise<void> {
  // orders reference regions (orders_region_fkey), so they go too.
  await pool.query("TRUNCATE payments, order_items, orders, regions");
  await pool.query(
    "INSERT INTO regions (code, parent) VALUES ('eu', NULL), ('us', NULL)",
  );
  await pool.query(
    "INSERT INTO regions (code, parent) VALUES ('eu-west', 'eu'), ('eu-central', 'eu'), ('us-east', 'us')",
  );
}

// What the region contracts need: send(method, code, parent or undefined,
// scopes) as a region admin → status; parent(code) from the database; addOrder(region).
export interface RegionAPI {
  send: (
    method: "PUT" | "DELETE",
    code: string,
    parent: string | undefined,
    scopes: string[],
  ) => Promise<number>;
  parent: (code: string) => Promise<{ parent: string | null; exists: boolean }>;
  addOrder: (region: string) => Promise<void>;
}

// Drives url/admin/regions as a region admin, reading the tree from pool.
export function regionAPI(url: string, pool: Pool): RegionAPI {
  return {
    send: async (method, code, parent, scopes) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "X-User-Id": REGION_ADMIN,
        "X-User-Roles": REGION_ADMIN_ROLE,
      };
      if (scopes.length > 0) headers["X-User-Region"] = scopes.join(",");
      const res = await fetch(`${url}/admin/regions/${code}`, {
        method,
        headers,
        body: parent === undefined ? undefined : JSON.stringify({ parent }),
        signal: requestTimeout(),
      });
      return res.status;
    },
    parent: async (code) => {
      const { rows } = await pool.query<{ parent: string | null }>(
        "SELECT parent FROM regions WHERE code = $1",
        [code],
      );
      return { parent: rows[0]?.parent ?? null, exists: rows.length > 0 };
    },
    addOrder: async (region) => {
      await pool.query(
        "INSERT INTO orders (status, owner_id, region) VALUES ('new', $2, $1)",
        [region, ALICE],
      );
    },
  };
}

// Writes keep the tree a tree, as an admin covering eu: moving a
// region under its own child or itself is 409; deleting a region with
// sub-regions or orders is 409; refused writes change nothing.
export async function assertTreeIntegrity(
  putOp: string,
  deleteOp: string,
  api: RegionAPI,
): Promise<void> {
  const eu = ["eu"];
  const setup = await api.send("PUT", "eu-west-a", "eu-west", eu);
  assert.equal(
    setup,
    201,
    `BE-021: ${putOp} of eu-west-a under eu-west returned ${String(setup)}, want 201; can't set up the tree`,
  );
  for (const [code, parent, was, why] of [
    ["eu-west", "eu-west-a", "eu", "under its own child"],
    ["eu-west-a", "eu-west-a", "eu-west", "under itself"],
  ] as const) {
    const s = await api.send("PUT", code, parent, eu);
    assert.equal(
      s,
      409,
      `BE-021: ${putOp} moving ${code} ${why} returned ${String(s)}, want 409: a region can't be its own ancestor`,
    );
    const now = await api.parent(code);
    assert.equal(
      now.parent,
      was,
      `BE-021: the refused ${putOp} moved ${code} to ${String(now.parent)} anyway`,
    );
  }
  const d1 = await api.send("DELETE", "eu-west", undefined, eu);
  assert.equal(
    d1,
    409,
    `BE-021: ${deleteOp} of eu-west, which has a sub-region, returned ${String(d1)}, want 409`,
  );
  await api.addOrder("eu-west-a");
  const d2 = await api.send("DELETE", "eu-west-a", undefined, eu);
  assert.equal(
    d2,
    409,
    `BE-021: ${deleteOp} of eu-west-a, which has an order, returned ${String(d2)}, want 409`,
  );
  for (const code of ["eu-west", "eu-west-a"]) {
    assert.ok(
      (await api.parent(code)).exists,
      `BE-021: the refused ${deleteOp} deleted ${code} anyway`,
    );
  }
}

// A region admin writes only strictly below the regions they cover, as
// an admin covering eu-west: writes outside the subtree, to the covered region
// itself, or by a caller covering nothing are 404 (like a missing region) and
// change nothing.
export async function assertScopedWrites(
  putOp: string,
  deleteOp: string,
  api: RegionAPI,
): Promise<void> {
  const west = ["eu-west"];
  const ok = await api.send("PUT", "eu-west-b", "eu-west", west);
  assert.ok(
    ok < 300,
    `BE-022: ${putOp} of eu-west-b under eu-west by its admin returned ${String(ok)}; the test doesn't exercise the write`,
  );
  const cases: [
    "PUT" | "DELETE",
    string,
    string | undefined,
    string[],
    string | null,
    string,
  ][] = [
    [
      "PUT",
      "eu-central-b",
      "eu-central",
      west,
      null,
      "creating under a sibling region",
    ],
    [
      "PUT",
      "eu-x",
      "eu",
      west,
      null,
      "creating under the covered region's parent",
    ],
    [
      "PUT",
      "eu-west",
      "eu-central",
      west,
      "eu",
      "moving the covered region itself",
    ],
    [
      "PUT",
      "eu-west-b",
      "eu-central",
      west,
      "eu-west",
      "moving a region out of the subtree",
    ],
    [
      "DELETE",
      "eu-west",
      undefined,
      west,
      "eu",
      "deleting the covered region itself",
    ],
    [
      "DELETE",
      "us-east",
      undefined,
      west,
      "us",
      "deleting another subtree's region",
    ],
    ["PUT", "eu-west-c", "eu-west", [], null, "a caller covering no region"],
  ];
  for (const [method, code, parent, scopes, wantParent, why] of cases) {
    const op = method === "PUT" ? putOp : deleteOp;
    const s = await api.send(method, code, parent, scopes);
    assert.equal(
      s,
      404,
      `BE-022: ${op} (${method}) of ${code} by a caller covering [${scopes.join(",")}] (${why}) returned ${String(s)}, want 404`,
    );
    const now = await api.parent(code);
    assert.ok(
      now.parent === wantParent && now.exists === (wantParent !== null),
      `BE-022: the refused ${op} (${method}) of ${code} (${why}) changed the tree: parent now ${String(now.parent)} (exists ${String(now.exists)})`,
    );
  }
}

// A PUT and a DELETE can be repeated: the same PUT twice gives one
// region with the same parent (201, then 200); a repeated DELETE is 404.
export async function assertNaturallyIdempotent(
  putOp: string,
  deleteOp: string,
  api: RegionAPI,
): Promise<void> {
  const eu = ["eu"];
  const first = await api.send("PUT", "eu-west-n", "eu-west", eu);
  const again = await api.send("PUT", "eu-west-n", "eu-west", eu);
  assert.deepEqual(
    [first, again],
    [201, 200],
    `BE-023: repeating ${putOp} returned ${String(first)} then ${String(again)}, want 201 then 200`,
  );
  const now = await api.parent("eu-west-n");
  assert.ok(
    now.exists && now.parent === "eu-west",
    `BE-023: after repeating ${putOp}, eu-west-n has parent ${String(now.parent)} (exists ${String(now.exists)})`,
  );
  const d1 = await api.send("DELETE", "eu-west-n", undefined, eu);
  const d2 = await api.send("DELETE", "eu-west-n", undefined, eu);
  assert.deepEqual(
    [d1, d2],
    [204, 404],
    `BE-023: repeating ${deleteOp} returned ${String(d1)} then ${String(d2)}, want 204 then 404`,
  );
  assert.ok(
    !(await api.parent("eu-west-n")).exists,
    `BE-023: eu-west-n still exists after ${deleteOp}`,
  );
}

// Whether walking up from code ends at a top-level region; a cycle never does.
async function reachesRoot(api: RegionAPI, code: string): Promise<boolean> {
  let at = code;
  for (let i = 0; i < 10; i++) {
    const p = await api.parent(at);
    if (!p.exists) return false;
    if (p.parent === null) return true;
    at = p.parent;
  }
  return false;
}

// Racing writes can't break the tree, as an admin covering eu, over a
// few rounds: two regions moved under each other at the same moment (at most
// one succeeds, no cycle remains), and a region deleted while a child is
// created under it (no orphan, no 5xx: the losing request gets 404 or 409).
export async function assertConcurrentTreeWrites(
  putOp: string,
  deleteOp: string,
  api: RegionAPI,
): Promise<void> {
  const eu = ["eu"];
  for (let i = 0; i < 3; i++) {
    const a = `eu-west-r${String(i)}a`;
    const b = `eu-west-r${String(i)}b`;
    await api.send("PUT", a, "eu-west", eu);
    await api.send("PUT", b, "eu-west", eu);
    const moves = await Promise.all([
      api.send("PUT", a, b, eu),
      api.send("PUT", b, a, eu),
    ]);
    assert.ok(
      !(moves[0] < 300 && moves[1] < 300),
      `BE-024: racing ${putOp} of ${a} under ${b} and ${b} under ${a} both succeeded (${moves.join(",")}); check and write inside one tree lock`,
    );
    assert.ok(
      (await reachesRoot(api, a)) && (await reachesRoot(api, b)),
      `BE-024: racing ${putOp} left a cycle between ${a} and ${b}`,
    );
    const c = `eu-west-r${String(i)}c`;
    const child = `eu-west-r${String(i)}c1`;
    await api.send("PUT", c, "eu-west", eu);
    const both = await Promise.all([
      api.send("DELETE", c, undefined, eu),
      api.send("PUT", child, c, eu),
    ]);
    const childNow = await api.parent(child);
    assert.ok(
      !childNow.exists || (await reachesRoot(api, child)),
      `BE-024: racing ${deleteOp} and ${putOp} left ${child} orphaned`,
    );
    const statuses = [...moves, ...both];
    assert.ok(
      statuses.every((s) => s < 500),
      `BE-024: racing tree writes answered ${statuses.join(",")}; a lost race is 404 or 409, never 5xx`,
    );
  }
}

// PUT and DELETE /admin/root-regions/{code} as a region-root-admin, returning the status.
export interface RootAPI {
  put: (code: string) => Promise<number>;
  delete: (code: string) => Promise<number>;
}

// Creating and deleting top-level regions keeps the tree valid. A new root is
// 201, a repeat 200; deleting an empty root is 204, then 404. A code
// that exists under a parent is 409 on create and stays where it is; deleting a
// sub-region through the root endpoint is 404 and deletes nothing; deleting a
// root with sub-regions or orders is 409. An invalid code is 400.
// Racing a root creation against a region admin creating the same code, two
// root creations, and a root deletion against a child being created under it,
// each end with one region, created once, no orphan and no 5xx.
export async function assertRootRegionWrites(
  putOp: string,
  deleteOp: string,
  roots: RootAPI,
  api: RegionAPI,
): Promise<void> {
  assert.equal(
    await roots.put("apac"),
    201,
    `BE-023: ${putOp} of a new root apac didn't return 201`,
  );
  assert.equal(
    await roots.put("apac"),
    200,
    `BE-023: repeating ${putOp} of apac didn't return 200: a repeat changes nothing`,
  );
  assert.deepEqual(
    await api.parent("apac"),
    { parent: null, exists: true },
    `BE-023: after ${putOp} apac is not a top-level region`,
  );
  const moved = await roots.put("eu-west");
  assert.equal(
    moved,
    409,
    `BE-021: ${putOp} of eu-west, which exists under eu, returned ${String(moved)}, want 409: create-only, never move a region to the top`,
  );
  const west = await api.parent("eu-west");
  assert.equal(
    west.parent,
    "eu",
    `BE-021: the refused ${putOp} moved eu-west to parent ${String(west.parent)}`,
  );
  const bad = await roots.put("Not_A_Code");
  assert.equal(
    bad,
    400,
    `${putOp} of an invalid code returned ${String(bad)}, want 400`,
  );
  await assertRootDeletes(deleteOp, roots, api);
  for (let i = 0; i < 3; i++) {
    await raceRoot(putOp, roots, api, i);
    await raceRootDelete(deleteOp, roots, api, i);
  }
}

async function assertRootDeletes(
  deleteOp: string,
  roots: RootAPI,
  api: RegionAPI,
): Promise<void> {
  const gone = await roots.delete("apac");
  assert.equal(
    gone,
    204,
    `BE-023: ${deleteOp} of the empty root apac returned ${String(gone)}, want 204`,
  );
  const again = await roots.delete("apac");
  assert.equal(
    again,
    404,
    `BE-023: repeating ${deleteOp} of apac returned ${String(again)}, want 404`,
  );
  await roots.put("ap-o");
  await api.addOrder("ap-o");
  for (const [code, why] of [
    ["eu", "it has sub-regions"],
    ["ap-o", "it has orders"],
  ] as const) {
    const s = await roots.delete(code);
    assert.equal(
      s,
      409,
      `BE-021: ${deleteOp} of ${code} returned ${String(s)}, want 409: ${why}`,
    );
    assert.ok(
      (await api.parent(code)).exists,
      `BE-021: the refused ${deleteOp} deleted ${code} anyway`,
    );
  }
  const sub = await roots.delete("us-east");
  assert.equal(
    sub,
    404,
    `BE-021: ${deleteOp} of us-east, a sub-region, returned ${String(sub)}, want 404: the root endpoint deletes only top-level regions`,
  );
  assert.ok(
    (await api.parent("us-east")).exists,
    `BE-021: ${deleteOp} deleted the sub-region us-east`,
  );
}

async function raceRoot(
  putOp: string,
  roots: RootAPI,
  api: RegionAPI,
  i: number,
): Promise<void> {
  const code = `ap-r${String(i)}`;
  const twin = `ap-t${String(i)}`;
  const mixed = await Promise.all([
    roots.put(code),
    api.send("PUT", code, "eu", ["eu"]),
  ]);
  const twins = await Promise.all([roots.put(twin), roots.put(twin)]);
  const created = (xs: number[]): number => xs.filter((s) => s === 201).length;
  assert.equal(
    created(mixed),
    1,
    `BE-024: racing ${putOp} and putRegion of ${code} created it ${String(created(mixed))} times (${mixed.join(",")}), want once`,
  );
  assert.equal(
    created(twins),
    1,
    `BE-024: racing ${putOp} of ${twin} against itself created it ${String(created(twins))} times (${twins.join(",")}), want once`,
  );
  const all = [...mixed, ...twins];
  assert.ok(
    all.every((s) => s < 500),
    `BE-024: racing ${putOp} answered ${all.join(",")}; a lost race is 200, 404 or 409, never 5xx`,
  );
}

async function raceRootDelete(
  deleteOp: string,
  roots: RootAPI,
  api: RegionAPI,
  i: number,
): Promise<void> {
  const root = `ap-d${String(i)}`;
  const child = `ap-d${String(i)}-c`;
  await roots.put(root);
  const got = await Promise.all([
    roots.delete(root),
    api.send("PUT", child, root, [root]),
  ]);
  const c = await api.parent(child);
  assert.ok(
    !c.exists || (await reachesRoot(api, child)),
    `BE-024: racing ${deleteOp} of ${root} and creating ${child} under it left ${child} orphaned`,
  );
  assert.ok(
    got.every((s) => s < 500),
    `BE-024: racing ${deleteOp} answered ${got.join(",")}; a lost race is 404 or 409, never 5xx`,
  );
}

// Drives url/admin/root-regions as a region-root-admin.
export function rootAPI(url: string): RootAPI {
  const send = (method: string) => async (code: string) =>
    (
      await fetch(`${url}/admin/root-regions/${code}`, {
        method,
        headers: { "X-User-Id": "rory", "X-User-Roles": "region-root-admin" },
        signal: requestTimeout(),
      })
    ).status;
  return { put: send("PUT"), delete: send("DELETE") };
}

// A hierarchy filter on a row-scoped list narrows the caller's scope and never
// widens it, on the seed tree (eu → eu-west, eu-central; us →
// us-east). list(scopes) sends the request as a caller covering scopes ([] =
// none). With param=<region> the list holds exactly that region's direct
// sub-regions the caller may see: no grandchildren, no siblings outside the
// scope, nothing under a region outside it (answered exactly like a region
// that doesn't exist), nothing for a caller without scope. An invalid value
// is a 4xx, and paging through a filtered list visits each row once.
export async function assertScopedFilter(
  op: string,
  param: string,
  create: (parent: string) => Promise<string>,
  list: (scopes: string[]) => PageGet,
): Promise<void> {
  const child = await create("eu-west");
  await create(child); // a grandchild of eu-west, which the filter must leave out
  const q = (v: string): string =>
    `${param}=${encodeURIComponent(v)}&limit=100`;
  const direct = await list(["eu"])(q("eu-west"));
  assert.deepEqual(
    direct.ids,
    [child],
    `${op} with ${param}=eu-west returned ${direct.ids.join(",")}, want only its direct sub-region ${child}`,
  );
  const cases: [string[], string, string[], string][] = [
    [
      ["eu-west"],
      "eu",
      ["eu-west"],
      "a sibling outside the caller's scope (eu-central) must stay hidden",
    ],
    [["eu-west"], "us", [], "the children of a region outside the scope"],
    [[], "eu", [], "a caller without scope sees nothing, filtered or not"],
  ];
  for (const [scopes, value, want, why] of cases) {
    const r = await list(scopes)(q(value));
    assert.ok(
      r.status === 200 && JSON.stringify(r.ids) === JSON.stringify(want),
      `BE-020: ${op} with ${param}=${value} as a caller covering [${scopes.join(",")}] returned ${String(r.status)} [${r.ids.join(",")}], want 200 [${want.join(",")}]: ${why}`,
    );
  }
  const hidden = await list(["eu-west"])(q("us"));
  const missing = await list(["eu-west"])(q("zz-none"));
  assert.equal(
    hidden.status,
    missing.status,
    `BE-020: ${op} answered ${String(hidden.status)} for ${param}=us (outside the scope) but ${String(missing.status)} for a region that doesn't exist: the difference reveals it`,
  );
  const bad = await list(["eu"])(`${param}=Not_A_Code`);
  assert.ok(
    bad.status >= 400 && bad.status <= 499,
    `${op} with an invalid ${param} returned ${String(bad.status)}, want 4xx`,
  );
  const seen: PageKey[] = [];
  let query = `${param}=eu&limit=1`;
  for (let i = 0; i < 5; i++) {
    const r = await list(["eu"])(query);
    seen.push(...r.ids);
    if (r.nextAfter === null) break;
    query = `${param}=eu&limit=1&after=${encodeURIComponent(String(r.nextAfter))}`;
  }
  assert.deepEqual(
    seen,
    ["eu-central", "eu-west"],
    `BE-016: paging ${op} with ${param}=eu one row at a time visited ${seen.join(",")}, want eu-central,eu-west: the cursor must keep the filter`,
  );
}

// A depth filter on a row-scoped list counts levels from the caller's covered
// regions and never widens the scope, on the seed tree (eu →
// eu-west, eu-central; us → us-east) with a child and a grandchild added
// under eu-west. depth=0 is the covered regions; each step adds one level;
// a caller covering eu-west never sees its parent or siblings; a region under
// two covered regions is listed once; a caller without scope sees nothing. A
// negative, too large or non-integer depth, or depth with parent, is a 4xx;
// paging keeps the filter. The scope cases come first: the first failed
// assertion stops the test, and a leak must be reported as a scope failure.
export async function assertDepthFilter(
  op: string,
  param: string,
  create: (parent: string) => Promise<string>,
  list: (scopes: string[]) => PageGet,
): Promise<void> {
  const child = await create("eu-west");
  const grandchild = await create(child);
  const eu = ["eu"];
  const west = ["eu-west"];
  const cases: [string[], number, string[], string, string][] = [
    [
      west,
      1,
      ["eu-west", child],
      "BE-020: ",
      "depth counts down from the covered region; its parent and siblings stay hidden",
    ],
    [
      west,
      10,
      ["eu-west", child, grandchild],
      "BE-020: ",
      "however deep, never above or beside the covered region",
    ],
    [
      ["eu", "eu-west"],
      1,
      ["eu", "eu-central", "eu-west", child],
      "BE-020: ",
      "a region under two covered regions is listed once",
    ],
    [
      [],
      5,
      [],
      "BE-020: ",
      "a caller without scope sees nothing, filtered or not",
    ],
    [eu, 0, ["eu"], "", "depth 0 is the covered regions themselves"],
    [eu, 1, ["eu", "eu-central", "eu-west"], "", "one level below eu"],
    [eu, 2, ["eu", "eu-central", "eu-west", child], "", "two levels below eu"],
    [
      eu,
      3,
      ["eu", "eu-central", "eu-west", child, grandchild],
      "",
      "three levels below eu",
    ],
    [
      ["eu-west", "us"],
      0,
      ["eu-west", "us"],
      "",
      "every covered region is a starting point",
    ],
  ];
  for (const [scopes, depth, want, tag, why] of cases) {
    const r = await list(scopes)(`${param}=${String(depth)}&limit=100`);
    assert.ok(
      r.status === 200 && JSON.stringify(r.ids) === JSON.stringify(want),
      `${tag}${op} with ${param}=${String(depth)} as a caller covering [${scopes.join(",")}] returned ${String(r.status)} [${r.ids.join(",")}], want 200 [${want.join(",")}]: ${why}`,
    );
  }
  for (const bad of [
    `${param}=-1`,
    `${param}=11`,
    `${param}=abc`,
    `${param}=1&parent=eu`,
  ]) {
    const r = await list(eu)(bad);
    assert.ok(
      r.status >= 400 && r.status <= 499,
      `${op} with ${bad} returned ${String(r.status)}, want 4xx`,
    );
  }
  const seen: PageKey[] = [];
  let query = `${param}=1&limit=1`;
  for (let i = 0; i < 6; i++) {
    const r = await list(eu)(query);
    seen.push(...r.ids);
    if (r.nextAfter === null) break;
    query = `${param}=1&limit=1&after=${encodeURIComponent(String(r.nextAfter))}`;
  }
  assert.deepEqual(
    seen,
    ["eu", "eu-central", "eu-west"],
    `BE-016: paging ${op} with ${param}=1 one row at a time visited ${seen.join(",")}, want eu,eu-central,eu-west: the cursor must keep the filter`,
  );
}

// Orders (code, parent) rows the way listRegions' sort does: by code, or by
// parent then code; a leading "-" reverses the whole order. Plain code-point
// comparison, like the C-style ordering the codes use.
function sortedCodes(rows: [string, string][], sort: string): string[] {
  const byParent = sort.replace(/^-/, "") === "parent";
  const cmp = (a: string, b: string): number => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  };
  const out = [...rows].sort((a, b) =>
    byParent ? cmp(a[1], b[1]) || cmp(a[0], b[0]) : cmp(a[0], b[0]),
  );
  if (sort.startsWith("-")) out.reverse();
  return out.map((r) => r[0]);
}

// Every order of a sortable list pages correctly, on the seed tree
// with two children added under eu-west (so the parent order has ties to
// break), as a caller covering eu and us. Each of code, -code, parent and
// -parent returns the rows in that order, and following nextAfter two rows at
// a time visits the same rows in the same order, each once. No sort means
// code. An unknown sort, a cursor that isn't one, and a cursor from another
// order are 4xx. Sorting never shows a caller covering eu-west more than its
// subtree, checked first.
export async function assertSortedPaging(
  op: string,
  param: string,
  create: (parent: string) => Promise<string>,
  list: (scopes: string[]) => PageGet,
): Promise<void> {
  const a = await create("eu-west");
  const b = await create("eu-west");
  const rows: [string, string][] = [
    ["eu", ""],
    ["eu-central", "eu"],
    ["eu-west", "eu"],
    ["us", ""],
    ["us-east", "us"],
    [a, "eu-west"],
    [b, "eu-west"],
  ];
  const west: [string, string][] = [
    ["eu-west", "eu"],
    [a, "eu-west"],
    [b, "eu-west"],
  ];
  const scoped = await list(["eu-west"])(`${param}=-parent&limit=100`);
  assert.deepEqual(
    scoped.ids,
    sortedCodes(west, "-parent"),
    `BE-020: ${op} with ${param}=-parent as a caller covering [eu-west] returned ${scoped.ids.join(",")}: sorting must not widen the scope`,
  );
  const both = list(["eu", "us"]);
  for (const sort of ["code", "-code", "parent", "-parent"]) {
    const want = sortedCodes(rows, sort);
    const full = await both(`${param}=${sort}&limit=100`);
    assert.deepEqual(
      full.ids,
      want,
      `BE-016: ${op} with ${param}=${sort} returned ${full.ids.join(",")}, want ${want.join(",")}`,
    );
    const seen: PageKey[] = [];
    let query = `${param}=${sort}&limit=2`;
    for (let i = 0; i < 10; i++) {
      const r = await both(query);
      seen.push(...r.ids);
      if (r.nextAfter === null) break;
      query = `${param}=${sort}&limit=2&after=${encodeURIComponent(String(r.nextAfter))}`;
    }
    assert.deepEqual(
      seen,
      want,
      `BE-016: paging ${op} with ${param}=${sort} two rows at a time visited ${seen.join(",")}, want ${want.join(",")}: the cursor must carry the sort key and compare in the sort's direction`,
    );
  }
  const dflt = await both("limit=100");
  assert.deepEqual(
    dflt.ids,
    sortedCodes(rows, "code"),
    `BE-016: ${op} without ${param} returned ${dflt.ids.join(",")}, want code order`,
  );
  const first = await both(`${param}=-code&limit=2`);
  assert.ok(
    first.nextAfter !== null,
    `BE-016: ${op} with ${param}=-code&limit=2 returned no nextAfter`,
  );
  for (const q of [
    `${param}=name`,
    `${param}=code&after=not-a-cursor`,
    `${param}=code&limit=2&after=${encodeURIComponent(String(first.nextAfter))}`,
  ]) {
    const r = await both(q);
    assert.ok(
      r.status >= 400 && r.status <= 499,
      `BE-016: ${op} with ${q} returned ${String(r.status)}, want 4xx: a cursor works only with the order that issued it`,
    );
  }
}

// A keyword search matches literally and stays in scope, on the seed tree with
// two children added under eu-west, as a caller covering eu and us. First the
// scope: a caller covering eu-west searching "eu" sees only eu-west
// and its children, and a caller without scope nothing. Then the literal
// match: "_", "%", "e_" and a backslash match no code, because none
// contains them; a search built with LIKE '%' || q || '%' would treat them as
// wildcards. Then the plain behaviour: substrings, case ignored, an empty
// keyword or one over 30 characters is a 4xx, and paging keeps the search.
export async function assertSearchFilter(
  op: string,
  param: string,
  create: (parent: string) => Promise<string>,
  list: (scopes: string[]) => PageGet,
): Promise<void> {
  const a = await create("eu-west");
  const b = await create("eu-west");
  const both = ["eu", "us"];
  const check = async (
    tag: string,
    scopes: string[],
    keyword: string,
    want: string[],
    why: string,
  ): Promise<void> => {
    const r = await list(scopes)(
      `${param}=${encodeURIComponent(keyword)}&limit=100`,
    );
    assert.ok(
      r.status === 200 && JSON.stringify(r.ids) === JSON.stringify(want),
      `${tag}${op} with ${param}=${JSON.stringify(keyword)} as a caller covering [${scopes.join(",")}] returned ${String(r.status)} [${r.ids.join(",")}], want 200 [${want.join(",")}]: ${why}`,
    );
  };
  await check(
    "BE-020: ",
    ["eu-west"],
    "eu",
    ["eu-west", a, b],
    "a search stays inside the caller's subtree",
  );
  await check("BE-020: ", [], "eu", [], "a caller without scope finds nothing");
  for (const k of ["_", "%", "e_", "\\"])
    await check(
      "BE-025: ",
      both,
      k,
      [],
      "no code contains it; the keyword must match literally, not as a LIKE pattern",
    );
  await check("", both, "west", ["eu-west", a, b], "a substring of the code");
  await check("", both, "EAST", ["us-east"], "case is ignored");
  await check("", both, "zzz", [], "nothing matches");
  const long = await list(both)(`${param}=${"a".repeat(31)}`);
  assert.ok(
    long.status >= 400 && long.status <= 499,
    `${op} with a 31-character ${param} returned ${String(long.status)}, want 4xx`,
  );
  const empty = await list(both)(`${param}=`);
  assert.ok(
    empty.status >= 400 && empty.status <= 499,
    `${op} with an empty ${param} returned ${String(empty.status)}, want 4xx: an empty keyword is no search`,
  );
  const seen: PageKey[] = [];
  let query = `${param}=eu&limit=2`;
  for (let i = 0; i < 10; i++) {
    const r = await list(both)(query);
    seen.push(...r.ids);
    if (r.nextAfter === null) break;
    query = `${param}=eu&limit=2&after=${encodeURIComponent(String(r.nextAfter))}`;
  }
  assert.deepEqual(
    seen,
    ["eu", "eu-central", "eu-west", a, b],
    `BE-016: paging ${op} with ${param}=eu two rows at a time visited ${seen.join(",")}: the cursor must keep the search`,
  );
}

// A POST deduplicated on a natural key (x-natural-key) can be repeated
// safely. send(key, variant) posts with that key; variants 0 and 1 differ in
// a field other than the key; stored(key) counts the rows with it. The first
// request creates (201); the same request again returns the same resource
// (200), nothing new stored; the key with another body is refused (409 or
// 422); CONCURRENT_RETRIES concurrent first requests with a new key create it once, all 2xx
// with one id; another key is another resource.
export async function assertNaturalKeyDedup(
  op: string,
  send: (
    key: string,
    variant: number,
  ) => Promise<{ status: number; id: string }>,
  stored: (key: string) => Promise<number>,
): Promise<void> {
  const first = await send("nk-1", 0);
  assert.ok(
    first.status === 201 && first.id !== "",
    `BE-023: ${op} with a new key returned ${String(first.status)} ${first.id}, want 201 with an id`,
  );
  const again = await send("nk-1", 0);
  assert.ok(
    again.status === 200 && again.id === first.id,
    `BE-023: repeating ${op} returned ${String(again.status)} with id "${again.id}", want 200 with the same id "${first.id}": a repeat is the same resource, not an error or a new one`,
  );
  const other = await send("nk-1", 1);
  assert.ok(
    other.status === 409 || other.status === 422,
    `BE-023: ${op} with a used key and another body returned ${String(other.status)}, want 409 or 422`,
  );
  assert.equal(
    await stored("nk-1"),
    1,
    `BE-023: after repeats of ${op}, the key is stored more than once`,
  );
  const got = await Promise.all(
    Array.from({ length: CONCURRENT_RETRIES }, () => send("nk-2", 0)),
  );
  const ids = new Set(got.map((r) => r.id));
  assert.ok(
    got.every((r) => r.status === 200 || r.status === 201) && ids.size === 1,
    `BE-023: ${String(CONCURRENT_RETRIES)} concurrent ${op} with one key answered ${JSON.stringify(got)}; want 2xx and one id: a lost race returns the winner's resource`,
  );
  const created = got.filter((r) => r.status === 201).length;
  const count = await stored("nk-2");
  assert.ok(
    created === 1 && count === 1,
    `BE-023: ${String(CONCURRENT_RETRIES)} concurrent ${op} with one key created ${String(created)} and stored ${String(count)} rows, want 1 and 1`,
  );
  const next = await send("nk-3", 0);
  assert.notEqual(
    next.id,
    first.id,
    `BE-023: ${op} with another key returned the first resource ${first.id}`,
  );
}

// Posts a payment for orderId to url/payments as the payment processor; variant 1 changes the amount.
export function sendPayment(
  url: string,
  orderId: number,
): (key: string, variant: number) => Promise<{ status: number; id: string }> {
  return async (key, variant) => {
    const res = await fetch(`${url}/payments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-User-Id": "psp",
        "X-User-Roles": "payment-processor",
      },
      body: JSON.stringify({ paymentRef: key, orderId, amount: 100 + variant }),
      signal: requestTimeout(),
    });
    const out = (res.ok ? await res.json() : {}) as { id?: number };
    return {
      status: res.status,
      id: out.id === undefined ? "" : String(out.id),
    };
  };
}

export const storedPayments =
  (pool: Pool) =>
  async (key: string): Promise<number> =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM payments WHERE payment_ref = $1",
          [key],
        )
      ).rows[0]?.n,
    );

// Counts the orders stored with an idempotency key.
export const storedOrders =
  (pool: Pool) =>
  async (key: string): Promise<number> =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM orders WHERE idempotency_key = $1",
          [key],
        )
      ).rows[0]?.n,
    );

// Sets a stored order's status directly in the table, behind the API's back.
export const setOrderStatus =
  (pool: Pool) =>
  async (id: string, status: string): Promise<void> => {
    await pool.query("UPDATE orders SET status = $1 WHERE id = $2", [
      status,
      id,
    ]);
  };
