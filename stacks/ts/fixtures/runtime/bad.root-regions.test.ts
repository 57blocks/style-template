// Roots created by an upsert that never looks at the existing row (a code under
// a parent is silently moved to the top) and deleted with a plain DELETE (any
// region; one in use is a 500, not a 409). `make verify` requires BE-021.
import "reflect-metadata";

import { after, beforeEach, test } from "node:test";

import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../../src/app.module.js";
import { assertRootRegionWrites, countingPool, regionAPI, reset, resetRegions } from "../../test/contract.js";

const { pool } = countingPool();
after(async () => {
  await resetRegions(pool);
  await pool.end();
});
beforeEach(async () => {
  await reset(pool);
  await resetRegions(pool);
});

async function sloppyPutRoot(code: string): Promise<number> {
  const { rows } = await pool.query<{ created: boolean }>(
    "INSERT INTO regions (code, parent) VALUES ($1, NULL) ON CONFLICT (code) DO UPDATE SET parent = NULL RETURNING (xmax = 0) AS created",
    [code],
  );
  return rows[0]?.created === true ? 201 : 200;
}

// A plain DELETE: any region, and a region in use fails as a 500.
async function sloppyDeleteRoot(code: string): Promise<number> {
  try {
    const { rowCount } = await pool.query("DELETE FROM regions WHERE code = $1", [code]);
    return rowCount === 0 ? 404 : 204;
  } catch {
    return 500;
  }
}

test("bad root regions (upsert moves)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(Pool).useValue(pool).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await assertRootRegionWrites("putRootRegion", "deleteRootRegion", { put: sloppyPutRoot, delete: sloppyDeleteRoot }, regionAPI(await app.getUrl(), pool));
  } finally {
    await app.close();
  }
});

// A careful create (checks the existing row, no lock): only the plain DELETE is wrong.
async function carefulPutRoot(code: string): Promise<number> {
  const { rows } = await pool.query<{ parent: string | null }>("SELECT parent FROM regions WHERE code = $1", [code]);
  if (rows.length > 0) return rows[0]?.parent === null ? 200 : 409;
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(code)) return 400;
  await pool.query("INSERT INTO regions (code, parent) VALUES ($1, NULL)", [code]);
  return 201;
}

test("bad root regions (plain delete)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(Pool).useValue(pool).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await assertRootRegionWrites("putRootRegion", "deleteRootRegion", { put: carefulPutRoot, delete: sloppyDeleteRoot }, regionAPI(await app.getUrl(), pool));
  } finally {
    await app.close();
  }
});
