"""Runs the authorization contracts against two broken apps. `make verify`
requires them to FAIL: routes without the auth dependency plus an undocumented
endpoint (BE-017), and an order lookup that ignores the owner (BE-018)."""

from pathlib import Path

from fastapi import FastAPI, Header, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.repositories.order_repository import OrderRepository
from tests.contract import (
    QueryCounter,
    assert_owner_scoped,
    assert_route_coverage,
    reset,
    served_routes,
)

SPEC = str(Path(__file__).resolve().parents[4] / "contracts" / "api" / "openapi.yaml")


async def test_bad_routes_without_auth(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/orders")
    async def list_orders(x_user_id: str = Header("", alias="X-User-Id")) -> dict[str, object]:
        async with maker() as s:
            rows = await OrderRepository(s).list_with_items(x_user_id, 20, 0)
        return {"items": [{"id": r.id} for r in rows], "nextAfter": None}

    @app.get("/orders/{order_id}")
    async def get_order(order_id: int) -> dict[str, int]:
        raise HTTPException(404)

    @app.post("/orders")
    async def create_order() -> dict[str, int]:
        raise HTTPException(400)

    @app.get("/admin/stats")
    async def stats() -> dict[str, int]:
        return {"orders": 42}

    routes = served_routes(app)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def anonymous(method: str, path: str) -> int:
            return (await client.request(method, path)).status_code

        await assert_route_coverage(SPEC, routes, anonymous)


async def test_bad_get_order_ignores_owner(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()

    @app.get("/orders/{order_id}")
    async def get_order(
        order_id: int, x_user_id: str = Header(alias="X-User-Id")
    ) -> dict[str, object]:
        async with maker() as s:
            row = (
                await s.execute(
                    text("SELECT id, status FROM orders WHERE id = :id"), {"id": order_id}
                )
            ).one_or_none()
        if row is None:
            raise HTTPException(404)
        return {"id": row.id, "status": row.status}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def create(caller: str) -> str:
            async with maker() as s:
                order = await OrderRepository(s).create(caller, f"owner-key-{caller}", "fp", 1)
                await s.commit()
            return str(order.id)

        async def get_one(caller: str, id_: str) -> tuple[int, bool]:
            resp = await client.get(f"/orders/{id_}", headers={"X-User-Id": caller})
            return resp.status_code, resp.status_code == 200 and str(resp.json().get("id")) == id_

        await assert_owner_scoped("getOrder", create, get_one)
