// Session-level advisory locks. Built on one pinned client: Postgres ties the
// lock to that session, so take and release it on the same client.
import type { PoolClient } from "pg";

export class LocksRepository {
  constructor(private readonly client: PoolClient) {}

  // False when another session holds lockId.
  async tryLock(lockId: string): Promise<boolean> {
    const { rows } = await this.client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [lockId],
    );
    return rows[0]?.locked === true;
  }

  // Fails when this session didn't hold lockId: whoever called it lost track
  // of the lock, and a silent false would hide that.
  async unlock(lockId: string): Promise<void> {
    const { rows } = await this.client.query<{ unlocked: boolean }>(
      "SELECT pg_advisory_unlock($1) AS unlocked",
      [lockId],
    );
    if (rows[0]?.unlocked !== true) {
      throw new Error(`advisory lock ${lockId} was not held by this session`);
    }
  }
}
