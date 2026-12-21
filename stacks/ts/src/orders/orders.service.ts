// Business rules; controllers call services, services call repositories.
import { createHash } from "node:crypto";

import { Injectable } from "@nestjs/common";

import { InvalidPageError, validLimit } from "../platform/paging.js";
import {
  IdempotencyConflictError,
  type OrderRow,
  OrdersRepository,
  type OrderWithItems,
} from "./orders.repository.js";

export class OrderNotFoundError extends Error {}

// The idempotency key was already used with a different request.
export class IdempotencyKeyReusedError extends Error {}

export interface OrderDto {
  id: number;
  status: string;
}

export interface OrderItemDto {
  sku: string;
  quantity: number;
}

export interface OrderWithItemsDto extends OrderDto {
  items: OrderItemDto[];
}

export interface OrderPage {
  items: OrderWithItemsDto[];
  // The cursor of the next page; null on the last one.
  nextAfter: number | null;
}

export interface CreateOrder {
  customerId: number;
}

// Equal requests have equal fingerprints, whatever their JSON formatting.
export function fingerprint(req: CreateOrder): string {
  return createHash("sha256")
    .update(`customer_id=${String(req.customerId)}`)
    .digest("hex");
}

function toDto(row: OrderRow): OrderDto {
  return { id: row.id, status: row.status };
}

function toWithItemsDto(row: OrderWithItems): OrderWithItemsDto {
  return {
    ...toDto(row),
    items: row.items.map((item) => ({
      sku: item.sku,
      quantity: item.quantity,
    })),
  };
}

@Injectable()
export class OrdersService {
  constructor(private readonly orders: OrdersRepository) {}

  // One of caller's orders; another caller's is OrderNotFoundError, the same
  // as a missing one, so ids can't be probed.
  async get(caller: string, id: number): Promise<OrderDto> {
    const row = await this.orders.findById(caller, id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return toDto(row);
  }

  // Creates an order once per caller and idempotency key; a repeat returns
  // the stored order as it is now.
  async create(
    caller: string,
    idempotencyKey: string,
    req: CreateOrder,
  ): Promise<OrderDto> {
    try {
      return toDto(
        await this.orders.create(
          caller,
          idempotencyKey,
          fingerprint(req),
          req.customerId,
        ),
      );
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        throw new IdempotencyKeyReusedError(idempotencyKey);
      }
      throw err;
    }
  }

  // One page of orders. The bounds are checked here, not only in the
  // controller, so no caller can ask the repository for the whole table.
  async list(caller: string, limit: number, after: number): Promise<OrderPage> {
    if (!validLimit(limit) || !Number.isSafeInteger(after) || after < 0) {
      throw new InvalidPageError();
    }
    const rows = await this.orders.listWithItems(caller, limit, after);
    const last = rows.at(-1);
    return {
      items: rows.map(toWithItemsDto),
      nextAfter: rows.length === limit && last !== undefined ? last.id : null,
    };
  }

  // Any caller's order, for support staff. Not owner-scoped, so its route
  // requires the admin role.
  async getAny(id: number): Promise<OrderDto> {
    const row = await this.orders.findAnyById(id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return toDto(row);
  }

  // An order of a region the agent covers, or of a sub-region of one. A
  // caller without regions sees nothing; out of scope is OrderNotFoundError,
  // like a missing one.
  async getInRegion(regions: string[], id: number): Promise<OrderDto> {
    const row =
      regions.length === 0
        ? undefined
        : await this.orders.findInRegion(regions, id);
    if (row === undefined) {
      throw new OrderNotFoundError(`order ${String(id)}`);
    }
    return toDto(row);
  }
}
