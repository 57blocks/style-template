from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.dependencies import get_session
from app.main import create_app
from app.repositories.region_repository import RegionRepository
from app.services.order_service import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from app.services.region_service import RegionService
from tests.contract import (
    SEED_ROOT,
    QueryCounter,
    RegionAPI,
    assert_page_bounds,
    assert_root_region_writes,
    assert_query_budget,
    assert_row_scoped,
    assert_scoped_filter,
    assert_search_filter,
    assert_sorted_paging,
    seed_regions,
    assert_concurrent_tree_writes,
    assert_depth_filter,
    assert_naturally_idempotent,
    assert_scoped_writes,
    assert_tree_integrity,
    reset,
    reset_regions,
)


@pytest.fixture
async def api(db: tuple[AsyncSession, QueryCounter]) -> AsyncIterator[RegionAPI]:
    session, _ = db
    await reset(session)
    await reset_regions(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session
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


async def test_region_tree_integrity(api: RegionAPI) -> None:
    await assert_tree_integrity("putRegion", "deleteRegion", api)


async def test_region_scoped_writes(api: RegionAPI) -> None:
    await assert_scoped_writes("putRegion", "deleteRegion", api)


async def test_region_writes_naturally_idempotent(api: RegionAPI) -> None:
    await assert_naturally_idempotent("putRegion", "deleteRegion", api)


async def test_region_concurrent_writes(api: RegionAPI) -> None:
    await assert_concurrent_tree_writes("putRegion", "deleteRegion", api)


def _region_admin(scopes: list[str]) -> dict[str, str]:
    headers = {"X-User-Id": "rae", "X-User-Roles": "region-admin"}
    if scopes:
        headers["X-User-Region"] = ",".join(scopes)
    return headers


@pytest.fixture
async def client(db: tuple[AsyncSession, QueryCounter]) -> AsyncIterator[AsyncClient]:
    session, _ = db
    await reset(session)
    await reset_regions(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    await reset_regions(session)


async def test_list_regions_paging(
    db: tuple[AsyncSession, QueryCounter], client: AsyncClient
) -> None:
    session, _ = db

    async def get(query: str) -> tuple[int, list[str], str | None]:
        resp = await client.get(f"/admin/regions?{query}", headers=_region_admin([SEED_ROOT]))
        data = resp.json() if resp.status_code == 200 else {}
        return resp.status_code, [r["code"] for r in data.get("items", [])], data.get("nextAfter")

    await assert_page_bounds(
        "listRegions", MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE, lambda n: seed_regions(session, n), get
    )


async def test_list_regions_query_budget(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, counter = db
    service = RegionService(RegionRepository(session))

    async def list_() -> int:
        return len((await service.list([SEED_ROOT], MAX_PAGE_SIZE, None)).items)

    try:
        await assert_query_budget(
            "listRegions", 1, counter, lambda n: seed_regions(session, n), list_
        )
    finally:
        await reset_regions(session)


async def test_list_regions_row_scoped(
    db: tuple[AsyncSession, QueryCounter], client: AsyncClient
) -> None:
    session, _ = db
    n = iter(range(1, 1000))

    async def create(parent: str) -> str:
        code = f"{parent}-rs{next(n)}"
        await session.execute(
            text("INSERT INTO regions (code, parent) VALUES (:c, :p)"), {"c": code, "p": parent}
        )
        await session.commit()
        return code

    async def probe(scopes: list[str], code: str) -> tuple[int, bool]:
        resp = await client.get("/admin/regions?limit=100", headers=_region_admin(scopes))
        codes = [r["code"] for r in resp.json().get("items", [])] if resp.status_code == 200 else []
        return resp.status_code, code in codes

    await assert_row_scoped("listRegions", create, probe)


async def test_root_region_writes(api: RegionAPI, client: AsyncClient) -> None:
    headers = {"X-User-Id": "rory", "X-User-Roles": "region-root-admin"}

    async def put_root(code: str) -> int:
        return (await client.put(f"/admin/root-regions/{code}", headers=headers)).status_code

    async def delete_root(code: str) -> int:
        return (await client.delete(f"/admin/root-regions/{code}", headers=headers)).status_code

    await assert_root_region_writes("putRootRegion", "deleteRootRegion", put_root, delete_root, api)


@pytest.mark.parametrize("param", ["parent", "depth", "sort", "q"])
async def test_list_regions_filters_scoped(db: tuple[AsyncSession, QueryCounter], client: AsyncClient, param: str) -> None:
    session, _ = db
    n = iter(range(1, 1000))

    async def create(parent: str) -> str:
        code = f"{parent}-rs{next(n)}"
        await session.execute(text("INSERT INTO regions (code, parent) VALUES (:c, :p)"), {"c": code, "p": parent})
        await session.commit()
        return code

    async def list_(scopes: list[str], query: str) -> tuple[int, list[str], str | None]:
        resp = await client.get(f"/admin/regions?{query}", headers=_region_admin(scopes))
        data = resp.json() if resp.status_code == 200 else {}
        return resp.status_code, [r["code"] for r in data.get("items", [])], data.get("nextAfter")

    if param == "parent":
        await assert_scoped_filter("listRegions", "parent", create, list_)
    elif param == "depth":
        await assert_depth_filter("listRegions", "depth", create, list_)
    elif param == "sort":
        await assert_sorted_paging("listRegions", "sort", create, list_)
    else:
        await assert_search_filter("listRegions", "q", create, list_)
