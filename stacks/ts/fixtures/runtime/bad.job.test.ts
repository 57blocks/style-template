// Runs the single-flight contract against two broken cleanup jobs: one with no
// advisory lock (every instance runs it at once), one that never unlocks (every
// later run skips). `make verify` requires both to FAIL with BE-015.
import "reflect-metadata";

import { after, test } from "node:test";

import { EXPIRE_IDEMPOTENCY_KEYS_LOCK } from "../../src/jobs/expire-idempotency-keys.js";
import { expireIdempotencyKeysOn, OrdersRepository } from "../../src/orders/orders.repository.js";
import { assertSingleFlight, countingPool, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

const seed = async (): Promise<void> => {
  await new OrdersRepository(pool).create("alice", "job-old", "fingerprint", 1);
  await pool.query("UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'");
};
const pending = async (): Promise<number> => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = 'job-old'")).rows[0]?.n);

test("bad job (no lock)", async () => {
  await reset(pool);
  await assertSingleFlight("expire-idempotency-keys", pool, EXPIRE_IDEMPOTENCY_KEYS_LOCK, seed, pending, async () => {
    await expireIdempotencyKeysOn(pool, 24 * 3600, 1000);
    return true;
  });
});

test("bad job (leaks the lock)", async () => {
  await reset(pool);
  await assertSingleFlight("expire-idempotency-keys", pool, EXPIRE_IDEMPOTENCY_KEYS_LOCK, seed, pending, async () => {
    const client = await pool.connect();
    try {
      const got = (await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [EXPIRE_IDEMPOTENCY_KEYS_LOCK])).rows[0]?.ok;
      if (got !== true) return false;
      await expireIdempotencyKeysOn(client, 24 * 3600, 1000);
      return true; // forgot pg_advisory_unlock; the client goes back to the pool locked
    } finally {
      client.release();
    }
  });
});
