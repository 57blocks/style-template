// The query counters behind assertQueryBudget (BE-008), for each way a Node
// project talks to Postgres: pg (countingPool), Kysely on that pool or on its
// own (kyselyQueryCounter), and Prisma (prismaQueryCounter). For each, an N+1
// listing (one query per order for its items) must fail the budget and a
// listing with a constant number of queries must pass.
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { PrismaPg } from "@prisma/adapter-pg";
import { type Generated, Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";

import {
  assertQueryBudget,
  countingPool,
  kyselyQueryCounter,
  prismaQueryCounter,
  reset,
} from "./contract.js";
import { PrismaClient } from "./prisma/generated/client.js";

const { pool, counter } = countingPool();
const url = process.env.STYLE_TEST_DATABASE_URL ?? "";

interface Database {
  orders: { id: Generated<string>; status: string; owner_id: string | null };
  order_items: {
    id: Generated<string>;
    order_id: string;
    sku: string;
    quantity: string;
  };
}

// n orders with two items each.
async function seed(n: number): Promise<void> {
  await reset(pool);
  await pool.query(
    "INSERT INTO orders (status, owner_id) SELECT 'new', 'alice' FROM generate_series(1, $1)",
    [n],
  );
  await pool.query(
    "INSERT INTO order_items (order_id, sku, quantity) SELECT o.id, 'sku-' || k, 1 FROM orders o, generate_series(1, 2) k",
  );
}

// --- Kysely --------------------------------------------------------------------

async function listNPlusOne(db: Kysely<Database>): Promise<number> {
  const orders = await db.selectFrom("orders").select(["id"]).execute();
  for (const o of orders)
    await db
      .selectFrom("order_items")
      .select(["sku"])
      .where("order_id", "=", o.id)
      .execute();
  return orders.length;
}
async function listInTwo(db: Kysely<Database>): Promise<number> {
  const orders = await db.selectFrom("orders").select(["id"]).execute();
  if (orders.length > 0)
    await db
      .selectFrom("order_items")
      .select(["order_id", "sku"])
      .where(
        "order_id",
        "in",
        orders.map((o) => o.id),
      )
      .execute();
  return orders.length;
}

void test("Kysely on countingPool's pool: N+1 fails the budget, two queries pass", async () => {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  await assert.rejects(
    assertQueryBudget("listOrders (kysely, N+1)", 2, counter, seed, () =>
      listNPlusOne(db),
    ),
    /BE-008: .* the count grows with the rows \(N\+1\)/,
  );
  await assertQueryBudget("listOrders (kysely)", 2, counter, seed, () =>
    listInTwo(db),
  );
});

void test("Kysely on a pool of its own: kyselyQueryCounter counts through `log`", async () => {
  const { counter: kc, log } = kyselyQueryCounter();
  const own = new Pool({ connectionString: url });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: own }),
    log,
  });
  try {
    await assert.rejects(
      assertQueryBudget("listOrders (kysely log, N+1)", 2, kc, seed, () =>
        listNPlusOne(db),
      ),
      /N\+1/,
    );
    await assertQueryBudget("listOrders (kysely log)", 2, kc, seed, () =>
      listInTwo(db),
    );
  } finally {
    await db.destroy();
  }
});

void test("Kysely built elsewhere: kyselyQueryCounter's plugin counts on db.withPlugin", async () => {
  const { counter: kc, plugin } = kyselyQueryCounter();
  const own = new Pool({ connectionString: url });
  const built = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: own }),
  });
  const db = built.withPlugin(plugin);
  try {
    await assert.rejects(
      assertQueryBudget("listOrders (kysely plugin, N+1)", 2, kc, seed, () =>
        listNPlusOne(db),
      ),
      /N\+1/,
    );
    await assertQueryBudget("listOrders (kysely plugin)", 2, kc, seed, () =>
      listInTwo(db),
    );
  } finally {
    await built.destroy();
  }
});

// --- Prisma --------------------------------------------------------------------

void test("Prisma: prismaQueryCounter counts SQL statements, an include's included", async () => {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
    log: [{ emit: "event", level: "query" }],
  });
  const pc = prismaQueryCounter(prisma);
  try {
    await assert.rejects(
      assertQueryBudget("listOrders (prisma, N+1)", 2, pc, seed, async () => {
        const orders = await prisma.order.findMany({ select: { id: true } });
        for (const o of orders)
          await prisma.orderItem.findMany({ where: { orderId: o.id } });
        return orders.length;
      }),
      /N\+1/,
    );
    await assertQueryBudget(
      "listOrders (prisma)",
      2,
      pc,
      seed,
      async () =>
        (await prisma.order.findMany({ include: { items: true } })).length,
    );
  } finally {
    await prisma.$disconnect();
  }
});

after(async () => {
  await pool.end();
});
