// Region management: the region-admin role, confined to the caller's subtree (BE-016, BE-019..024).
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Put,
  Query,
  Res,
} from "@nestjs/common";

import { CallerRegions, Roles } from "../auth/caller.guard.js";
import {
  DEFAULT_PAGE_SIZE,
  InvalidPageError,
} from "../orders/orders.service.js";
import {
  InvalidRegionError,
  RegionConflictError,
  RegionNotFoundError,
  type RegionPage,
  RegionsService,
} from "./regions.service.js";

export const ROLE_REGION_ADMIN = "region-admin";
// Creates top-level regions, which no region admin covers.
export const ROLE_REGION_ROOT_ADMIN = "region-root-admin";

function toHttp(err: unknown): unknown {
  if (err instanceof InvalidRegionError)
    return new BadRequestException("invalid region code or parent");
  if (err instanceof RegionNotFoundError)
    return new NotFoundException("region not found");
  if (err instanceof RegionConflictError)
    return new ConflictException("the region tree doesn't allow this change");
  return err;
}

@Controller("admin/regions")
@Roles(ROLE_REGION_ADMIN)
export class RegionsController {
  constructor(private readonly regions: RegionsService) {}

  // GET /admin/regions?limit=&after= (BE-016, BE-020): the caller's subtree, a
  // page at a time; after is the previous page's nextAfter.
  @Get()
  async list(
    @CallerRegions() covered: string[],
    @Query("limit") limit: string | undefined,
    @Query("after") after: string | undefined,
    @Query("parent") parent: string | undefined,
    @Query("depth") depth: string | undefined,
    @Query("sort") sort: string | undefined,
    @Query("q") q: string | undefined,
  ): Promise<RegionPage> {
    try {
      return await this.regions.list(
        covered,
        intParam(limit) ?? DEFAULT_PAGE_SIZE,
        after,
        { parent, depth: intParam(depth), sort, search: q },
      );
    } catch (err) {
      if (err instanceof InvalidPageError)
        throw new BadRequestException(
          "invalid page: limit 1..100, depth 0..10 and not with parent, a known sort, and a cursor from that sort",
        );
      throw err;
    }
  }

  // 201 created, 200 moved or unchanged (BE-023).
  @Put(":code")
  async put(
    @CallerRegions() covered: string[],
    @Param("code") code: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ): Promise<{ code: string; parent: string }> {
    const parent = (body as { parent?: unknown } | null)?.parent;
    if (typeof parent !== "string")
      throw new BadRequestException('body must be {"parent": "<region>"}');
    try {
      res.status(
        (await this.regions.put(covered, code, parent))
          ? HttpStatus.CREATED
          : HttpStatus.OK,
      );
      return { code, parent };
    } catch (err) {
      throw toHttp(err);
    }
  }

  // 204, then 404 on a repeat (BE-023).
  @Delete(":code")
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @CallerRegions() covered: string[],
    @Param("code") code: string,
  ): Promise<void> {
    try {
      await this.regions.delete(covered, code);
    } catch (err) {
      throw toHttp(err);
    }
  }
}

@Controller("admin/root-regions")
@Roles(ROLE_REGION_ROOT_ADMIN)
export class RootRegionsController {
  constructor(private readonly regions: RegionsService) {}

  // 201 created, 200 already a top-level region (BE-023), 409 if it exists
  // under a parent (BE-021).
  @Put(":code")
  async put(
    @Param("code") code: string,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ): Promise<{ code: string; parent: null }> {
    try {
      res.status(
        (await this.regions.putRoot(code)) ? HttpStatus.CREATED : HttpStatus.OK,
      );
      return { code, parent: null };
    } catch (err) {
      throw toHttp(err);
    }
  }

  // 204, then 404 on a repeat (BE-023); 404 for a sub-region, 409 while it has
  // sub-regions or orders (BE-021).
  @Delete(":code")
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(@Param("code") code: string): Promise<void> {
    try {
      await this.regions.deleteRoot(code);
    } catch (err) {
      throw toHttp(err);
    }
  }
}

// An integer query parameter; undefined when absent, NaN when not an integer.
function intParam(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  return /^-?\d+$/.test(v) ? Number(v) : Number.NaN;
}
