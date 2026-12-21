"""Region management: region admins within their subtree, root admins for top-level
regions."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel

from app.api.auth import Regions, require_caller, require_role
from app.dependencies import get_region_service
from app.services.paging import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, InvalidPageError
from app.services.region_service import (
    MAX_REGION_DEPTH,
    MAX_SEARCH_LENGTH,
    REGION_CODE,
    InvalidRegionError,
    RegionConflictError,
    RegionDTO,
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
    after: str | None = None,
    parent: Annotated[str | None, Query(pattern=REGION_CODE.pattern)] = None,
    depth: Annotated[int | None, Query(ge=0, le=MAX_REGION_DEPTH)] = None,
    sort: Annotated[Literal["code", "-code", "parent", "-parent"] | None, Query()] = None,
    q: Annotated[str | None, Query(min_length=1, max_length=MAX_SEARCH_LENGTH)] = None,
) -> RegionPage:
    """The caller's subtree, narrowed by parent, depth or q, a page at a time in the
    requested order. Out-of-range values are rejected by FastAPI's validation (422);
    depth with parent, and a cursor from another sort, by the service (400)."""
    try:
        return await service.list(regions, limit, after, parent, depth, sort, q)
    except InvalidPageError:
        raise HTTPException(
            status_code=400,
            detail="invalid list query: check the filters, and use a cursor only with its sort",
        ) from None


@router.put("/{code}")
async def put_region(
    code: str,
    req: PutRegion,
    regions: Regions,
    response: Response,
    service: Annotated[RegionService, Depends(get_region_service)],
) -> RegionDTO:
    """201 created, 200 moved or unchanged."""
    try:
        created = await service.put(regions, code, req.parent)
    except (InvalidRegionError, RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return RegionDTO(code=code, parent=req.parent)


@router.delete("/{code}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_region(
    code: str, regions: Regions, service: Annotated[RegionService, Depends(get_region_service)]
) -> None:
    """204, then 404 on a repeat."""
    try:
        await service.delete(regions, code)
    except (RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None


@root_router.put("/{code}")
async def put_root_region(
    code: str, response: Response, service: Annotated[RegionService, Depends(get_region_service)]
) -> RegionDTO:
    """201 created, 200 already a top-level region, 409 if it exists under a parent."""
    try:
        created = await service.put_root(code)
    except (InvalidRegionError, RegionConflictError) as e:
        raise _http(e) from None
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return RegionDTO(code=code, parent=None)


@root_router.delete("/{code}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_root_region(
    code: str, service: Annotated[RegionService, Depends(get_region_service)]
) -> None:
    """204, then 404 on a repeat; 404 for a sub-region, 409 while it has sub-regions
    or orders."""
    try:
        await service.delete_root(code)
    except (RegionNotFoundError, RegionConflictError) as e:
        raise _http(e) from None
