import "reflect-metadata";

import { after, beforeEach, test } from "node:test";

import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../src/app.module.js";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../src/orders/orders.service.js";
import { RegionsRepository } from "../src/regions/regions.repository.js";
import { RegionsService } from "../src/regions/regions.service.js";
import { assertConcurrentTreeWrites, assertNaturallyIdempotent, assertPageBounds, assertQueryBudget, assertRootRegionWrites, assertDepthFilter, assertRowScoped, assertScopedFilter, assertSearchFilter, assertSortedPaging, getRegions, rootAPI, SEED_ROOT, seedRegions, assertScopedWrites, assertTreeIntegrity, countingPool, regionAPI, reset, resetRegions, type RegionAPI } from "./contract.js";

const { pool, counter } = countingPool();
after(async () => {
  await resetRegions(pool);
  await pool.end();
});
beforeEach(async () => {
  await reset(pool);
  await resetRegions(pool);
});

async function withUrl(run: (url: string) => Promise<void>): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(Pool).useValue(pool).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await run(await app.getUrl());
  } finally {
    await app.close();
  }
}

const withApp = (run: (api: RegionAPI) => Promise<void>): Promise<void> => withUrl((url) => run(regionAPI(url, pool)));

test("region tree integrity", () => withApp((api) => assertTreeIntegrity("putRegion", "deleteRegion", api)));
test("region scoped writes", () => withApp((api) => assertScopedWrites("putRegion", "deleteRegion", api)));
test("region writes are naturally idempotent", () => withApp((api) => assertNaturallyIdempotent("putRegion", "deleteRegion", api)));
test("region writes are safe under concurrency", () => withApp((api) => assertConcurrentTreeWrites("putRegion", "deleteRegion", api)));
test("listRegions is paged", () =>
  withUrl((url) => assertPageBounds("listRegions", MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE, (n) => seedRegions(pool, n), getRegions(url, [SEED_ROOT]))));
test("listRegions has no N+1", async () => {
  const service = new RegionsService(new RegionsRepository(pool));
  await assertQueryBudget("listRegions", 1, counter, (n) => seedRegions(pool, n), async () => (await service.list([SEED_ROOT], MAX_PAGE_SIZE, undefined)).items.length);
});
test("listRegions is row-scoped", () =>
  withUrl(async (url) => {
    let n = 0;
    const create = async (parent: string): Promise<string> => {
      n++;
      const code = `${parent}-rs${String(n)}`;
      await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
      return code;
    };
    await assertRowScoped("listRegions", create, async (scopes, code) => {
      const page = await getRegions(url, scopes)("limit=100");
      return { status: page.status, sees: page.ids.includes(code) };
    });
  }));
test("root region writes", () => withUrl((url) => assertRootRegionWrites("putRootRegion", "deleteRootRegion", rootAPI(url), regionAPI(url, pool))));
test("listRegions parent filter stays in scope", () =>
  withUrl(async (url) => {
    let n = 0;
    const create = async (parent: string): Promise<string> => {
      n++;
      const code = `${parent}-rs${String(n)}`;
      await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
      return code;
    };
    await assertScopedFilter("listRegions", "parent", create, (scopes) => getRegions(url, scopes));
  }));
test("listRegions depth filter stays in scope", () =>
  withUrl(async (url) => {
    let n = 0;
    const create = async (parent: string): Promise<string> => {
      n++;
      const code = `${parent}-rs${String(n)}`;
      await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
      return code;
    };
    await assertDepthFilter("listRegions", "depth", create, (scopes) => getRegions(url, scopes));
  }));
test("listRegions pages every sort order", () =>
  withUrl(async (url) => {
    let n = 0;
    const create = async (parent: string): Promise<string> => {
      n++;
      const code = `${parent}-rs${String(n)}`;
      await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
      return code;
    };
    await assertSortedPaging("listRegions", "sort", create, (scopes) => getRegions(url, scopes));
  }));
test("listRegions search matches literally", () =>
  withUrl(async (url) => {
    let n = 0;
    const create = async (parent: string): Promise<string> => {
      n++;
      const code = `${parent}-rs${String(n)}`;
      await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
      return code;
    };
    await assertSearchFilter("listRegions", "q", create, (scopes) => getRegions(url, scopes));
  }));
