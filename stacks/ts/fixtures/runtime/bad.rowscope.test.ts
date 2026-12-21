// Runs the row-scope contract against five broken support lookups, each getting
// one part of BE-020 wrong. `make verify` requires every one to FAIL with BE-020.
import "reflect-metadata";

import { after, test } from "node:test";

import { Controller, Get, Inject, NotFoundException, Param, ParseIntPipe } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { CallerGuard, CallerRegions, ROLE_SUPPORT, Roles } from "../../src/auth/caller.guard.js";
import { REGION_SCOPE_SQL } from "../../src/regions/regions.repository.js";
import { assertRowScoped, countingPool, createInRegion, reset, supportProbe } from "../../test/contract.js";

const { pool } = countingPool();
after(() => pool.end());

const IN_SCOPE = `${REGION_SCOPE_SQL} SELECT id FROM orders WHERE id = $2 AND region IN (SELECT code FROM scope)`;
const ANY = "SELECT id FROM orders WHERE id = $2 AND $1::text[] IS NOT DISTINCT FROM $1::text[]";
const EXACT = "SELECT id FROM orders WHERE id = $2 AND region = ANY($1::text[])";
const UPWARDS =
  "WITH RECURSIVE scope(code) AS (SELECT code FROM regions WHERE code = ANY($1::text[]) UNION SELECT r.parent FROM regions r JOIN scope s ON r.code = s.code WHERE r.parent IS NOT NULL) SELECT id FROM orders WHERE id = $2 AND region IN (SELECT code FROM scope)";

// Each variant picks the SQL and the regions it passes, from the caller's regions.
const VARIANTS: Record<string, (r: string[]) => [string, string[]]> = {
  ignored: (r) => [ANY, r],
  "missing means all": (r) => [r.length === 0 ? ANY : IN_SCOPE, r],
  "first only": (r) => [IN_SCOPE, r.slice(0, 1)],
  "exact only": (r) => [EXACT, r],
  "wrong direction": (r) => [UPWARDS, r],
};

function controller(pick: (r: string[]) => [string, string[]]): new (...args: never[]) => unknown {
  @Controller("support")
  @Roles(ROLE_SUPPORT)
  class BadSupportController {
    constructor(@Inject(Pool) private readonly db: Pool) {}

    @Get("orders/:id")
    async get(@CallerRegions() regions: string[], @Param("id", ParseIntPipe) id: number): Promise<unknown> {
      const [sql, used] = pick(regions);
      const row = (await this.db.query<{ id: string }>(sql, [used, id])).rows[0];
      if (!row) throw new NotFoundException();
      return { id: Number(row.id), status: "new" };
    }
  }
  return BadSupportController;
}

for (const [name, pick] of Object.entries(VARIANTS)) {
  test(`bad row scope (${name})`, async () => {
    await reset(pool);
    const moduleRef = await Test.createTestingModule({
      controllers: [controller(pick)],
      providers: [{ provide: Pool, useValue: pool }, { provide: APP_GUARD, useClass: CallerGuard }],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0);
    try {
      await assertRowScoped("supportGetOrder", createInRegion(pool), supportProbe(await app.getUrl()));
    } finally {
      await app.close();
    }
  });
}
