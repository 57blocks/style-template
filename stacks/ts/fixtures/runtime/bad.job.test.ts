// Runs the single-flight contract against two broken jobs: one with no
// advisory lock (every instance runs it at once), one that never unlocks (every
// later run skips). `make verify` requires both to FAIL with BE-015.
import { after, test } from "node:test";

import { assertSingleFlight, countingPool, pendingProbe, PROBE_JOB, PROBE_LOCK_ID, PROBE_OWNER, reset, seedProbe } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

const seed = (): Promise<void> => seedProbe(pool);
const pending = (): Promise<number> => pendingProbe(pool);

test("bad job (no lock)", async () => {
  await reset(pool);
  await assertSingleFlight(PROBE_JOB, pool, PROBE_LOCK_ID, seed, pending, async () => {
    await pool.query("DELETE FROM orders WHERE owner_id = $1", [PROBE_OWNER]);
    return true;
  });
});

test("bad job (leaks the lock)", async () => {
  await reset(pool);
  await assertSingleFlight(PROBE_JOB, pool, PROBE_LOCK_ID, seed, pending, async () => {
    const client = await pool.connect();
    try {
      const got = (await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [PROBE_LOCK_ID])).rows[0]?.ok;
      if (got !== true) return false;
      await client.query("DELETE FROM orders WHERE owner_id = $1", [PROBE_OWNER]);
      return true; // forgot pg_advisory_unlock; the client goes back to the pool locked
    } finally {
      client.release();
    }
  });
});
