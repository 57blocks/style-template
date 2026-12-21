// listRegions without the subtree filter: every region in the table, paged
// correctly. `make verify` requires it to FAIL with BE-020.
import "reflect-metadata";

import { after, beforeEach, test } from "node:test";

import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../../src/app.module.js";
import { RegionsRepository, type SubtreePage } from "../../src/regions/regions.repository.js";
import { assertDepthFilter, assertRowScoped, assertScopedFilter, assertSearchFilter, assertSortedPaging, countingPool, getRegions, reset, resetRegions } from "../../test/contract.js";

const { pool } = countingPool();
after(async () => {
  await resetRegions(pool);
  await pool.end();
});
beforeEach(async () => {
  await reset(pool);
  await resetRegions(pool);
});

class UnscopedRegions extends RegionsRepository {
  // "all": no subtree at all. "filter": the plain list scoped, the parent
  // filter answered from the whole table, the way a filter bolted on later
  // does. "depthFromTop": depth counted from the tree's top-level regions
  // instead of the caller's, as if depth were a property of the tree alone.
  // "keysetByCode": rows in the requested order but paged with code > after
  // whatever the order. "likeSearch": a keyword matched with an unescaped LIKE,
  // so % and _ are wildcards.
  constructor(private readonly mode: "all" | "filter" | "depthFromTop" | "keysetByCode" | "likeSearch") {
    super(pool);
  }

  override async listSubtree(covered: string[], p: SubtreePage): Promise<{ code: string; parent: string | null }[]> {
    if (this.mode === "likeSearch") {
      const { rows } = await pool.query<{ code: string; parent: string | null }>(
        "WITH RECURSIVE scope(code, parent) AS (SELECT code, parent FROM regions WHERE code = ANY($1::text[]) UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code) SELECT code, parent FROM scope WHERE ($4::text = '' OR code LIKE '%' || lower($4::text) || '%') AND code > $2 ORDER BY code LIMIT $3",
        [covered, p.after, p.limit, p.search],
      );
      return rows;
    }
    if (this.mode === "keysetByCode") {
      const { rows } = await pool.query<{ code: string; parent: string }>(
        "WITH RECURSIVE scope(code, parent) AS (SELECT code, parent FROM regions WHERE code = ANY($1::text[]) UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code) SELECT code, coalesce(parent, '') AS parent FROM scope WHERE $2::text = '' OR code > $2 ORDER BY CASE WHEN $4::text = 'code' THEN code END, CASE WHEN $4::text = '-code' THEN code END DESC, CASE WHEN $4::text = 'parent' THEN coalesce(parent, '') END, CASE WHEN $4::text = 'parent' THEN code END, CASE WHEN $4::text = '-parent' THEN coalesce(parent, '') END DESC, CASE WHEN $4::text = '-parent' THEN code END DESC LIMIT $3",
        [covered, p.after, p.limit, p.sort],
      );
      return rows.map((r) => ({ code: r.code, parent: r.parent === "" ? null : r.parent }));
    }
    if (this.mode === "depthFromTop") {
      if (p.depth === undefined) return super.listSubtree(covered, p);
      const { rows } = await pool.query<{ code: string; parent: string | null }>(
        "WITH RECURSIVE t(code, parent, depth) AS (SELECT code, parent, 0 FROM regions WHERE parent IS NULL UNION ALL SELECT r.code, r.parent, t.depth + 1 FROM regions r JOIN t ON r.parent = t.code) SELECT code, parent FROM t WHERE depth <= $3 AND code > $1 ORDER BY code LIMIT $2",
        [p.after, p.limit, p.depth],
      );
      return rows;
    }
    if (this.mode === "filter" && p.parent === "") return super.listSubtree(covered, p);
    const { rows } = await pool.query<{ code: string; parent: string | null }>(
      "SELECT code, parent FROM regions WHERE code > $1 AND ($3::text = '' OR parent = $3::text) ORDER BY code LIMIT $2",
      [p.after, p.limit, p.parent],
    );
    return rows;
  }
}

test("bad listRegions (unscoped)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(RegionsRepository)
    .useValue(new UnscopedRegions("all"))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    const url = await app.getUrl();
    let n = 0;
    await assertRowScoped(
      "listRegions",
      async (parent) => {
        n++;
        const code = `${parent}-rs${String(n)}`;
        await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
        return code;
      },
      async (scopes, code) => {
        const page = await getRegions(url, scopes)("limit=100");
        return { status: page.status, sees: page.ids.includes(code) };
      },
    );
  } finally {
    await app.close();
  }
});

test("bad listRegions (filter widens the scope)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(RegionsRepository)
    .useValue(new UnscopedRegions("filter"))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    const url = await app.getUrl();
    let n = 0;
    await assertScopedFilter(
      "listRegions",
      "parent",
      async (parent) => {
        n++;
        const code = `${parent}-rs${String(n)}`;
        await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
        return code;
      },
      (scopes) => getRegions(url, scopes),
    );
  } finally {
    await app.close();
  }
});

test("bad listRegions (depth from the top)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(RegionsRepository)
    .useValue(new UnscopedRegions("depthFromTop"))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    const url = await app.getUrl();
    let n = 0;
    await assertDepthFilter(
      "listRegions",
      "depth",
      async (parent) => {
        n++;
        const code = `${parent}-rs${String(n)}`;
        await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
        return code;
      },
      (scopes) => getRegions(url, scopes),
    );
  } finally {
    await app.close();
  }
});

test("bad listRegions (keyset by code)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(RegionsRepository)
    .useValue(new UnscopedRegions("keysetByCode"))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    const url = await app.getUrl();
    let n = 0;
    await assertSortedPaging(
      "listRegions",
      "sort",
      async (parent) => {
        n++;
        const code = `${parent}-rs${String(n)}`;
        await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
        return code;
      },
      (scopes) => getRegions(url, scopes),
    );
  } finally {
    await app.close();
  }
});

test("bad listRegions (LIKE search)", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .overrideProvider(RegionsRepository)
    .useValue(new UnscopedRegions("likeSearch"))
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    const url = await app.getUrl();
    let n = 0;
    await assertSearchFilter(
      "listRegions",
      "q",
      async (parent) => {
        n++;
        const code = `${parent}-rs${String(n)}`;
        await pool.query("INSERT INTO regions (code, parent) VALUES ($1, $2)", [code, parent]);
        return code;
      },
      (scopes) => getRegions(url, scopes),
    );
  } finally {
    await app.close();
  }
});
