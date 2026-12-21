// Every scheduled job runs its work through runSingleFlight, so runs never
// overlap across instances: a run that finds the lock taken skips.
import type { Pool, PoolClient } from "pg";

import { LocksRepository } from "./locks.repository.js";

// Returns false when another session holds lockId. The lock is a session lock,
// so one pinned client takes it, runs the work and unlocks it.
export async function runSingleFlight(
  pool: Pool,
  lockId: string,
  work: (client: PoolClient) => Promise<void>,
): Promise<boolean> {
  const client = await pool.connect();
  let mayHoldLock = false;
  try {
    const locks = new LocksRepository(client);
    if (!(await locks.tryLock(lockId))) return false;
    mayHoldLock = true;
    try {
      await work(client);
    } finally {
      // Unlock on the same client, even on error. If unlocking fails, its
      // error is thrown and mayHoldLock stays true.
      await locks.unlock(lockId);
      mayHoldLock = false;
    }
    return true;
  } finally {
    // A session that may still hold the lock is destroyed, not pooled: left
    // in the pool, it would make every later run skip.
    client.release(mayHoldLock);
  }
}
