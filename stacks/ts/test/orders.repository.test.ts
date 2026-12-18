import "reflect-metadata";

import { after, test } from "node:test";

import { OrdersRepository } from "../src/orders/orders.repository.js";
import { assertIdempotent, assertKeyExpiry, assertQueryBudget, countingPool, reset } from "./contract.js";

const { pool, counter } = countingPool();
after(() => pool.end());

async function seedOrders(n: number): Promise<void> {
  await reset(pool);
  for (let i = 0; i < n; i++) {
    const { rows } = await pool.query<{ id: string }>("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id");
    for (let j = 0; j < 3; j++) {
      await pool.query("INSERT INTO order_items (order_id, sku, quantity) VALUES ($1, $2, 1)", [rows[0]?.id, `sku-${String(i)}-${String(j)}`]);
    }
  }
}

test("listOrders stays within its query budget", async () => {
  const repo = new OrdersRepository(pool);
  await assertQueryBudget("listOrders", 2, counter, seedOrders, async () => (await repo.listWithItems("alice", 100)).length);
});

test("createOrder is idempotent", async () => {
  await reset(pool);
  const repo = new OrdersRepository(pool);
  await assertIdempotent(
    "createOrder",
    async (key) => String(await repo.create("alice", key, "fingerprint", 1)),
    async (key) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n),
  );
});

test("createOrder keys expire", async () => {
  await reset(pool);
  const repo = new OrdersRepository(pool);
  await assertKeyExpiry("createOrder", 24 * 3600, {
    create: async (key) => String(await repo.create("alice", key, "fingerprint", 1)),
    age: async (key, by) => {
      await pool.query("UPDATE orders SET created_at = now() - make_interval(secs => $1) WHERE idempotency_key = $2", [by, key]);
    },
    // Batches of 2, so three expired keys take more than one statement.
    expire: async (ttl) => {
      await repo.expireIdempotencyKeys(ttl, 2);
    },
    stored: async (key) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n),
  });
});
