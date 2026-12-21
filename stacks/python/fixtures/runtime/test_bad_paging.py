"""Runs the paging contract against two broken list endpoints: one that accepts
any limit, one that returns everything when the client sends none. `make verify`
requires both to FAIL with BE-016."""

from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.repositories.order_repository import OrderRepository
from tests.contract import QueryCounter, assert_page_bounds, seed_orders


async def _run(db: tuple[AsyncSession, QueryCounter], default_limit: int, check_max: bool) -> None:
    session, _ = db
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()

    @app.get("/orders")
    async def list_orders(limit: int | None = None, after: int = 0) -> dict[str, object]:
        if limit is not None and (limit < 1 or (check_max and limit > 100)) or after < 0:
            raise HTTPException(400)
        n = default_limit if limit is None else limit
        async with maker() as s:
            rows = await OrderRepository(s).list_with_items("alice", n, after)
        return {
            "items": [{"id": r.id} for r in rows],
            "nextAfter": rows[-1].id if len(rows) == n else None,
        }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def get(query: str) -> tuple[int, list[int], int | None]:
            resp = await client.get(f"/orders?{query}", headers={"X-User-Id": "alice"})
            data = resp.json() if resp.status_code == 200 else {}
            return resp.status_code, [o["id"] for o in data.get("items", [])], data.get("nextAfter")

        await assert_page_bounds(
            "listOrders", 100, 20, lambda n: seed_orders(session, n), get
        )


async def test_bad_paging_no_maximum(db: tuple[AsyncSession, QueryCounter]) -> None:
    await _run(db, default_limit=20, check_max=False)


async def test_bad_paging_no_default(db: tuple[AsyncSession, QueryCounter]) -> None:
    await _run(db, default_limit=1_000_000, check_max=True)
