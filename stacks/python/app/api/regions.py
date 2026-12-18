"""Region management for region admins, confined to their subtree (BE-016, BE-019..024)."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel

from app.api.auth import Regions, require_caller, require_role
from app.dependencies import get_region_service
from app.services.order_service import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, InvalidPageError
from app.services.region_service import (
    MAX_REGION_DEPTH,
    MAX_SEARCH_LENGTH,
    REGION_CODE,
    InvalidRegionError,
    RegionConflictError,
    RegionNotFoundError,
    RegionPage,
    RegionService,
)

ROLE_REGION_ADMIN = "region-admin"
# Creates top-level regions, which no region admin covers.
ROLE_REGION_ROOT_ADMIN = "region-root-admin"

router = APIRouter(
    prefix="/admin/regions",
    dependencies=[Depends(require_caller), Depends(require_role(ROLE_REGION_ADMIN))],
)


root_router = APIRouter(
    prefix="/admin/root-regions",
    dependencies=[Depends(require_caller), Depends(require_role(ROLE_REGION_ROOT_ADMIN))],
)


class PutRegion(BaseModel):
    parent: str


def _http(err: Exception) -> HTTPException:
    if isinstance(err, InvalidRegionError):
        return HTTPException(status_code=400, detail="invalid region code or parent")
    if isinstance(err, RegionNotFoundError):
        return HTTPException(status_code=404, detail="region not found")
    return HTTPException(status_code=409, detail="the region tree doesn't allow this change")


@router.get("")
async def list_regions(
    regions: Regions,
    service: Annotated[RegionService, Depends(get_region_service)],
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = DEFAULT_PAGE_SIZE,
    after: Annotated[str | None, Query(max_length=200)] = None,
    parent: Annotated[str | None, Query(pattern=REGION_CODE.pattern)] = None,
    depth: Annotated[int | None, Query(ge=0, le=MAX_REGION_DEPTH)] = None,
    sort: Annotated[Literal["code", "-code", "parent", "-parent"] | None, Query()] = None,
    q: Annotated[str | None, Query(min_length=1, max_length=MAX_SEARCH_LENGTH)] = None,
) -> RegionPage:
    """GET /admin/regions?limit=&after=&parent=&depth=&sort= (BE-016, BE-020): the
    caller's subtree, or parent's direct sub-regions within it, or its regions down to
    depth levels, a page at a time in the requested order. Out-of-range values are
    rejected by FastAPI's validation (422); depth with parent, and a cursor from
    another sort, by the service (400)."""
    try:
        return await service.list(regions, limit, after, parent, depth, sort, q)
    except InvalidPageError:
        raise HTTPException(
            status_code=400, detail="invalid page: a cursor works only with the sort that issued it"
        ) from None


@router.put("/{code}")
async def put_region(
    code: str,
    req: PutRegion,
    regions: Regions,
    response: Response,
    service: Annotated[RegionService, Depends(get_region_service)],
) -> dict[str, str]:
    """201 created, 200 moved or unchanged (BE-023)."""
    try:
        created = await service.put(regions, code, req.parent)
    except (InvalidRegionError, RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return {"code": code, "parent": req.parent}


@router.delete("/{code}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_region(
    code: str, regions: Regions, service: Annotated[RegionService, Depends(get_region_service)]
) -> None:
    """204, then 404 on a repeat (BE-023)."""
    try:
        await service.delete(regions, code)
    except (RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None


@root_router.put("/{code}")
async def put_root_region(
    code: str, response: Response, service: Annotated[RegionService, Depends(get_region_service)]
) -> dict[str, str | None]:
    """201 created, 200 already a top-level region (BE-023), 409 if it exists under a
    parent (BE-021)."""
    try:
        created = await service.put_root(code)
    except (InvalidRegionError, RegionConflictError) as e:
        raise _http(e) from None
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return {"code": code, "parent": None}


@root_router.delete("/{code}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_root_region(
    code: str, service: Annotated[RegionService, Depends(get_region_service)]
) -> None:
    """204, then 404 on a repeat (BE-023); 404 for a sub-region, 409 while it has
    sub-regions or orders (BE-021)."""
    try:
        await service.delete_root(code)
    except (RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None
