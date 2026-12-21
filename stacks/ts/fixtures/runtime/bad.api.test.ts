// Runs the BE-010 endpoint contract against a controller that never reads
// Idempotency-Key and makes up a key per request. `make verify` requires it to FAIL.
import "reflect-metadata";

import { after, test } from "node:test";

import { Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { assertIdempotentEndpoint, postOrder, countingPool, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());
let seq = 0;

@Controller("orders")
class BadOrdersController {
  constructor(@Inject(OrdersRepository) private readonly repo: OrdersRepository) {}

  @Post()
  @HttpCode(201)
  async create(): Promise<{ id: number }> {
    seq++;
    return { id: (await this.repo.create("alice", `generated-${String(seq)}`, "fingerprint", 1)).id };
  }
}

test("bad createOrder endpoint (ignores Idempotency-Key)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [BadOrdersController],
    providers: [OrdersRepository, { provide: Pool, useValue: pool }],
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
