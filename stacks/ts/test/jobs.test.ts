import "reflect-metadata";

import { after, test } from "node:test";

import { EXPIRE_IDEMPOTENCY_KEYS_LOCK, runExpireIdempotencyKeys } from "../src/jobs/expire-idempotency-keys.js";
import { OrdersRepository } from "../src/orders/orders.repository.js";
import { assertSingleFlight, countingPool, reset } from "./contract.js";

const { pool } = countingPool();
after(() => pool.end());

test("expire-idempotency-keys is single-flight", async () => {
  await reset(pool);
  await assertSingleFlight(
    "expire-idempotency-keys",
    pool,
    EXPIRE_IDEMPOTENCY_KEYS_LOCK,
    async () => {
      await new OrdersRepository(pool).create("alice", "job-old", "fingerprint", 1);
      await pool.query("UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'");
    },
    async () => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = 'job-old'")).rows[0]?.n),
    async () => (await runExpireIdempotencyKeys(pool, 24 * 3600, 1000)).ran,
  );
});
