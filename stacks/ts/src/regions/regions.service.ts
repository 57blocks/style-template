// Region management for region admins.
//
// A region admin covering regions R may write only strictly below R: the
// target and any new parent must lie in the subtree of R, and the regions in R
// are read-only to them. Writes keep the tree a tree: no region may become its
// own ancestor, and a region with sub-regions or orders can't be deleted. Each
// write checks and changes the tree inside one tree lock, so concurrent writes
// can't combine into a broken tree.
import { Injectable } from "@nestjs/common";

import { InvalidPageError, validLimit } from "../platform/paging.js";
import {
  RegionInUseError,
  RegionsRepository,
  type RegionsStore,
  type SubtreePage,
} from "./regions.repository.js";

// Outside the caller's scope, or doesn't exist: one error, so scope can't be probed.
export class RegionNotFoundError extends Error {}
// The write would break the tree.
export class RegionConflictError extends Error {}
// A malformed code or a missing parent.
export class InvalidRegionError extends Error {}

const REGION_CODE = /^[a-z][a-z0-9-]{1,30}$/;

// The deepest depth filter listRegions accepts (contracts/api/openapi.yaml).
export const MAX_REGION_DEPTH = 10;

// The longest keyword listRegions accepts (contracts/api/openapi.yaml).
export const MAX_SEARCH_LENGTH = 30;

// The sort orders listRegions offers (contracts/api/openapi.yaml).
const REGION_SORTS = ["code", "-code", "parent", "-parent"];

// One page of regions; nextAfter is an opaque cursor, null on the last page.
export interface RegionPage {
  items: { code: string; parent: string | null }[];
  nextAfter: string | null;
}

// A list request's optional filters and sort.
export interface ListFilter {
  parent?: string;
  depth?: number;
  sort?: string;
  search?: string;
}

@Injectable()
export class RegionsService {
  constructor(private readonly regions: RegionsRepository) {}

  // A page of the caller's subtree: the covered regions and everything below
  // them, nothing for a caller covering no region. filter narrows it to a
  // parent's direct sub-regions, to a depth below the covered regions, or to
  // codes containing a keyword, and picks one of REGION_SORTS (default code).
  async list(
    covered: string[],
    limit: number,
    after: string | undefined,
    filter: ListFilter = {},
  ): Promise<RegionPage> {
    const page = toSubtreePage(limit, after, filter);
    if (page === null) throw new InvalidPageError();
    if (covered.length === 0) return { items: [], nextAfter: null };
    const items = await this.regions.listSubtree(covered, page);
    return pageOf(items, limit, page.sort);
  }

  // Create code as a top-level region, for a region-root-admin; true if
  // created. A repeat is a no-op; a code that exists under a parent is a
  // conflict, never moved to the top (moves are put's).
  async putRoot(code: string): Promise<boolean> {
    if (!REGION_CODE.test(code)) throw new InvalidRegionError();
    return this.regions.inTreeLock(async (tx) => {
      const { parent, exists } = await tx.lookup(code);
      if (exists && parent !== null) throw new RegionConflictError();
      if (exists) return false;
      await tx.insertRoot(code);
      return true;
    });
  }

  // Create code under parent or move it there; true if created.
  async put(covered: string[], code: string, parent: string): Promise<boolean> {
    if (!REGION_CODE.test(code) || parent === "")
      throw new InvalidRegionError();
    return this.regions.inTreeLock(async (tx) => {
      const [scope, writable] = await writableOf(tx, covered);
      // The parent may be a covered region itself (creating a child of it).
      if (!scope.has(parent)) throw new RegionNotFoundError();
      if (await tx.exists(code)) {
        if (!writable.has(code)) throw new RegionNotFoundError();
        if ((await tx.subtree([code])).has(parent))
          throw new RegionConflictError();
      }
      return tx.upsert(code, parent);
    });
  }

  // Delete an empty region strictly below the caller's regions.
  async delete(covered: string[], code: string): Promise<void> {
    await this.regions.inTreeLock(async (tx) => {
      const [, writable] = await writableOf(tx, covered);
      if (!writable.has(code)) throw new RegionNotFoundError();
      await deleteEmpty(tx, code);
    });
  }

