import "reflect-metadata";

import { after, beforeEach, test } from "node:test";

import type { Pool } from "pg";

import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../src/platform/paging.js";
import { RegionsRepository } from "../src/regions/regions.repository.js";
import { RegionsService } from "../src/regions/regions.service.js";
import { withAppUrl } from "./app.js";
import {
  assertConcurrentTreeWrites,
  assertDepthFilter,
  assertNaturallyIdempotent,
  assertPageBounds,
  assertQueryBudget,
  assertRootRegionWrites,
  assertRowScoped,
  assertScopedFilter,
  assertScopedWrites,
  assertSearchFilter,
  assertSortedPaging,
  assertTreeIntegrity,
  countingPool,
  getRegions,
  type RegionAPI,
  regionAPI,
  reset,
  resetRegions,
  rootAPI,
  SEED_ROOT,
  seedRegions,
} from "./contract.js";

const { pool, counter } = countingPool();
after(async () => {
  await resetRegions(pool);
  await pool.end();
});
beforeEach(async () => {
  await reset(pool);
  await resetRegions(pool);
});

const withApi = (run: (api: RegionAPI) => Promise<void>): Promise<void> =>
  withAppUrl(pool, (url) => run(regionAPI(url, pool)));

// Inserts a new region under parent, straight into the table, and returns its
// code; each call makes a code of its own.
function regionCreator(db: Pool): (parent: string) => Promise<string> {
  let n = 0;
  return async (parent) => {
    n++;
    const code = `${parent}-rs${String(n)}`;
    await db.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [
      code,
      parent,
    ]);
    return code;
  };
}

void test("region tree integrity", () =>
  withApi((api) => assertTreeIntegrity("putRegion", "deleteRegion", api)));
void test("region scoped writes", () =>
  withApi((api) => assertScopedWrites("putRegion", "deleteRegion", api)));
void test("region writes are naturally idempotent", () =>
  withApi((api) =>
    assertNaturallyIdempotent("putRegion", "deleteRegion", api),
  ));
void test("region writes are safe under concurrency", () =>
  withApi((api) =>
    assertConcurrentTreeWrites("putRegion", "deleteRegion", api),
  ));
void test("listRegions is paged", () =>
  withAppUrl(pool, (url) =>
    assertPageBounds(
      "listRegions",
      MAX_PAGE_SIZE,
      DEFAULT_PAGE_SIZE,
      (n) => seedRegions(pool, n),
      getRegions(url, [SEED_ROOT]),
    ),
  ));
void test("listRegions has no N+1", async () => {
  const service = new RegionsService(new RegionsRepository(pool));
  await assertQueryBudget(
    "listRegions",
    1,
    counter,
    (n) => seedRegions(pool, n),
    async () =>
      (await service.list([SEED_ROOT], MAX_PAGE_SIZE, undefined)).items.length,
  );
});
void test("listRegions is row-scoped", () =>
  withAppUrl(pool, (url) =>
    assertRowScoped(
      "listRegions",
      regionCreator(pool),
      async (scopes, code) => {
        const page = await getRegions(url, scopes)("limit=100");
        return { status: page.status, sees: page.ids.includes(code) };
      },
    ),
  ));
void test("root region writes", () =>
  withAppUrl(pool, (url) =>
    assertRootRegionWrites(
      "putRootRegion",
      "deleteRootRegion",
      rootAPI(url),
      regionAPI(url, pool),
    ),
  ));
void test("listRegions parent filter stays in scope", () =>
  withAppUrl(pool, (url) =>
    assertScopedFilter("listRegions", "parent", regionCreator(pool), (scopes) =>
      getRegions(url, scopes),
    ),
  ));
void test("listRegions depth filter stays in scope", () =>
  withAppUrl(pool, (url) =>
    assertDepthFilter("listRegions", "depth", regionCreator(pool), (scopes) =>
      getRegions(url, scopes),
    ),
  ));
void test("listRegions pages every sort order", () =>
  withAppUrl(pool, (url) =>
    assertSortedPaging("listRegions", "sort", regionCreator(pool), (scopes) =>
      getRegions(url, scopes),
    ),
  ));
void test("listRegions search matches literally", () =>
  withAppUrl(pool, (url) =>
    assertSearchFilter("listRegions", "q", regionCreator(pool), (scopes) =>
      getRegions(url, scopes),
    ),
  ));
