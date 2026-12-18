// Business rules; controllers call services, services call repositories.
import { createHash } from "node:crypto";

import { Injectable } from "@nestjs/common";

import {
  IdempotencyConflictError,
  OrdersRepository,
  type OrderWithItems,
} from "./orders.repository.js";

export class OrderNotFoundError extends Error {}

// The idempotency key was already used with a different request (BE-012).
export class IdempotencyKeyReusedError extends Error {}

// Page sizes of listOrders: limit's default and maximum in contracts/api/openapi.yaml (BE-016).
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

// limit outside 1..MAX_PAGE_SIZE or a negative cursor.
export class InvalidPageError extends Error {}

export interface OrderPage {
  items: OrderWithItems[];
  // The cursor of the next page; null on the last one.
  nextAfter: number | null;
}

// How long an Idempotency-Key is honoured: createOrder's x-idempotency-ttl in
// contracts/api/openapi.yaml (BE-014).
export const IDEMPOTENCY_TTL_SECONDS = 86_400; // 24 hours

// Keys the cleanup job deletes per statement, so one run never holds a long lock.
export const EXPIRE_BATCH_SIZE = 1000;

export interface CreateOrder {
  customerId: number;
}

// Equal requests have equal fingerprints, whatever their JSON formatting.
export function fingerprint(req: CreateOrder): string {
  return createHash("sha256")
    .update(`customer_id=${String(req.customerId)}`)
    .digest("hex");
}

export interface OrderDto {
  id: number;
  status: string;
}

@Injectable()
export class OrdersService {
  constructor(private readonly orders: OrdersRepository) {}

  // One of caller's orders (BE-018); another caller's is OrderNotFoundError,
  // the same as a missing one, so ids can't be probed.
  async get(caller: string, id: number): Promise<OrderDto> {
    const row = await this.orders.findById(caller, id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return { id: row.id, status: row.status };
  }

  // Create an order once per caller and idempotency key (BE-009 to BE-013).
  async create(
    caller: string,
    idempotencyKey: string,
    req: CreateOrder,
  ): Promise<OrderDto> {
    try {
      const id = await this.orders.create(
        caller,
        idempotencyKey,
        fingerprint(req),
        req.customerId,
      );
      return { id, status: "new" };
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        throw new IdempotencyKeyReusedError(idempotencyKey);
      }
      throw err;
    }
  }

  // The cleanup job (BE-014): run it on a schedule shorter than the TTL.
  async expireIdempotencyKeys(): Promise<number> {
    return this.orders.expireIdempotencyKeys(
      IDEMPOTENCY_TTL_SECONDS,
      EXPIRE_BATCH_SIZE,
    );
  }

  // One page of orders (BE-016). The bounds are checked here, not only in the
  // controller, so no caller can ask the repository for the whole table.
  async list(caller: string, limit: number, after: number): Promise<OrderPage> {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_PAGE_SIZE ||
      !Number.isInteger(after) ||
      after < 0
    ) {
      throw new InvalidPageError();
    }
    const items = await this.orders.listWithItems(caller, limit, after);
    const last = items.at(-1);
    return {
      items,
      nextAfter: items.length === limit && last !== undefined ? last.id : null,
    };
  }

  // Any caller's order, for support staff. Not owner-scoped, so its route
  // requires the admin role (BE-019).
  async getAny(id: number): Promise<OrderDto> {
    const row = await this.orders.findAnyById(id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return { id: row.id, status: row.status };
  }

  // An order of a region the agent covers, or of a sub-region of one (BE-020).
  // A caller without regions sees nothing; out of scope is OrderNotFoundError,
  // like a missing one.
  async getInRegion(regions: string[], id: number): Promise<OrderDto> {
    const row =
      regions.length === 0
        ? undefined
        : await this.orders.findInRegion(regions, id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return { id: row.id, status: row.status };
  }
}
