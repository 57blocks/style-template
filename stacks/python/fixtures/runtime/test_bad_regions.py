"""Runs the region contracts against a region handler that skips one golden check
at a time. `make verify` requires each variant to FAIL with its rule; the
all-checks variant must pass, so a failure is the missing check's, not the harness's."""

import asyncio
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass, replace

import pytest
from fastapi import Depends, FastAPI, HTTPException, Response
from httpx import ASGITransport, AsyncClient
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.auth import Regions, require_caller, require_role
from app.dependencies import get_region_service
from app.main import create_app
from app.repositories.region_repository import RegionRepository
from app.services.region_service import RegionService
from tests.contract import (
    QueryCounter,
    assert_root_region_writes,
    assert_row_scoped,
    assert_scoped_filter,
    assert_search_filter,
    assert_sorted_paging,
    assert_concurrent_tree_writes,
    assert_depth_filter,
    RegionAPI,
    assert_naturally_idempotent,
    assert_scoped_writes,
    assert_tree_integrity,
    reset,
    reset_regions,
)


@dataclass(frozen=True)
class Checks:
    scope: bool = True  # confine writes to the caller's subtree
    protect_roots: bool = True  # the covered regions themselves are read-only
    integrity: bool = True  # refuse cycles and deleting regions in use
    upsert: bool = True  # PUT creates or moves; False = plain INSERT
    lock: bool = True  # take the tree lock before the checks
    pause: float = 0.0  # seconds between check and write (production latency)


GOLDEN = Checks()


class Body(BaseModel):
    parent: str


