"""Region management for region admins.

A region admin covering regions R may write only strictly below R: the target
and any new parent must lie in the subtree of R, and the regions in R are
read-only to them. Writes keep the tree a tree: no region may become its own
ancestor, and a region with sub-regions or orders can't be deleted. Each write
takes the tree lock before its checks, inside the request's transaction, so
concurrent writes can't combine into a broken tree.
"""

import base64
import re

from pydantic import BaseModel, ConfigDict, Field

from app.repositories.region_repository import RegionInUseError, RegionRepository
from app.services.paging import MAX_PAGE_SIZE, InvalidPageError

REGION_CODE = re.compile(r"^[a-z][a-z0-9-]{1,30}$")


class RegionNotFoundError(Exception):
    """Outside the caller's scope, or doesn't exist: one error, so scope can't be probed."""


class RegionConflictError(Exception):
    """The write would break the tree: a cycle, or deleting a region in use."""


class InvalidRegionError(Exception):
    """A malformed code or a missing parent."""


class RegionDTO(BaseModel):
    """A region as the API returns it; parent is None for a top-level region."""

    code: str
    parent: str | None


class RegionPage(BaseModel):
    """One page of regions; next_after is an opaque cursor bound to the page's sort,
    None on the last page."""

    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)

    items: list[RegionDTO]
    next_after: str | None = Field(alias="nextAfter")


class RegionService:
    def __init__(self, regions: RegionRepository) -> None:
        self._regions = regions

    async def _writable(self, covered: list[str]) -> tuple[set[str], set[str]]:
        """(the caller's subtree, the part of it they may change: minus covered)."""
        if not covered:
            return set(), set()
        sub = await self._regions.subtree(covered)
        return sub, sub - set(covered)

    async def list(
        self,
        covered: list[str],
        limit: int,
        after: str | None,
        parent: str | None = None,
        depth: int | None = None,
        sort: str | None = None,
        search: str | None = None,
    ) -> RegionPage:
        """A page of the caller's subtree: the covered regions and everything below
        them, or with parent only its direct sub-regions within the subtree, or with
        depth only the regions at most that many levels below a covered one; with
        search only codes containing it. Nothing for a caller covering no region.
        Sorted by sort (default code); next_after is an opaque cursor bound to that
        sort. A query the spec refuses is InvalidPageError."""
        order = sort or "code"
        if not _valid_query(limit, parent, depth, order, search):
            raise InvalidPageError
        after_parent, after_code = _start_after(after, order)
        if not covered:
            return RegionPage(items=[], next_after=None)
        rows = await self._regions.list_subtree(
            covered,
            after_code,
            limit,
            "" if parent is None else parent,
            depth,
            order,
            after_parent,
            "" if search is None else search,
        )
        items = [RegionDTO(code=c, parent=p) for c, p in rows]
        last = rows[-1] if len(rows) == limit else None
        return RegionPage(
            items=items, next_after=_encode_cursor(order, last[1] or "", last[0]) if last else None
        )

    async def put_root(self, code: str) -> bool:
        """Create code as a top-level region, for a region-root-admin; True if created.
        A repeat is a no-op; a code that exists under a parent is RegionConflictError,
        never moved to the top (moves are put's)."""
        if not REGION_CODE.match(code):
            raise InvalidRegionError
        await self._regions.lock_tree()
        parent, exists = await self._regions.lookup(code)
        if exists:
            if parent is not None:
                raise RegionConflictError
            return False
        await self._regions.insert_root(code)
        return True

    async def put(self, covered: list[str], code: str, parent: str) -> bool:
        """Create code under parent or move it there; True if created."""
        if not REGION_CODE.match(code) or not parent:
            raise InvalidRegionError
        await self._regions.lock_tree()
        scope, writable = await self._writable(covered)
        if parent not in scope:  # the parent may be a covered region itself
            raise RegionNotFoundError
        if await self._regions.exists(code):
            if code not in writable:
                raise RegionNotFoundError
            if parent in await self._regions.subtree([code]):
                raise RegionConflictError
        return await self._regions.upsert(code, parent)

    async def delete(self, covered: list[str], code: str) -> None:
        """Delete an empty region strictly below the caller's regions."""
        await self._regions.lock_tree()
        _, writable = await self._writable(covered)
        if code not in writable:
            raise RegionNotFoundError
        await self._delete_empty(code)

    async def delete_root(self, code: str) -> None:
        """Delete an empty top-level region, for a region-root-admin. A code that isn't
        a top-level region is RegionNotFoundError: sub-regions are delete's, inside a
        region admin's scope."""
        await self._regions.lock_tree()
        parent, exists = await self._regions.lookup(code)
        if not exists or parent is not None:
            raise RegionNotFoundError
        await self._delete_empty(code)

    async def _delete_empty(self, code: str) -> None:
        """Delete code unless it has sub-regions or orders; a row filed into it since
        the check is refused by a foreign key, also RegionConflictError."""
        if await self._regions.in_use(code):
            raise RegionConflictError
        try:
            await self._regions.delete(code)
        except RegionInUseError as e:
            raise RegionConflictError from e


MAX_REGION_DEPTH = 10
"""The deepest depth filter listRegions accepts (contracts/api/openapi.yaml)."""


MAX_SEARCH_LENGTH = 30
"""The longest keyword listRegions accepts (contracts/api/openapi.yaml)."""

REGION_SORTS = ("code", "-code", "parent", "-parent")
"""The orders listRegions offers (contracts/api/openapi.yaml)."""


def _valid_query(
    limit: int, parent: str | None, depth: int | None, sort: str, search: str | None
) -> bool:
    """A limit within 1..MAX_PAGE_SIZE; parent None or a region code; depth None or
    within 0..MAX_REGION_DEPTH, and not together with parent; a known sort; search
    None or 1..MAX_SEARCH_LENGTH characters."""
    if not 1 <= limit <= MAX_PAGE_SIZE or sort not in REGION_SORTS:
        return False
    if parent is not None and not REGION_CODE.match(parent):
        return False
    if search is not None and not 1 <= len(search) <= MAX_SEARCH_LENGTH:
        return False
    return depth is None or (0 <= depth <= MAX_REGION_DEPTH and parent is None)


def _start_after(after: str | None, sort: str) -> tuple[str, str]:
    """(parent, code) of the row the page starts after, ('', '') for the first page.
    A cursor that is malformed or issued for another sort is InvalidPageError."""
    if after is None:
        return "", ""
    cursor = _decode_cursor(after, sort)
    if cursor is None:
        raise InvalidPageError
    return cursor


def _encode_cursor(sort: str, parent: str, code: str) -> str:
    """The opaque cursor after the row (parent, code) in sort."""
    return base64.urlsafe_b64encode(f"{sort}|{parent}|{code}".encode()).decode().rstrip("=")


# A cursor is sort|parent|code.
_CURSOR_PARTS = 3


def _decode_cursor(cursor: str, sort: str) -> tuple[str, str] | None:
    """(parent, code) of a cursor; None unless it is well formed and was issued for
    sort, so a cursor from another order can't skip or repeat rows."""
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
    except (ValueError, UnicodeDecodeError):
        return None
    parts = raw.split("|")
    if len(parts) != _CURSOR_PARTS or parts[0] != sort or not REGION_CODE.match(parts[2]):
        return None
    if parts[1] and not REGION_CODE.match(parts[1]):
        return None
    return parts[1], parts[2]
