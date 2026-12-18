// Runs the role contract against an app whose admin controller is behind the
// auth guard but has no @Roles: any signed-in caller reads anyone's order.
// `make verify` requires it to FAIL with BE-019.
import "reflect-metadata";

import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Controller, Get, Inject, Param, ParseIntPipe } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { CallerGuard } from "../../src/auth/caller.guard.js";
import { OrdersController } from "../../src/orders/orders.controller.js";
import { OrdersRepository } from "../../src/orders/orders.repository.js";
import { type OrderDto, OrdersService } from "../../src/orders/orders.service.js";
import { assertRoleCoverage, countingPool, routesOf } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());
const SPEC = fileURLToPath(new URL("../../../../../contracts/api/openapi.yaml", import.meta.url));

@Controller("admin")
class NoRoleAdminController {
  constructor(@Inject(OrdersService) private readonly orders: OrdersService) {}

  @Get("orders/:id")
  async get(@Param("id", ParseIntPipe) id: number): Promise<OrderDto | { error: string }> {
    try {
      return await this.orders.getAny(id);
    } catch {
      return { error: "not found" };
    }
  }
}

test("bad admin route (no role)", async () => {
  const controllers = [OrdersController, NoRoleAdminController];
  const moduleRef = await Test.createTestingModule({
    controllers,
    providers: [OrdersService, OrdersRepository, { provide: Pool, useValue: pool }, { provide: APP_GUARD, useClass: CallerGuard }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  try {
    await assertRoleCoverage(SPEC, routesOf(controllers), async (method, path, roles) =>
      (await fetch(`${url}${path}`, { method, headers: { "X-User-Id": "carol", "X-User-Roles": roles.join(",") }, signal: AbortSignal.timeout(5000) })).status,
    );
  } finally {
    await app.close();
  }
});
