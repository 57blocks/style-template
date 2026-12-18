// Runs the endpoint contract against the golden service called with one scope
// for everybody: keys are global. Bob reusing Alice's key gets her order or a
// 422 that reveals her key exists. `make verify` requires it to FAIL with BE-013.
import "reflect-metadata";

import { after, test } from "node:test";

import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, Post, UnprocessableEntityException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { IdempotencyKeyReusedError, type OrderDto, OrdersService } from "../../src/orders/orders.service.js";
import { assertIdempotentEndpoint, countingPool, postOrder, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

@Controller("orders")
class GlobalKeysController {
  constructor(@Inject(OrdersService) private readonly orders: OrdersService) {}

  @Post()
  @HttpCode(201)
  async create(@Headers("idempotency-key") key: string | undefined, @Headers("x-user-id") caller: string | undefined, @Body() req: { customerId: number }): Promise<OrderDto> {
    if (!key || !caller) throw new BadRequestException();
    try {
      return await this.orders.create("global", key, req);
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) throw new UnprocessableEntityException();
      throw err;
    }
  }
}

test("bad createOrder endpoint (global keys)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [GlobalKeysController],
    providers: [OrdersService, OrdersRepository, { provide: Pool, useValue: pool }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  try {
    await assertIdempotentEndpoint(
      "createOrder",
      postOrder(url),
      async (key) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE idempotency_key = $1", [key])).rows[0]?.n),
    );
  } finally {
    await app.close();
  }
});
