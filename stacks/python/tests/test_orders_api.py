from collections.abc import AsyncIterator

from pathlib import Path

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.dependencies import get_session
from app.repositories.order_repository import OrderRepository
from app.main import create_app
from app.services.order_service import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from tests.contract import (
    ALICE,
    QueryCounter,
    assert_owner_scoped,
    assert_role_coverage,
    assert_row_scoped,
    assert_route_coverage,
    served_routes,
    assert_idempotent_endpoint,
    assert_natural_key_dedup,
    assert_page_bounds,
    body,
    reset,
    seed_orders,
)


SPEC = str(Path(__file__).resolve().parents[3] / "contracts" / "api" / "openapi.yaml")


async def test_create_order_endpoint_idempotent(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    # One session per request, as in production (app/dependencies.py), on the test database.
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(caller: str, key: str | None, variant: int) -> tuple[int, str]:
            headers = {"X-User-Id": caller}
            if key is not None:
                headers["Idempotency-Key"] = key
            resp = await client.post("/orders", headers=headers, json=body(variant))
            return resp.status_code, str(resp.json().get("id"))

        async def stored(key: str) -> int:
            async with maker() as s:
                result = await s.execute(
                    text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
                )
                return int(result.scalar_one())

        await assert_idempotent_endpoint("createOrder", send, stored)


async def test_list_orders_endpoint_paging(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def get(query: str) -> tuple[int, list[int], int | None]:
            resp = await client.get(f"/orders?{query}", headers={"X-User-Id": ALICE})
            data = resp.json() if resp.status_code == 200 else {}
            return resp.status_code, [o["id"] for o in data.get("items", [])], data.get("nextAfter")

        await assert_page_bounds(
            "listOrders", MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE, lambda n: seed_orders(session, n), get
        )


def _app_with_test_sessions(session: AsyncSession) -> FastAPI:
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session
    return app


async def test_route_coverage(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    app = _app_with_test_sessions(session)
    routes = served_routes(app)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def anonymous(method: str, path: str) -> int:
            return (await client.request(method, path)).status_code

        await assert_route_coverage(SPEC, routes, anonymous)


async def test_orders_owner_scoped(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    app = _app_with_test_sessions(session)
    keys = iter(range(1000))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def create(caller: str) -> str:
            resp = await client.post(
                "/orders",
                headers={"X-User-Id": caller, "Idempotency-Key": f"owner-key-{next(keys)}"},
                json=body(0),
            )
            return str(resp.json()["id"])

        async def get_one(caller: str, id_: str) -> tuple[int, bool]:
            resp = await client.get(f"/orders/{id_}", headers={"X-User-Id": caller})
            return resp.status_code, resp.status_code == 200 and str(resp.json().get("id")) == id_

        async def in_list(caller: str, id_: str) -> tuple[int, bool]:
            resp = await client.get("/orders?limit=100", headers={"X-User-Id": caller})
            return resp.status_code, any(str(o["id"]) == id_ for o in resp.json().get("items", []))

        await assert_owner_scoped("getOrder", create, get_one)
        await assert_owner_scoped("listOrders", create, in_list)


async def test_role_coverage(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    app = _app_with_test_sessions(session)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def authed(method: str, path: str, roles: list[str]) -> int:
            headers = {"X-User-Id": "carol", "X-User-Roles": ",".join(roles)}
            return (await client.request(method, path, headers=headers)).status_code

        await assert_role_coverage(SPEC, served_routes(app), authed)


async def test_support_orders_row_scoped(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    app = _app_with_test_sessions(session)
    keys = iter(range(1000))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def create(region: str) -> str:
            id_ = await OrderRepository(session).create(ALICE, f"region-key-{next(keys)}", "fp", 1)
            await session.execute(
                text("UPDATE orders SET region = :r WHERE id = :id"), {"r": region, "id": id_}
            )
            await session.commit()
            return str(id_)

        async def probe(scopes: list[str], id_: str) -> tuple[int, bool]:
            headers = {"X-User-Id": "sam", "X-User-Roles": "support"}
            if scopes:
                headers["X-User-Region"] = ",".join(scopes)
            resp = await client.get(f"/support/orders/{id_}", headers=headers)
            return resp.status_code, resp.status_code == 200 and str(resp.json().get("id")) == id_

        await assert_row_scoped("supportGetOrder", create, probe)


async def test_record_payment_natural_key(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    order_id = (
        await session.execute(text("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id"))
    ).scalar_one()
    await session.commit()
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = _app_with_test_sessions(session)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(ref: str, variant: int) -> tuple[int, str]:
            body = {"paymentRef": ref, "orderId": order_id, "amount": 100 + variant}
            headers = {"X-User-Id": "psp", "X-User-Roles": "payment-processor"}
            resp = await client.post("/payments", headers=headers, json=body)
            return resp.status_code, str(resp.json().get("id", "")) if resp.status_code < 300 else ""

        async def stored(ref: str) -> int:
            async with maker() as s:
                return (
                    await s.execute(text("SELECT count(*) FROM payments WHERE payment_ref = :r"), {"r": ref})
                ).scalar_one()

        await assert_natural_key_dedup("recordPayment", send, stored)
