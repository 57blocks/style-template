"""Runs the BE-010 endpoint contract against an endpoint that never reads
Idempotency-Key and makes up a key per request. `make verify` requires it to FAIL."""

import itertools

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.order_repository import OrderRepository
from tests.contract import QueryCounter, assert_idempotent_endpoint, body, reset

_seq = itertools.count(1)


async def test_bad_create_order_endpoint(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    repo = OrderRepository(session)
    app = FastAPI()

    @app.post("/orders", status_code=201)
    async def create() -> dict[str, int]:
        order = await repo.create("alice", f"generated-{next(_seq)}", "fingerprint", 1)
        return {"id": order.id}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(caller: str, key: str | None, variant: int) -> tuple[int, str, str]:
            headers = {"X-User-Id": caller}
            if key is not None:
                headers["Idempotency-Key"] = key
            resp = await client.post("/orders", headers=headers, json=body(variant))
            data = resp.json()
            return resp.status_code, str(data.get("id")), str(data.get("status"))

        async def stored(key: str) -> int:
            result = await session.execute(
                text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
            )
            return int(result.scalar_one())

        await assert_idempotent_endpoint("createOrder", send, stored)
