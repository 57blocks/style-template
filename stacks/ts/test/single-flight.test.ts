import { after, test } from "node:test";

import { runSingleFlight } from "../src/platform/single-flight.js";
import {
  assertSingleFlight,
  countingPool,
  pendingProbe,
  PROBE_JOB,
  PROBE_LOCK_ID,
  PROBE_OWNER,
  reset,
  seedProbe,
} from "./contract.js";

const { pool } = countingPool();
after(() => pool.end());

void test("runSingleFlight is single-flight", async () => {
  await reset(pool);
  await assertSingleFlight(
    PROBE_JOB,
    pool,
    PROBE_LOCK_ID,
    () => seedProbe(pool),
    () => pendingProbe(pool),
    async () =>
      runSingleFlight(pool, PROBE_LOCK_ID, async (client) => {
        await client.query("DELETE FROM orders WHERE owner_id = $1", [
          PROBE_OWNER,
        ]);
      }),
  );
});
