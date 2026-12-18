// Runs the expiry contract against a cleanup job with its comparison the wrong
// way round (created_at > now() - ttl): it releases live keys and keeps expired
// ones. `make verify` requires it to FAIL with BE-014.
import "reflect-metadata";

import { after, test } from "node:test";

import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { assertKeyExpiry, countingPool, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

test("bad key expiry (comparison reversed)", async () => {
  await reset(pool);
  const repo = new OrdersRepository(pool);
  await assertKeyExpiry("createOrder", 24 * 3600, {
    create: async (key) => String(await repo.create("alice", key, "fingerprint", 1)),
    age: async (key, by) => {
      await pool.query("UPDATE orders SET created_at = now() - make_interval(secs => $1) WHERE idempotency_key = $2", [by, key]);
    },
    expire: async (ttl) => {
      await pool.query(
        "UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL WHERE idempotency_key IS NOT NULL AND created_at > now() - make_interval(secs => $1)",
        [ttl],
      );
    },
    stored: async (key) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n),
  });
});
