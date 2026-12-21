import "reflect-metadata";

import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { AppModule } from "../src/app.module.js";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../src/platform/paging.js";
import { withAppUrl } from "./app.js";
import {
  ALICE,
  assertIdempotentEndpoint,
  assertNaturalKeyDedup,
  assertOwnerScoped,
  assertPageBounds,
  assertReplayReturnsStored,
  assertRoleCoverage,
  assertRouteCoverage,
  assertRowScoped,
  countingPool,
  createInRegion,
  getOrders,
  postOrder,
  requestTimeout,
  reset,
  routesOf,
  seedOrders,
  sendPayment,
  setOrderStatus,
  storedOrders,
  storedPayments,
  supportProbe,
} from "./contract.js";

const { pool } = countingPool();
after(() => pool.end());
// Compiled to dist-test/test/, so the spec is three levels up.
const SPEC = fileURLToPath(
  new URL("../../../../contracts/api/openapi.yaml", import.meta.url),
);

// The controllers AppModule declares, for the route and role checks.
const controllers = Reflect.getMetadata("controllers", AppModule) as (new (
  ...args: never[]
) => unknown)[];

void test("createOrder endpoint honours Idempotency-Key", async () => {
  await reset(pool);
  await withAppUrl(pool, async (url) => {
    await assertIdempotentEndpoint(
      "createOrder",
      postOrder(url),
      storedOrders(pool),
    );
    await assertReplayReturnsStored(
      "createOrder",
      postOrder(url),
      setOrderStatus(pool),
    );
  });
});

void test("listOrders endpoint is paged", () =>
  withAppUrl(pool, (url) =>
    assertPageBounds(
      "listOrders",
      MAX_PAGE_SIZE,
      DEFAULT_PAGE_SIZE,
      (n) => seedOrders(pool, n),
      getOrders(url),
    ),
  ));

void test("every route is in the spec and needs a caller", () =>
  withAppUrl(pool, (url) =>
    assertRouteCoverage(
      SPEC,
      routesOf(controllers),
      async (method, path) =>
        (await fetch(`${url}${path}`, { method, signal: requestTimeout() }))
          .status,
    ),
  ));

void test("orders are owner-scoped", async () => {
  await reset(pool);
  await withAppUrl(pool, async (url) => {
    let n = 0;
    const create = async (caller: string): Promise<string> => {
      n++;
      return (await postOrder(url)(caller, `owner-key-${String(n)}`, 0)).id;
    };
    await assertOwnerScoped("getOrder", create, async (caller, id) => {
      const res = await fetch(`${url}/orders/${id}`, {
        headers: { "X-User-Id": caller },
        signal: requestTimeout(),
      });
      const out = (res.ok ? await res.json() : {}) as { id?: number };
      return { status: res.status, sees: res.ok && String(out.id) === id };
    });
    await assertOwnerScoped("listOrders", create, async (caller, id) => {
      const page = await getOrders(url, caller)("limit=100");
      return { status: page.status, sees: page.ids.map(String).includes(id) };
    });
  });
});

void test("every route enforces its x-roles", () =>
  withAppUrl(pool, (url) =>
    assertRoleCoverage(
      SPEC,
      routesOf(controllers),
      async (method, path, roles) =>
        (
          await fetch(`${url}${path}`, {
            method,
            headers: { "X-User-Id": "carol", "X-User-Roles": roles.join(",") },
            signal: requestTimeout(),
          })
        ).status,
    ),
  ));

void test("support orders are region-scoped", async () => {
  await reset(pool);
  await withAppUrl(pool, (url) =>
    assertRowScoped("supportGetOrder", createInRegion(pool), supportProbe(url)),
  );
});

void test("recordPayment is deduplicated on paymentRef", async () => {
  await reset(pool);
  const order = await pool.query<{ id: string }>(
    "INSERT INTO orders (status, owner_id) VALUES ('new', $1) RETURNING id",
    [ALICE],
  );
  await withAppUrl(pool, (url) =>
    assertNaturalKeyDedup(
      "recordPayment",
      sendPayment(url, Number(order.rows[0]?.id)),
      storedPayments(pool),
    ),
  );
});
