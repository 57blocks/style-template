import "reflect-metadata";

import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../src/app.module.js";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../src/orders/orders.service.js";
import {
  assertIdempotentEndpoint,
  assertNaturalKeyDedup,
  assertOwnerScoped,
  assertPageBounds,
  assertRoleCoverage,
  assertRowScoped,
  assertRouteCoverage,
  body,
  countingPool,
  createInRegion,
  getOrders,
  postOrder,
  reset,
  routesOf,
  seedOrders,
  sendPayment,
  storedPayments,
  supportProbe,
} from "./contract.js";

const { pool } = countingPool();
after(() => pool.end());
// Compiled to dist-test/test/, so the spec is three levels up.
const SPEC = fileURLToPath(new URL("../../../../contracts/api/openapi.yaml", import.meta.url));

// The real AppModule, guard included; only the database pool is the test's.
async function startApp(): Promise<{ app: INestApplication; url: string }> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  return { app, url: await app.getUrl() };
}

const stored = async (key: string): Promise<number> =>
  Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n);

test("createOrder endpoint honours Idempotency-Key", async () => {
  await reset(pool);
  const { app, url } = await startApp();
  try {
    await assertIdempotentEndpoint("createOrder", postOrder(url), stored);
  } finally {
    await app.close();
  }
});

test("listOrders endpoint is paged", async () => {
  const { app, url } = await startApp();
  try {
    await assertPageBounds("listOrders", MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE, (n) => seedOrders(pool, n), getOrders(url));
  } finally {
    await app.close();
  }
});

test("every route is in the spec and needs a caller", async () => {
  const { app, url } = await startApp();
  try {
    const controllers = Reflect.getMetadata("controllers", AppModule) as (new (...args: never[]) => unknown)[];
    await assertRouteCoverage(SPEC, routesOf(controllers), async (method, path) => (await fetch(`${url}${path}`, { method, signal: AbortSignal.timeout(5000) })).status);
  } finally {
    await app.close();
  }
});

test("orders are owner-scoped", async () => {
  await reset(pool);
  const { app, url } = await startApp();
  let n = 0;
  const create = async (caller: string): Promise<string> => {
    n++;
    const res = await fetch(`${url}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-User-Id": caller, "Idempotency-Key": `owner-key-${String(n)}` },
      body: body(0),
      signal: AbortSignal.timeout(5000),
    });
    return String(((await res.json()) as { id: number }).id);
  };
  try {
    await assertOwnerScoped("getOrder", create, async (caller, id) => {
      const res = await fetch(`${url}/orders/${id}`, { headers: { "X-User-Id": caller }, signal: AbortSignal.timeout(5000) });
      const out = (res.ok ? await res.json() : {}) as { id?: number };
      return { status: res.status, sees: res.ok && String(out.id) === id };
    });
    await assertOwnerScoped("listOrders", create, async (caller, id) => {
      const page = await getOrders(url, caller)("limit=100");
      return { status: page.status, sees: page.ids.map(String).includes(id) };
    });
  } finally {
    await app.close();
  }
});

test("every route enforces its x-roles", async () => {
  const { app, url } = await startApp();
  try {
    const controllers = Reflect.getMetadata("controllers", AppModule) as (new (...args: never[]) => unknown)[];
    await assertRoleCoverage(SPEC, routesOf(controllers), async (method, path, roles) =>
      (await fetch(`${url}${path}`, { method, headers: { "X-User-Id": "carol", "X-User-Roles": roles.join(",") }, signal: AbortSignal.timeout(5000) })).status,
    );
  } finally {
    await app.close();
  }
});

test("support orders are region-scoped", async () => {
  await reset(pool);
  const { app, url } = await startApp();
  try {
    await assertRowScoped("supportGetOrder", createInRegion(pool), supportProbe(url));
  } finally {
    await app.close();
  }
});

test("recordPayment is deduplicated on paymentRef", async () => {
  await reset(pool);
  const order = await pool.query<{ id: string }>("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id");
  const { app, url } = await startApp();
  try {
    await assertNaturalKeyDedup("recordPayment", sendPayment(url, Number(order.rows[0]?.id)), storedPayments(pool));
  } finally {
    await app.close();
  }
});