  // Delete an empty top-level region, for a region-root-admin. A code that
  // isn't a top-level region is not found here: sub-regions are delete's,
  // inside a region admin's scope.
  async deleteRoot(code: string): Promise<void> {
    await this.regions.inTreeLock(async (tx) => {
      const { parent, exists } = await tx.lookup(code);
      if (!exists || parent !== null) throw new RegionNotFoundError();
      await deleteEmpty(tx, code);
    });
  }
}

// Delete code unless it has sub-regions or orders; a row filed into it since
// the check is refused by a foreign key, also a conflict.
async function deleteEmpty(tx: RegionsStore, code: string): Promise<void> {
  if (await tx.inUse(code)) throw new RegionConflictError();
  try {
    await tx.delete(code);
  } catch (err) {
    if (err instanceof RegionInUseError) throw new RegionConflictError();
    throw err;
  }
}

// [the caller's subtree, the part of it they may change: minus the covered regions]
async function writableOf(
  tx: RegionsStore,
  covered: string[],
): Promise<[Set<string>, Set<string>]> {
  if (covered.length === 0) return [new Set(), new Set()];
  const scope = await tx.subtree(covered);
  return [scope, new Set([...scope].filter((c) => !covered.includes(c)))];
}

// The opaque cursor after the row (parent, code) in sort.
function encodeCursor(sort: string, parent: string, code: string): string {
  return Buffer.from(`${sort}|${parent}|${code}`).toString("base64url");
}

// A cursor is sort|parent|code.
const CURSOR_PARTS = 3;

// (parent, code) of a cursor; null unless it is well formed and was issued for
// sort, so a cursor from another order can't skip or repeat rows.
function decodeCursor(
  cursor: string,
  sort: string,
): { parent: string; code: string } | null {
  const parts = Buffer.from(cursor, "base64url").toString().split("|");
  const [cursorSort, parent, code] = parts;
  if (
    parts.length !== CURSOR_PARTS ||
    cursorSort !== sort ||
    code === undefined ||
    parent === undefined ||
    !REGION_CODE.test(code)
  )
    return null;
  return parent === "" || REGION_CODE.test(parent) ? { parent, code } : null;
}

// absent, or a region code.
function validCode(code: string | undefined): boolean {
  return code === undefined || REGION_CODE.test(code);
}

// parent absent or a code; depth absent or within 0..MAX_REGION_DEPTH, and
// not with parent; search absent or 1..MAX_SEARCH_LENGTH characters.
function validFilter(filter: ListFilter): boolean {
  const { search, depth } = filter;
  if (
    search !== undefined &&
    (search === "" || search.length > MAX_SEARCH_LENGTH)
  )
    return false;
  if (!validCode(filter.parent)) return false;
  if (depth === undefined) return true;
  return (
    Number.isInteger(depth) &&
    depth >= 0 &&
    depth <= MAX_REGION_DEPTH &&
    filter.parent === undefined
  );
}

// A page of items; nextAfter is the cursor after the last row when the page is full.
function pageOf(
  items: RegionPage["items"],
  limit: number,
  sort: string,
): RegionPage {
  const last = items.length === limit ? items.at(-1) : undefined;
  return {
    items,
    nextAfter:
      last === undefined
        ? null
        : encodeCursor(sort, last.parent ?? "", last.code),
  };
}

// Checks a list request and turns it into the repository's page: a limit
// within 1..MAX_PAGE_SIZE, valid filters, a known sort (default code), and a
// cursor that is absent or one this sort issued; null if any is wrong.
function toSubtreePage(
  limit: number,
  after: string | undefined,
  filter: ListFilter,
): SubtreePage | null {
  const sort = filter.sort ?? "code";
  const cursor =
    after === undefined ? { parent: "", code: "" } : decodeCursor(after, sort);
  if (
    !validLimit(limit) ||
    !validFilter(filter) ||
    !REGION_SORTS.includes(sort) ||
    cursor === null
  )
    return null;
  return {
    after: cursor.code,
    afterParent: cursor.parent,
    limit,
    parent: filter.parent ?? "",
    depth: filter.depth,
    sort,
    search: filter.search ?? "",
  };
}
