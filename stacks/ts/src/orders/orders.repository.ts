// The only layer that talks to Postgres (BE-001).
import { Injectable } from "@nestjs/common";
import { Pool, type PoolClient } from "pg";

// The idempotency key was already used with a different request (BE-012).
export class IdempotencyConflictError extends Error {}

// Every region in scope for $2: each of them and, through the regions table,
// everything below them (BE-020). Never upwards: a sub-region doesn't see its
// parent's rows. Unknown codes and an empty list give an empty scope.
export const REGION_SCOPE_SQL =
  "WITH RECURSIVE scope(code) AS (SELECT code FROM regions WHERE code = ANY($2::text[]) UNION SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code)";

export interface OrderRow {
  id: number;
  status: string;
}

export interface OrderWithItems extends OrderRow {
  items: { sku: string; quantity: number }[];
}

@Injectable()
export class OrdersRepository {
  constructor(private readonly pool: Pool) {}

  // An order whose region is in the scope of regions (BE-020).
  async findInRegion(
    regions: string[],
    id: number,
  ): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      `${REGION_SCOPE_SQL} SELECT id, status FROM orders WHERE id = $1 AND region IN (SELECT code FROM scope)`,
      [id, regions],
    );
    const row = result.rows[0];
    return row && { id: Number(row.id), status: row.status };
  }

  // Any owner's order, for role-gated support access (BE-019).
  async findAnyById(id: number): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row && { id: Number(row.id), status: row.status };
  }

  // One of owner's orders (BE-018); another owner's is undefined, like a
  // missing one. Values are bind parameters ($1), never interpolated (BE-002).
  async findById(owner: string, id: number): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE id = $1 AND owner_id = $2",
      [id, owner],
    );
    const row = result.rows[0];
    // pg returns bigint columns as strings; convert at the boundary.
    return row && { id: Number(row.id), status: row.status };
  }

  // Up to limit orders with ids above after, with their items, in two
  // statements whatever the page size (BE-008). Keyset paging costs the same on
  // every page.
  async listWithItems(
    owner: string,
    limit: number,
    after = 0,
  ): Promise<OrderWithItems[]> {
    // pg returns bigint columns as strings; convert at the boundary.
    const orders = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE owner_id = $3 AND id > $2 ORDER BY id LIMIT $1",
      [limit, after, owner],
    );
    const byId = new Map<number, OrderWithItems>(
      orders.rows.map((o) => [
        Number(o.id),
        { id: Number(o.id), status: o.status, items: [] },
      ]),
    );
    if (byId.size === 0) return [];
    const items = await this.pool.query<{
      orderId: string;
      sku: string;
      quantity: string;
    }>(
      'SELECT order_id AS "orderId", sku, quantity FROM order_items WHERE order_id = ANY($1) ORDER BY id',
      [[...byId.keys()]],
    );
    for (const it of items.rows) {
      byId.get(Number(it.orderId))?.items.push({
        sku: it.sku,
        quantity: Number(it.quantity),
      });
    }
    return [...byId.values()];
  }

  // Insert once per (scope, key) (BE-009, BE-011, BE-013): the scope is the
  // caller. A repeat with the same fingerprint returns the first order;
  // another fingerprint is a conflict (BE-012).
  async create(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    customerId: number,
  ): Promise<number> {
    const inserted = await this.pool.query<{ id: string }>(
      "INSERT INTO orders (status, customer_id, owner_id, idempotency_scope, idempotency_key, idempotency_fingerprint) VALUES ('new', $1, $2, $2, $3, $4) ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id",
      [customerId, scope, idempotencyKey, fingerprint],
    );
    const created = inserted.rows[0];
    if (created !== undefined) return Number(created.id);
    const { rows } = await this.pool.query<{
      id: string;
      fingerprint: string | null;
    }>(
      'SELECT id, idempotency_fingerprint AS "fingerprint" FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2',
      [scope, idempotencyKey],
    );
    const existing = rows[0];
    if (existing === undefined) {
      throw new Error(`order for idempotency key ${idempotencyKey} vanished`);
    }
    if (existing.fingerprint !== fingerprint) {
      throw new IdempotencyConflictError(idempotencyKey);
    }
    return Number(existing.id);
  }

  // Release the keys of orders created more than ttlSeconds ago (BE-014).
  async expireIdempotencyKeys(
    ttlSeconds: number,
    batch: number,
  ): Promise<number> {
    return expireIdempotencyKeysOn(this.pool, ttlSeconds, batch);
  }
}

// What expireIdempotencyKeysOn runs statements on: the pool, or one client
// when a job needs every statement on one session (its advisory lock).
export type Queryable = Pick<PoolClient, "query">;

// Release the keys of orders created more than ttlSeconds ago (BE-014), batch
// rows per statement so no statement holds many row locks. Orders are kept.
export async function expireIdempotencyKeysOn(
  db: Queryable,
  ttlSeconds: number,
  batch: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await db.query(
      "UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL WHERE id IN (SELECT id FROM orders WHERE idempotency_key IS NOT NULL AND created_at < now() - make_interval(secs => $1) ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)",
      [ttlSeconds, batch],
    );
    const released = res.rowCount ?? 0;
    total += released;
    if (released < batch) return total;
  }
}