async def _api(session: AsyncSession, checks: Checks) -> AsyncIterator[RegionAPI]:
    await reset(session)
    await reset_regions(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()
    deps = [Depends(require_caller), Depends(require_role("region-admin"))]

    async def writable(repo: RegionRepository, covered: list[str], code: str) -> bool:
        if not checks.scope:
            return True
        return code in await repo.subtree(covered) and (
            not checks.protect_roots or code not in covered
        )

    @app.put("/admin/regions/{code}", dependencies=deps)
    async def put(code: str, body: Body, regions: Regions, response: Response) -> dict[str, str]:
        async with maker() as s:
            repo = RegionRepository(s)
            if checks.lock:
                await repo.lock_tree()
            exists = await repo.exists(code)
            if checks.scope and (
                body.parent not in await repo.subtree(regions)
                or (exists and not await writable(repo, regions, code))
            ):
                raise HTTPException(404)
            if checks.integrity and exists and body.parent in await repo.subtree([code]):
                raise HTTPException(409)
            await asyncio.sleep(checks.pause)
            try:
                if checks.upsert:
                    created = await repo.upsert(code, body.parent)
                else:
                    await s.execute(
                        text("INSERT INTO regions (code, parent) VALUES (:c, :p)"),
                        {"c": code, "p": body.parent},
                    )
                    created = True
                await s.commit()
            except Exception as e:  # noqa: BLE001 - a broken variant answers 500, like an unhandled error would
                raise HTTPException(500) from e
        response.status_code = 201 if created else 200
        return {"code": code}

    @app.delete("/admin/regions/{code}", dependencies=deps, status_code=204)
    async def delete(code: str, regions: Regions) -> None:
        async with maker() as s:
            repo = RegionRepository(s)
            if checks.lock:
                await repo.lock_tree()
            if not await repo.exists(code) or not await writable(repo, regions, code):
                raise HTTPException(404)
            if checks.integrity and await repo.in_use(code):
                raise HTTPException(409)
            await asyncio.sleep(checks.pause)
            try:
                await repo.delete(code)
                await s.commit()
            except Exception as e:  # noqa: BLE001 - see above
                raise HTTPException(500) from e

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(method: str, code: str, parent: str | None, scopes: list[str]) -> int:
            headers = {"X-User-Id": "rae", "X-User-Roles": "region-admin"}
            if scopes:
                headers["X-User-Region"] = ",".join(scopes)
            body = {"parent": parent} if parent is not None else None
            return (
                await client.request(method, f"/admin/regions/{code}", headers=headers, json=body)
            ).status_code

        async def parent(code: str) -> tuple[str | None, bool]:
            async with maker() as s:
                row = (
                    await s.execute(text("SELECT parent FROM regions WHERE code = :c"), {"c": code})
                ).first()
            return (row.parent, True) if row else (None, False)

        async def add_order(region: str) -> None:
            async with maker() as s:
                await s.execute(
                    text(
                        "INSERT INTO orders (status, owner_id, region) VALUES ('new', 'alice', :r)"
                    ),
                    {"r": region},
                )
                await s.commit()

        yield RegionAPI(send, parent, add_order)
    await reset_regions(session)


@pytest.mark.parametrize(
    ("name", "checks", "contract"),
    [
        ("no integrity", replace(GOLDEN, integrity=False), assert_tree_integrity),
        ("no scope", replace(GOLDEN, scope=False), assert_scoped_writes),
        ("roots writable", replace(GOLDEN, protect_roots=False), assert_scoped_writes),
        ("insert not upsert", replace(GOLDEN, upsert=False), assert_naturally_idempotent),
        ("no lock", replace(GOLDEN, lock=False, pause=0.05), assert_concurrent_tree_writes),
    ],
)
async def test_bad_regions(
    db: tuple[AsyncSession, QueryCounter], name: str, checks: Checks, contract: object
) -> None:
    session, _ = db
    async for api in _api(session, checks):
        await contract("putRegion", "deleteRegion", api)  # type: ignore[operator]


async def test_regions_harness_is_golden(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    async for api in _api(session, GOLDEN):
        await assert_tree_integrity("putRegion", "deleteRegion", api)


async def test_regions_harness_locked_with_pause(db: tuple[AsyncSession, QueryCounter]) -> None:
    """The no-lock variant's pause with the lock on must pass: the lock makes the difference."""
    session, _ = db
    async for api in _api(session, replace(GOLDEN, pause=0.05)):
        await assert_concurrent_tree_writes("putRegion", "deleteRegion", api)


@pytest.mark.parametrize("mode", ["unscoped", "filter widens", "depth from top", "keyset by code", "like search"])
async def test_bad_list_regions(db: tuple[AsyncSession, QueryCounter], mode: str) -> None:
    """listRegions without the subtree filter: every region in the table (BE-020); or,
    with filter_only, a plain list kept scoped but a parent filter answered from the
    whole table (WHERE parent = :p), the way a filter bolted on later does; or, with
    depth from top, depth counted from the tree's top-level regions instead of the
    caller's, as if depth were a property of the tree alone; or, with keyset by code,
    rows in the requested order but paged with code > :after whatever the order; or,
    with like search, a keyword matched with an unescaped LIKE, so % and _ are wildcards."""
    session, _ = db
    await reset(session)
    await reset_regions(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    class Unscoped(RegionRepository):
        async def list_subtree(  # noqa: C901 - one sloppy variant per mode
            self,
            covered: list[str],
            after: str,
            limit: int,
            parent: str = "",
            depth: int | None = None,
            sort: str = "code",
            after_parent: str = "",
            search: str = "",
        ) -> list[tuple[str, str | None]]:
            if mode == "like search":
                rows = await self._session.execute(
                    text(
                        "WITH RECURSIVE scope(code, parent) AS ("
                        " SELECT code, parent FROM regions WHERE code = ANY(CAST(:codes AS text[]))"
                        " UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code"
                        ") SELECT code, parent FROM scope WHERE (CAST(:q AS text) = ''"
                        " OR code LIKE '%' || lower(CAST(:q AS text)) || '%') AND code > :a ORDER BY code LIMIT :l"
                    ),
                    {"codes": covered, "a": after, "l": limit, "q": search},
                )
                return [(r.code, r.parent) for r in rows]
            if mode == "keyset by code":
                rows = await self._session.execute(
                    text(
                        "WITH RECURSIVE scope(code, parent) AS ("
                        " SELECT code, parent FROM regions WHERE code = ANY(CAST(:codes AS text[]))"
                        " UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code"
                        ") SELECT code, coalesce(parent, '') AS parent FROM scope"
                        " WHERE CAST(:a AS text) = '' OR code > :a"
                        " ORDER BY CASE WHEN CAST(:s AS text) = 'code' THEN code END,"
                        " CASE WHEN CAST(:s AS text) = '-code' THEN code END DESC,"
                        " CASE WHEN CAST(:s AS text) = 'parent' THEN coalesce(parent, '') END,"
                        " CASE WHEN CAST(:s AS text) = 'parent' THEN code END,"
                        " CASE WHEN CAST(:s AS text) = '-parent' THEN coalesce(parent, '') END DESC,"
                        " CASE WHEN CAST(:s AS text) = '-parent' THEN code END DESC LIMIT :l"
                    ),
                    {"codes": covered, "a": after, "l": limit, "s": sort},
                )
                return [(r.code, r.parent or None) for r in rows]
            if mode == "depth from top":
                if depth is None:
                    return await super().list_subtree(covered, after, limit, parent, depth, sort, after_parent, search)
                rows = await self._session.execute(
                    text(
                        "WITH RECURSIVE t(code, parent, depth) AS ("
                        " SELECT code, parent, 0 FROM regions WHERE parent IS NULL"
                        " UNION ALL SELECT r.code, r.parent, t.depth + 1 FROM regions r JOIN t ON r.parent = t.code"
                        ") SELECT code, parent FROM t WHERE depth <= :d AND code > :a ORDER BY code LIMIT :l"
                    ),
                    {"a": after, "l": limit, "d": depth},
                )
                return [(r.code, r.parent) for r in rows]
            if mode == "filter widens" and not parent:
                return await super().list_subtree(covered, after, limit, parent, depth, sort, after_parent, search)
            rows = await self._session.execute(
                text(
                    "SELECT code, parent FROM regions WHERE code > :a"
                    " AND (CAST(:p AS text) = '' OR parent = CAST(:p AS text)) ORDER BY code LIMIT :l"
                ),
                {"a": after, "l": limit, "p": parent},
            )
            return [(r.code, r.parent) for r in rows]

    async def test_service() -> AsyncIterator[RegionService]:
        async with maker() as s:
            yield RegionService(Unscoped(s))

    app = create_app()
    app.dependency_overrides[get_region_service] = test_service
    n = iter(range(1, 1000))

    async def create(parent: str) -> str:
        code = f"{parent}-rs{next(n)}"
        await session.execute(text("INSERT INTO regions (code, parent) VALUES (:c, :p)"), {"c": code, "p": parent})
        await session.commit()
        return code

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        def headers(scopes: list[str]) -> dict[str, str]:
            h = {"X-User-Id": "rae", "X-User-Roles": "region-admin"}
            if scopes:
                h["X-User-Region"] = ",".join(scopes)
            return h

        async def probe(scopes: list[str], code: str) -> tuple[int, bool]:
            resp = await client.get("/admin/regions?limit=100", headers=headers(scopes))
            return resp.status_code, code in [r["code"] for r in resp.json().get("items", [])]

        async def list_(scopes: list[str], query: str) -> tuple[int, list[str], str | None]:
            resp = await client.get(f"/admin/regions?{query}", headers=headers(scopes))
            data = resp.json() if resp.status_code == 200 else {}
            return resp.status_code, [r["code"] for r in data.get("items", [])], data.get("nextAfter")

        try:
            if mode == "filter widens":
                await assert_scoped_filter("listRegions", "parent", create, list_)
            elif mode == "depth from top":
                await assert_depth_filter("listRegions", "depth", create, list_)
            elif mode == "keyset by code":
                await assert_sorted_paging("listRegions", "sort", create, list_)
            elif mode == "like search":
                await assert_search_filter("listRegions", "q", create, list_)
            else:
                await assert_row_scoped("listRegions", create, probe)
        finally:
            await reset_regions(session)


async def test_bad_root_regions(db: tuple[AsyncSession, QueryCounter], plain_delete_only: bool) -> None:
    """Roots created by an upsert that never looks at the existing row (a code under a
    parent is silently moved to the top) and deleted with a plain DELETE (any region;
    one in use is a 500, not a 409). BE-021 must catch both."""
    session, _ = db
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def put_root(code: str) -> int:
        async with maker() as s:
            row = (
                await s.execute(
                    text(
                        "INSERT INTO regions (code, parent) VALUES (:c, NULL)"
                        " ON CONFLICT (code) DO UPDATE SET parent = NULL RETURNING (xmax = 0) AS created"
                    ),
                    {"c": code},
                )
            ).first()
            await s.commit()
        return 201 if row and row.created else 200

    async def delete_root(code: str) -> int:
        """A plain DELETE: any region, and a region in use fails as a 500."""
        async with maker() as s:
            try:
                res = await s.execute(text("DELETE FROM regions WHERE code = :c"), {"c": code})
                await s.commit()
            except Exception:  # noqa: BLE001 - the sloppy handler's 500
                return 500
        return 204 if res.rowcount else 404

    async def careful_put_root(code: str) -> int:
        """Checks the existing row (no lock): with it, only the plain DELETE is wrong."""
        async with maker() as s:
            row = (await s.execute(text("SELECT parent FROM regions WHERE code = :c"), {"c": code})).first()
            if row:
                return 200 if row.parent is None else 409
            if not re.match(r"^[a-z][a-z0-9-]{1,30}$", code):
                return 400
            await s.execute(text("INSERT INTO regions (code, parent) VALUES (:c, NULL)"), {"c": code})
            await s.commit()
        return 201

    put = careful_put_root if plain_delete_only else put_root
    try:
        async for api in _api(session, GOLDEN):
            await assert_root_region_writes("putRootRegion", "deleteRootRegion", put, delete_root, api)
    finally:
        await reset_regions(session)
