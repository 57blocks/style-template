// The key cleanup job (BE-014), run once per invocation:
// `node dist/src/jobs/expire-idempotency-keys.js`. A scheduler runs it
// (contracts/deploy/jobs.yaml). Each run takes a Postgres advisory lock first and skips
// when another run holds it (BE-015).
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { loadConfig } from "../config.js";
import { logger } from "../logger.js";
import { expireIdempotencyKeysOn } from "../orders/orders.repository.js";
import {
  EXPIRE_BATCH_SIZE,
  IDEMPOTENCY_TTL_SECONDS,
} from "../orders/orders.service.js";

// lockId in contracts/deploy/jobs.yaml, shared by every stack.
export const EXPIRE_IDEMPOTENCY_KEYS_LOCK = "4815162342";

export interface JobResult {
  ran: boolean;
  released: number;
}

// The lock is a session lock, so the run pins one client: the lock, every
// batch and the unlock all run on it.
export async function runExpireIdempotencyKeys(
  pool: Pool,
  ttlSeconds: number,
  batch: number,
): Promise<JobResult> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [EXPIRE_IDEMPOTENCY_KEYS_LOCK],
    );
    if (rows[0]?.locked !== true) return { ran: false, released: 0 };
    try {
      const released = await expireIdempotencyKeysOn(client, ttlSeconds, batch);
      return { ran: true, released };
    } finally {
      // Unlock on the same client, even on error: a lock left on a pooled
      // client would make every later run skip.
      await client.query("SELECT pg_advisory_unlock($1)", [
        EXPIRE_IDEMPOTENCY_KEYS_LOCK,
      ]);
    }
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: loadConfig().databaseUrl });
  try {
    const result = await runExpireIdempotencyKeys(
      pool,
      IDEMPOTENCY_TTL_SECONDS,
      EXPIRE_BATCH_SIZE,
    );
    logger.info({ ...result }, "expire-idempotency-keys done");
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
