// Runs the paging contract against two broken list controllers: one that
// accepts any limit, one that returns everything when the client sends none.
// `make verify` requires both to FAIL with BE-016.
import "reflect-metadata";

import { after, test } from "node:test";

import { BadRequestException, Controller, Get, Inject, Query } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { assertPageBounds, countingPool, getOrders, seedOrders } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

function controller(defaultLimit: number, checkMax: boolean): new (...args: never[]) => unknown {
  @Controller("orders")
  class BadListController {
    constructor(@Inject(OrdersRepository) private readonly repo: OrdersRepository) {}

    @Get()
    async list(@Query("limit") limit?: string, @Query("after") afterQ?: string): Promise<unknown> {
      const n = limit === undefined ? defaultLimit : Number(limit);
      const a = afterQ === undefined ? 0 : Number(afterQ);
      if ((limit !== undefined && (!Number.isInteger(n) || n < 1 || (checkMax && n > 100))) || !Number.isInteger(a) || a < 0) {
        throw new BadRequestException();
      }
      const items = await this.repo.listWithItems("alice", n, a);
      return { items, nextAfter: items.length === n ? (items.at(-1)?.id ?? null) : null };
    }
  }
  return BadListController;
}

async function run(defaultLimit: number, checkMax: boolean): Promise<void> {
  const moduleRef = await Test.createTestingModule({
    controllers: [controller(defaultLimit, checkMax)],
    providers: [OrdersRepository, { provide: Pool, useValue: pool }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await assertPageBounds("listOrders", 100, 20, (n) => seedOrders(pool, n), getOrders(await app.getUrl()));
  } finally {
    await app.close();
  }
}

test("bad paging (no maximum)", () => run(20, false));
test("bad paging (no default)", () => run(1_000_000, true));
