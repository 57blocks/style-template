// Runs the authorization contracts against two broken apps. `make verify`
// requires them to FAIL: controllers without the global guard plus an
// undocumented endpoint (BE-017), and an order lookup that ignores the owner (BE-018).
import "reflect-metadata";

import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Controller, Get, Inject, NotFoundException, Param } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { OrdersController } from "../../src/orders/orders.controller.js";
import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { OrdersService } from "../../src/orders/orders.service.js";
import { assertOwnerScoped, assertRouteCoverage, countingPool, reset, routesOf } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());
const SPEC = fileURLToPath(new URL("../../../../../contracts/api/openapi.yaml", import.meta.url));

@Controller("admin")
class AdminController {
  @Get("stats")
  stats(): { orders: number } {
    return { orders: 42 };
  }
}

test("bad app (no guard, undocumented route)", async () => {
  const controllers = [OrdersController, AdminController];
  const moduleRef = await Test.createTestingModule({
    controllers,
    providers: [OrdersService, OrdersRepository, { provide: Pool, useValue: pool }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  try {
    await assertRouteCoverage(SPEC, routesOf(controllers), async (method, path) => (await fetch(`${url}${path}`, { method, signal: AbortSignal.timeout(5000) })).status);
  } finally {
    await app.close();
  }
});

@Controller("orders")
class IgnoresOwnerController {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  @Get(":id")
  async get(@Param("id") id: string): Promise<{ id: number; status: string }> {
    const row = (await this.db.query<{ id: string; status: string }>("SELECT id, status FROM orders WHERE id = $1", [id])).rows[0];
    if (!row) throw new NotFoundException();
    return { id: Number(row.id), status: row.status };
  }
}

test("bad getOrder (ignores the owner)", async () => {
  await reset(pool);
  const moduleRef = await Test.createTestingModule({
    controllers: [IgnoresOwnerController],
    providers: [{ provide: Pool, useValue: pool }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  const repo = new OrdersRepository(pool);
  try {
    await assertOwnerScoped(
      "getOrder",
      async (caller) => String((await repo.create(caller, `owner-key-${caller}`, "fp", 1)).id),
      async (caller, id) => {
        const res = await fetch(`${url}/orders/${id}`, { headers: { "X-User-Id": caller }, signal: AbortSignal.timeout(5000) });
        const out = (res.ok ? await res.json() : {}) as { id?: number };
        return { status: res.status, sees: res.ok && String(out.id) === id };
      },
    );
  } finally {
    await app.close();
  }
});
