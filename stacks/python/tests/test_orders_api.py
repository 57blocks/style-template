from pathlib import Path

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.auth import ROLE_SUPPORT
from app.api.payments import ROLE_PAYMENT_PROCESSOR
from app.repositories.order_repository import OrderRepository
from app.services.paging import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from tests.contract import (
    ALICE,
    QueryCounter,
    assert_idempotent_endpoint,
    assert_natural_key_dedup,
    assert_owner_scoped,
    assert_page_bounds,
    assert_replay_returns_stored,
    assert_role_coverage,
    assert_route_coverage,
    assert_row_scoped,
    body,
    reset,
    seed_orders,
    served_routes,
)

SPEC = str(Path(__file__).resolve().parents[3] / "contracts" / "api" / "openapi.yaml")


async def test_create_order_endpoint_idempotent(
    db: tuple[AsyncSession, QueryCounter],
    app: FastAPI,
    sessions: async_sessionmaker[AsyncSession],
) -> None:
    session, _ = db
    await reset(session)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(caller: str, key: str | None, variant: int) -> tuple[int, str, str]:
            headers = {"X-User-Id": caller}
            if key is not None:
                headers["Idempotency-Key"] = key
            resp = await client.post("/orders", headers=headers, json=body(variant))
            data = resp.json()
            return resp.status_code, str(data.get("id")), str(data.get("status"))

        async def stored(key: str) -> int:
            async with sessions() as s:
                result = await s.execute(
                    text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
                )
                return int(result.scalar_one())

        async def set_status(id_: str, status: str) -> None:
            async with sessions() as s:
                await s.execute(
                    text("UPDATE orders SET status = :s WHERE id = :id"),
                    {"s": status, "id": int(id_)},
                )
                await s.commit()

        await assert_idempotent_endpoint("createOrder", send, stored)
        await assert_replay_returns_stored("createOrder", send, set_status)


async def test_list_orders_endpoint_paging(
    db: tuple[AsyncSession, QueryCounter], app: FastAPI
) -> None:
    session, _ = db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def get(query: str) -> tuple[int, list[int], int | None]:
            resp = await client.get(f"/orders?{query}", headers={"X-User-Id": ALICE})
            data = resp.json() if resp.status_code == 200 else {}
            return resp.status_code, [o["id"] for o in data.get("items", [])], data.get("nextAfter")

        await assert_page_bounds(
            "listOrders",
            MAX_PAGE_SIZE,
            DEFAULT_PAGE_SIZE,
            lambda n: seed_orders(session, n),
            get,
        )


async def test_route_coverage(app: FastAPI) -> None:
    routes = served_routes(app)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def anonymous(method: str, path: str) -> int:
            return (await client.request(method, path)).status_code

        await assert_route_coverage(SPEC, routes, anonymous)


async def test_orders_owner_scoped(db: tuple[AsyncSession, QueryCounter], app: FastAPI) -> None:
    session, _ = db
    await reset(session)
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


async def test_role_coverage(app: FastAPI) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def authed(method: str, path: str, roles: list[str]) -> int:
            headers = {"X-User-Id": "carol", "X-User-Roles": ",".join(roles)}
            return (await client.request(method, path, headers=headers)).status_code

        await assert_role_coverage(SPEC, served_routes(app), authed)


async def test_support_orders_row_scoped(
    db: tuple[AsyncSession, QueryCounter], app: FastAPI
) -> None:
    session, _ = db
    await reset(session)
    keys = iter(range(1000))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def create(region: str) -> str:
            order = await OrderRepository(session).create(
                ALICE, f"region-key-{next(keys)}", "fp", 1
            )
            await session.execute(
                text("UPDATE orders SET region = :r WHERE id = :id"), {"r": region, "id": order.id}
            )
            await session.commit()
            return str(order.id)

        async def probe(scopes: list[str], id_: str) -> tuple[int, bool]:
            headers = {"X-User-Id": "sam", "X-User-Roles": ROLE_SUPPORT}
            if scopes:
                headers["X-User-Region"] = ",".join(scopes)
            resp = await client.get(f"/support/orders/{id_}", headers=headers)
            return resp.status_code, resp.status_code == 200 and str(resp.json().get("id")) == id_

        await assert_row_scoped("supportGetOrder", create, probe)


async def test_record_payment_natural_key(
    db: tuple[AsyncSession, QueryCounter],
    app: FastAPI,
    sessions: async_sessionmaker[AsyncSession],
) -> None:
    session, _ = db
    await reset(session)
    order_id = (
        await session.execute(
            text("INSERT INTO orders (status, owner_id) VALUES ('new', :owner) RETURNING id"),
            {"owner": ALICE},
        )
    ).scalar_one()
    await session.commit()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(ref: str, variant: int) -> tuple[int, str]:
            payload = {"paymentRef": ref, "orderId": order_id, "amount": 100 + variant}
            headers = {"X-User-Id": "psp", "X-User-Roles": ROLE_PAYMENT_PROCESSOR}
            resp = await client.post("/payments", headers=headers, json=payload)
            if resp.status_code >= 300:
                return resp.status_code, ""
            return resp.status_code, str(resp.json().get("id", ""))

        async def stored(ref: str) -> int:
            async with sessions() as s:
                result = await s.execute(
                    text("SELECT count(*) FROM payments WHERE payment_ref = :r"), {"r": ref}
                )
                return int(result.scalar_one())

        await assert_natural_key_dedup("recordPayment", send, stored)
