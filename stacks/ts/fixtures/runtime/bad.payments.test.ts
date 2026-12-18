// recordPayment with a plain INSERT that answers a duplicate payment_ref with
// 409: a retried report of a recorded payment is told it failed. `make verify`
// requires it to FAIL with BE-023.
import "reflect-metadata";

import { after, test } from "node:test";

import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../../src/app.module.js";
import { type Payment, PaymentsRepository } from "../../src/payments/payments.repository.js";
import { assertNaturalKeyDedup, countingPool, reset, sendPayment, storedPayments } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

class PlainInsert extends PaymentsRepository {
  override async record(p: Omit<Payment, "id">): Promise<{ payment: Payment; created: boolean }> {
    // A duplicate violates the unique payment_ref; the error escapes as a conflict below.
    const { rows } = await pool.query<{ id: string }>("INSERT INTO payments (payment_ref, order_id, amount) VALUES ($1, $2, $3) RETURNING id", [p.paymentRef, p.orderId, p.amount]);
    return { payment: { ...p, id: Number(rows[0]?.id) }, created: true };
  }
}

test("bad recordPayment (duplicate is a conflict)", async () => {
  await reset(pool);
  const order = await pool.query<{ id: string }>("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id");
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(PaymentsRepository)
    .useValue(new PlainInsert(pool))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  // The unique violation (23505) answered as 409, the way a hand-written duplicate check would.
  app.useGlobalFilters({
    catch(err: unknown, host: { switchToHttp(): { getResponse<T>(): T } }) {
      const res = host.switchToHttp().getResponse<{ status(n: number): { json(b: unknown): void } }>();
      const code = (err as { code?: string }).code;
      res.status(code === "23505" ? 409 : 500).json({ error: code === "23505" ? "duplicate payment" : "internal error" });
    },
  });
  await app.listen(0);
  try {
    await assertNaturalKeyDedup("recordPayment", sendPayment(await app.getUrl(), Number(order.rows[0]?.id)), storedPayments(pool));
  } finally {
    await app.close();
  }
});
