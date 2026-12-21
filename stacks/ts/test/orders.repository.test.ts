import "reflect-metadata";

import { after, test } from "node:test";

import { OrdersRepository } from "../src/orders/orders.repository.js";
import {
  ALICE,
  assertIdempotent,
  assertQueryBudget,
  countingPool,
  reset,
  storedOrders,
} from "./contract.js";

const { pool, counter } = countingPool();
after(() => pool.end());

// Empty the order tables and store n of Alice's orders with three items each.
async function seedOrdersWithItems(n: number): Promise<void> {
  await reset(pool);
  for (let i = 0; i < n; i++) {
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO orders (status, owner_id) VALUES ('new', $1) RETURNING id",
      [ALICE],
    );
    for (let j = 0; j < 3; j++) {
      await pool.query(
        "INSERT INTO order_items (order_id, sku, quantity) VALUES ($1, $2, 1)",
        [rows[0]?.id, `sku-${String(i)}-${String(j)}`],
      );
    }
  }
}

void test("listOrders stays within its query budget", async () => {
  const repo = new OrdersRepository(pool);
  await assertQueryBudget(
    "listOrders",
    2,
    counter,
    seedOrdersWithItems,
    async () => (await repo.listWithItems(ALICE, 100)).length,
  );
});

void test("createOrder is idempotent", async () => {
  await reset(pool);
  const repo = new OrdersRepository(pool);
  await assertIdempotent(
    "createOrder",
    async (key) => String((await repo.create(ALICE, key, "fingerprint", 1)).id),
    storedOrders(pool),
  );
});
