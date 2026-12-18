// Runs the BE-008/BE-009 contract against a deliberately broken repository.
// `make verify` requires these tests to FAIL with both rule ids.
import "reflect-metadata";

import { after, test } from "node:test";

import { assertIdempotent, assertQueryBudget, countingPool, reset } from "../../test/contract.js";

const { pool, counter } = countingPool();
after(() => pool.end());

test("bad listOrders (N+1)", async () => {
  const seed = async (n: number): Promise<void> => {
    await reset(pool);
    for (let i = 0; i < n; i++) await pool.query("INSERT INTO orders (status) VALUES ('new')");
  };
  await assertQueryBudget("listOrders", 2, counter, seed, async () => {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM orders ORDER BY id");
    for (const o of rows) await pool.query("SELECT * FROM order_items WHERE order_id = $1", [o.id]);
    return rows.length;
  });
});

test("bad createOrder (ignores the key)", async () => {
  await reset(pool);
  await assertIdempotent(
    "createOrder",
    async () => (await pool.query<{ id: string }>("INSERT INTO orders (status) VALUES ('new') RETURNING id")).rows[0]?.id ?? "",
    async (key) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n),
  );
});
