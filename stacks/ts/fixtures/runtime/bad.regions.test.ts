// Runs the region contracts against a region controller that skips one golden
// check at a time. `make verify` requires each variant to FAIL with its rule;
// the all-checks variant must pass, so a failure is the missing check's.
import "reflect-metadata";

import { after, beforeEach, test } from "node:test";

import { Body, Controller, Delete, HttpCode, HttpException, Inject, Param, Put, Res } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { CallerGuard, CallerRegions, Roles } from "../../src/auth/caller.guard.js";
import { RegionsRepository, type RegionsStore } from "../../src/regions/regions.repository.js";
import { assertConcurrentTreeWrites, assertNaturallyIdempotent, assertScopedWrites, assertTreeIntegrity, countingPool, type RegionAPI, regionAPI, reset, resetRegions } from "../../test/contract.js";

const { pool } = countingPool();
after(async () => {
  await resetRegions(pool);
  await pool.end();
});
beforeEach(async () => {
  await reset(pool);
  await resetRegions(pool);
});

interface Checks {
  scope: boolean;
  protectRoots: boolean;
  integrity: boolean;
  upsert: boolean;
  lock: boolean;
  pause: number;
}
const GOLDEN: Checks = { scope: true, protectRoots: true, integrity: true, upsert: true, lock: true, pause: 0 };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function controller(c: Checks): new (...args: never[]) => unknown {
  @Controller("admin/regions")
  @Roles("region-admin")
  class SloppyRegions {
    constructor(@Inject(RegionsRepository) private readonly repo: RegionsRepository, @Inject(Pool) private readonly db: Pool) {}

    // Runs fn on a store bound to the tree lock's transaction when c.lock, else on the pool.
    private async locked<T>(fn: (store: RegionsStore) => Promise<T>): Promise<T> {
      return c.lock ? this.repo.inTreeLock(fn) : fn(this.repo);
    }

    private async writable(store: RegionsStore, covered: string[], code: string): Promise<boolean> {
      if (!c.scope) return true;
      return (await store.subtree(covered)).has(code) && (!c.protectRoots || !covered.includes(code));
    }

    @Put(":code")
    async put(@CallerRegions() covered: string[], @Param("code") code: string, @Body() body: { parent: string }, @Res({ passthrough: true }) res: { status(n: number): unknown }): Promise<unknown> {
      res.status(
        await this.locked(async (store) => {
          const exists = await store.exists(code);
          if (c.scope && (!(await store.subtree(covered)).has(body.parent) || (exists && !(await this.writable(store, covered, code))))) throw new HttpException("", 404);
          if (c.integrity && exists && (await store.subtree([code])).has(body.parent)) throw new HttpException("", 409);
          await sleep(c.pause);
          try {
            if (c.upsert) return (await store.upsert(code, body.parent)) ? 201 : 200;
            await this.db.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, body.parent]);
            return 201;
          } catch {
            throw new HttpException("", 500);
          }
        }),
      );
      return { code };
    }

    @Delete(":code")
    @HttpCode(204)
    async delete(@CallerRegions() covered: string[], @Param("code") code: string): Promise<void> {
      await this.locked(async (store) => {
        if (!(await store.exists(code)) || !(await this.writable(store, covered, code))) throw new HttpException("", 404);
        if (c.integrity && (await store.inUse(code))) throw new HttpException("", 409);
        await sleep(c.pause);
        try {
          await store.delete(code);
        } catch {
          throw new HttpException("", 500);
        }
      });
    }
  }
  return SloppyRegions;
}

async function withApp(c: Checks, run: (api: RegionAPI) => Promise<void>): Promise<void> {
  const moduleRef = await Test.createTestingModule({
    controllers: [controller(c)],
    providers: [RegionsRepository, { provide: Pool, useValue: pool }, { provide: APP_GUARD, useClass: CallerGuard }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await run(regionAPI(await app.getUrl(), pool));
  } finally {
    await app.close();
  }
}

test("bad regions (no integrity)", () => withApp({ ...GOLDEN, integrity: false }, (api) => assertTreeIntegrity("putRegion", "deleteRegion", api)));
test("bad regions (no scope)", () => withApp({ ...GOLDEN, scope: false }, (api) => assertScopedWrites("putRegion", "deleteRegion", api)));
test("bad regions (roots writable)", () => withApp({ ...GOLDEN, protectRoots: false }, (api) => assertScopedWrites("putRegion", "deleteRegion", api)));
test("bad regions (insert not upsert)", () => withApp({ ...GOLDEN, upsert: false }, (api) => assertNaturallyIdempotent("putRegion", "deleteRegion", api)));
test("regions harness is golden", () => withApp(GOLDEN, (api) => assertTreeIntegrity("putRegion", "deleteRegion", api)));
test("bad regions (no lock)", () => withApp({ ...GOLDEN, lock: false, pause: 50 }, (api) => assertConcurrentTreeWrites("putRegion", "deleteRegion", api)));
test("regions harness locked with pause", () => withApp({ ...GOLDEN, pause: 50 }, (api) => assertConcurrentTreeWrites("putRegion", "deleteRegion", api)));
