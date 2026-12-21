// Runs the replay check against a controller that creates through the real
// service but answers every request with status "new", whatever is stored, so
// a retry misreports an order that has moved on. `make verify` requires it to
// FAIL.
import "reflect-metadata";

import { after, test } from "node:test";

import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, Post, UnprocessableEntityException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { IdempotencyKeyReusedError, OrdersService } from "../../src/orders/orders.service.js";
import { assertReplayReturnsStored, countingPool, postOrder, reset, setOrderStatus } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

@Controller("orders")
class StaleStatusController {
  constructor(@Inject(OrdersService) private readonly orders: OrdersService) {}

  @Post()
  @HttpCode(201)
  async create(@Headers("idempotency-key") key: string | undefined, @Headers("x-user-id") caller: string, @Body() req: { customerId: number }): Promise<{ id: number; status: string }> {
    if (!key) throw new BadRequestException();
    try {
      const order = await this.orders.create(caller, key, req);
      return { id: order.id, status: "new" };
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) throw new UnprocessableEntityException();
      throw err;
    }
  }
}

test("bad createOrder endpoint (replay answers a fixed status)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [StaleStatusController],
    providers: [OrdersService, OrdersRepository, { provide: Pool, useValue: pool }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  try {
    await assertReplayReturnsStored("createOrder", postOrder(url), setOrderStatus(pool));
  } finally {
    await app.close();
  }
});
