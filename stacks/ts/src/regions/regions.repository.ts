// Reads and writes the regions tree (BE-020..024).
import { Injectable } from "@nestjs/common";
import { Pool, type PoolClient } from "pg";

const SUBTREE_SQL =
  "WITH RECURSIVE scope(code) AS (SELECT code FROM regions WHERE code = ANY($1::text[]) UNION SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code) SELECT code FROM scope";

// Walks the subtree from the covered regions counting levels, and stops $5
// levels down (-1: no limit); a region reached from two covered regions is
// listed once. $6 picks one of four fixed orders and the keyset condition
// that matches it: the statement is the same text for every request, so no
// part of the request becomes SQL (BE-002). parent is '' for a top-level
// region, so it sorts and compares like any other value.
// The search uses strpos, a plain substring test: unlike LIKE, a % or _ in
// the keyword is just a character, never a wildcard (BE-025).
const LIST_SUBTREE_SQL = [
  "WITH RECURSIVE scope(code, parent, depth) AS (SELECT code, parent, 0 FROM regions WHERE code = ANY($1::text[])",
  " UNION ALL SELECT r.code, r.parent, s.depth + 1 FROM regions r JOIN scope s ON r.parent = s.code WHERE $5::int < 0 OR s.depth < $5::int)",
  " SELECT code, parent FROM (SELECT DISTINCT code, coalesce(parent, '') AS parent FROM scope WHERE ($4::text = '' OR parent = $4::text) AND ($8::text = '' OR strpos(code, lower($8::text)) > 0)) d",
  " WHERE $2::text = '' OR ($6::text = 'code' AND code > $2) OR ($6::text = '-code' AND code < $2)",
  " OR ($6::text = 'parent' AND (parent, code) > ($7::text, $2)) OR ($6::text = '-parent' AND (parent, code) < ($7::text, $2))",
  " ORDER BY CASE WHEN $6::text = 'code' THEN code END, CASE WHEN $6::text = '-code' THEN code END DESC,",
  " CASE WHEN $6::text = 'parent' THEN parent END, CASE WHEN $6::text = 'parent' THEN code END,",
  " CASE WHEN $6::text = '-parent' THEN parent END DESC, CASE WHEN $6::text = '-parent' THEN code END DESC",
  " LIMIT $3",
].join("");

// One page of a subtree: limit rows in sort order after the row (afterParent,
// after), or from the start when after is ""; only parent's direct
// sub-regions unless parent is ""; only depth levels unless depth is -1.
export interface SubtreePage {
  after: string;
  afterParent: string;
  limit: number;
  parent: string;
  depth: number;
  sort: string;
  // only codes containing it, case ignored ("" = all)
  search: string;
}

// The advisory lock every write to the regions tree takes first (BE-024).
export const REGION_TREE_LOCK = "4815162343";

// An order still references the region (orders_region_fkey).
export class RegionInUseError extends Error {}

type Queryable = Pick<PoolClient, "query">;

// The tree's reads and writes, on a pool or on one transaction's client.
export class RegionsStore {
  constructor(private readonly db: Queryable) {}

  // codes and every region below them; unknown codes and [] give an empty set.
  async subtree(codes: string[]): Promise<Set<string>> {
    const { rows } = await this.db.query<{ code: string }>(SUBTREE_SQL, [
      codes,
    ]);
    return new Set(rows.map((r) => r.code));
  }

  // Up to limit regions of the subtree of covered with codes after after,
  // ordered by code, in one statement (BE-008): keyset paging on code (BE-016),
  // only regions in the caller's subtree (BE-020). With parent, only its
  // direct sub-regions within that subtree; with depth (>= 0), only regions at
  // most that many levels below a covered region: the filters narrow the
  // scope, never widen it. The subtree is walked on every page; a regions tree is small
  // enough for that.
  async listSubtree(
    covered: string[],
    p: SubtreePage,
  ): Promise<{ code: string; parent: string | null }[]> {
    const { rows } = await this.db.query<{ code: string; parent: string }>(
      LIST_SUBTREE_SQL,
      [
        covered,
        p.after,
        p.limit,
        p.parent,
        p.depth,
        p.sort,
        p.afterParent,
        p.search,
      ],
    );
    return rows.map((r) => ({
      code: r.code,
      parent: r.parent === "" ? null : r.parent,
    }));
  }

  // code's parent (null for a top-level region), and whether code exists.
  async lookup(
    code: string,
  ): Promise<{ parent: string | null; exists: boolean }> {
    const { rows } = await this.db.query<{ parent: string | null }>(
      "SELECT parent FROM regions WHERE code = $1",
      [code],
    );
    return { parent: rows[0]?.parent ?? null, exists: rows.length > 0 };
  }

  async insertRoot(code: string): Promise<void> {
    await this.db.query(
      "INSERT INTO regions (code, parent) VALUES ($1, NULL)",
      [code],
    );
  }

  async exists(code: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "SELECT 1 FROM regions WHERE code = $1",
      [code],
    );
    return rows.length > 0;
  }

  // Create code under parent, or move it there; true if it was created.
  async upsert(code: string, parent: string): Promise<boolean> {
    const { rows } = await this.db.query<{ created: boolean }>(
      "INSERT INTO regions (code, parent) VALUES ($1, $2) ON CONFLICT (code) DO UPDATE SET parent = EXCLUDED.parent RETURNING (xmax = 0) AS created",
      [code, parent],
    );
    return rows[0]?.created === true;
  }

  // An order filed into code since inUse looked (orders are written without the
  // tree lock) makes the foreign key refuse: RegionInUseError.
  async delete(code: string): Promise<void> {
    try {
      await this.db.query("DELETE FROM regions WHERE code = $1", [code]);
    } catch (err) {
      if ((err as { code?: string }).code === "23503")
        throw new RegionInUseError(code);
      throw err;
    }
  }

  // Whether code has sub-regions or orders.
  async inUse(code: string): Promise<boolean> {
    const { rows } = await this.db.query<{ used: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM regions WHERE parent = $1) OR EXISTS (SELECT 1 FROM orders WHERE region = $1) AS used",
      [code],
    );
    return rows[0]?.used === true;
  }
}

@Injectable()
export class RegionsRepository extends RegionsStore {
  constructor(private readonly pool: Pool) {
    super(pool);
  }

  // Runs fn in one transaction holding REGION_TREE_LOCK (BE-024): the checks fn
  // makes (in scope? a cycle? in use?) and the write it then does see a tree
  // nobody else is changing. Two admins moving a and b under each other at once
  // would otherwise both pass the cycle check. Tree writes are rare, so one
  // lock for the whole tree costs nothing that matters.
  async inTreeLock<T>(fn: (tx: RegionsStore) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        REGION_TREE_LOCK,
      ]);
      const result = await fn(new RegionsStore(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
