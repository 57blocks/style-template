"""Runs the endpoint contract against the golden service called with one scope
for everybody: keys are global. Bob reusing Alice's key gets her order or a 422
that reveals her key exists. `make verify` requires it to FAIL with BE-013."""

from fastapi import FastAPI, Header, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.repositories.order_repository import OrderRepository
from app.services.order_service import CreateOrder, IdempotencyKeyReusedError, OrderService
from tests.contract import QueryCounter, assert_idempotent_endpoint, body, reset


async def test_bad_create_order_global_keys(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()

    @app.post("/orders", status_code=201)
    async def create(
        req: CreateOrder,
        idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
        caller: str | None = Header(None, alias="X-User-Id"),
    ) -> dict[str, int]:
        if not caller or not idempotency_key:
            raise HTTPException(400)
        async with maker() as s:
            try:
                dto = await OrderService(OrderRepository(s)).create("global", idempotency_key, req)
            except IdempotencyKeyReusedError:
                raise HTTPException(422) from None
            await s.commit()
            return {"id": dto.id}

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
