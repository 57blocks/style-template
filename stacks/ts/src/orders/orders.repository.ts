// The only layer that talks to Postgres for orders.
import { Injectable } from "@nestjs/common";
import { Pool } from "pg";

import { REGION_SCOPE_SQL } from "../regions/regions.repository.js";

// The idempotency key was already used with a different request.
export class IdempotencyConflictError extends Error {}

export interface OrderRow {
  id: number;
  status: string;
}

export interface OrderWithItems extends OrderRow {
  items: { sku: string; quantity: number }[];
}

// pg returns bigint columns as strings; convert at the boundary.
function toOrderRow(row: { id: string; status: string }): OrderRow {
  return { id: Number(row.id), status: row.status };
}

@Injectable()
export class OrdersRepository {
  constructor(private readonly pool: Pool) {}

  // An order whose region is one of regions or lies below one of them.
  async findInRegion(
    regions: string[],
    id: number,
  ): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      `${REGION_SCOPE_SQL} SELECT id, status FROM orders WHERE id = $2 AND region IN (SELECT code FROM scope)`,
      [regions, id],
    );
    const row = result.rows[0];
    return row && toOrderRow(row);
  }

  // Any owner's order: only a route that requires the admin role may reach it.
  async findAnyById(id: number): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row && toOrderRow(row);
  }

  // One of owner's orders; another owner's is undefined, like a missing one.
  async findById(owner: string, id: number): Promise<OrderRow | undefined> {
    const result = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE id = $1 AND owner_id = $2",
      [id, owner],
    );
    const row = result.rows[0];
    return row && toOrderRow(row);
  }

  // Up to limit orders with ids above after, with their items, in two
  // statements whatever the page size. Keyset paging costs the same on every
  // page.
  async listWithItems(
    owner: string,
    limit: number,
    after = 0,
  ): Promise<OrderWithItems[]> {
    const orders = await this.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE owner_id = $3 AND id > $2 ORDER BY id LIMIT $1",
      [limit, after, owner],
    );
    const byId = new Map<number, OrderWithItems>(
      orders.rows.map((o) => {
        const order = toOrderRow(o);
        return [order.id, { ...order, items: [] }];
      }),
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
    for (const item of items.rows) {
      byId.get(Number(item.orderId))?.items.push({
        sku: item.sku,
        quantity: Number(item.quantity),
      });
    }
    return [...byId.values()];
  }

  // Inserts once per (scope, key), the scope being the caller, in one
  // statement that can't race. A repeat with the same fingerprint returns the
  // stored order; another fingerprint is IdempotencyConflictError.
  async create(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    customerId: number,
  ): Promise<OrderRow> {
    const inserted = await this.pool.query<{ id: string; status: string }>(
      "INSERT INTO orders (status, customer_id, owner_id, idempotency_scope, idempotency_key, idempotency_fingerprint) VALUES ('new', $1, $2, $2, $3, $4) ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id, status",
      [customerId, scope, idempotencyKey, fingerprint],
    );
    const created = inserted.rows[0];
    if (created !== undefined) return toOrderRow(created);
    const { rows } = await this.pool.query<{
      id: string;
      status: string;
      fingerprint: string | null;
    }>(
      'SELECT id, status, idempotency_fingerprint AS "fingerprint" FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2',
      [scope, idempotencyKey],
    );
    const stored = rows[0];
    if (stored === undefined) {
      throw new Error(`order for idempotency key ${idempotencyKey} vanished`);
    }
    if (stored.fingerprint !== fingerprint) {
      throw new IdempotencyConflictError(idempotencyKey);
    }
    return toOrderRow(stored);
  }
}
