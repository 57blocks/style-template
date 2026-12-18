// Runs the endpoint contract against a controller that keys on Idempotency-Key
// alone (INSERT ... ON CONFLICT, no fingerprint): concurrent-safe, but a reused
// key with a different body silently returns the first order. `make verify`
// requires it to FAIL with BE-012.
import "reflect-metadata";

import { after, test } from "node:test";

import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { assertIdempotentEndpoint, countingPool, postOrder, reset } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

@Controller("orders")
class IgnoresBodyController {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  @Post()
  @HttpCode(201)
  async create(@Headers("idempotency-key") key: string | undefined, @Headers("x-user-id") caller: string, @Body() req: { customerId: number }): Promise<{ id: number }> {
    if (!key) throw new BadRequestException();
    const inserted = await this.db.query<{ id: string }>(
      "INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key) VALUES ('new', $1, $2, $3) ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id",
      [req.customerId, caller, key],
    );
    const row = inserted.rows[0] ?? (await this.db.query<{ id: string }>("SELECT id FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2", [caller, key])).rows[0];
    return { id: Number(row?.id) };
  }
}

test("bad createOrder endpoint (ignores the body)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [IgnoresBodyController],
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
