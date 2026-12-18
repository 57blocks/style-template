// Runs the endpoint contract against a check-then-insert controller. Sequential
// retries pass; concurrent ones race past the lookup and hit the unique index.
// `make verify` requires it to FAIL with BE-011. The delay stands in for the
// latency between the two statements in production.
import "reflect-metadata";

import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, InternalServerErrorException, Post, UnprocessableEntityException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { fingerprint } from "../../src/orders/orders.service.js";

import { assertIdempotentEndpoint, postOrder, countingPool, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

@Controller("orders")
class CheckThenInsertController {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  @Post()
  @HttpCode(201)
  async create(@Headers("idempotency-key") key: string | undefined, @Headers("x-user-id") caller: string, @Body() req: { customerId: number }): Promise<{ id: number }> {
    if (!key) throw new BadRequestException();
    // Compares fingerprints and scopes keys to the caller, so only BE-011 (the race) fails.
    const found = await this.db.query<{ id: string; fp: string }>('SELECT id, idempotency_fingerprint AS "fp" FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2', [caller, key]);
    if (found.rows[0]) {
      if (found.rows[0].fp !== fingerprint(req)) throw new UnprocessableEntityException();
      return { id: Number(found.rows[0].id) };
    }
    await sleep(50);
    try {
      const { rows } = await this.db.query<{ id: string }>("INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key, idempotency_fingerprint) VALUES ('new', $1, $2, $3, $4) RETURNING id", [req.customerId, caller, key, fingerprint(req)]);
      return { id: Number(rows[0]?.id) };
    } catch {
      throw new InternalServerErrorException();
    }
  }
}

test("bad createOrder endpoint (check-then-insert)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [CheckThenInsertController],
    providers: [{ provide: Pool, useValue: pool }],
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
