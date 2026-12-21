"""Runs the endpoint contract against an endpoint that keys on Idempotency-Key
alone (INSERT ... ON CONFLICT, no fingerprint): concurrent-safe, but a reused
key with a different body silently returns the first order. `make verify`
requires it to FAIL with BE-012."""

from fastapi import FastAPI, Header, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.services.order_service import CreateOrder
from tests.contract import QueryCounter, assert_idempotent_endpoint, body, reset


async def test_bad_create_order_ignores_body(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()

    @app.post("/orders", status_code=201)
    async def create(
        req: CreateOrder,
        idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
        caller: str = Header("", alias="X-User-Id"),
    ) -> dict[str, int]:
        if not idempotency_key:
            raise HTTPException(400)
        async with maker() as s:
            new_id = (
                await s.execute(
                    text(
                        "INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key) "
                        "VALUES ('new', :c, :s, :k) "
                        "ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id"
                    ),
                    {"c": req.customer_id, "s": caller, "k": idempotency_key},
                )
            ).scalar_one_or_none()
            if new_id is None:
                new_id = (
                    await s.execute(
                        text(
                            "SELECT id FROM orders WHERE idempotency_scope = :s AND idempotency_key = :k"
                        ),
                        {"s": caller, "k": idempotency_key},
                    )
                ).scalar_one()
            await s.commit()
            return {"id": new_id}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(caller: str, key: str | None, variant: int) -> tuple[int, str, str]:
            headers = {"X-User-Id": caller}
            if key is not None:
                headers["Idempotency-Key"] = key
            resp = await client.post("/orders", headers=headers, json=body(variant))
            data = resp.json() if resp.status_code < 300 else {}
            return resp.status_code, str(data.get("id")), str(data.get("status"))

        async def stored(key: str) -> int:
            async with maker() as s:
                result = await s.execute(
                    text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
                )
                return int(result.scalar_one())

        await assert_idempotent_endpoint("createOrder", send, stored)
