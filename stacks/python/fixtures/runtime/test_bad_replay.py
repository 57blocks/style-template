"""Runs the replay contract against the golden service behind an endpoint that
answers every createOrder with status "new", whatever is stored: a retry after
the order moved on reports a status it no longer has. `make verify` requires it
to FAIL with BE-010."""

from fastapi import FastAPI, Header, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.repositories.order_repository import OrderRepository
from app.services.order_service import CreateOrder, IdempotencyKeyReusedError, OrderService
from tests.contract import QueryCounter, assert_replay_returns_stored, body, reset


async def test_bad_create_order_replay_status(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()

    @app.post("/orders", status_code=201)
    async def create(
        req: CreateOrder,
        idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
        caller: str | None = Header(None, alias="X-User-Id"),
    ) -> dict[str, int | str]:
        if not caller or not idempotency_key:
            raise HTTPException(400)
        async with maker() as s:
            try:
                dto = await OrderService(OrderRepository(s)).create(caller, idempotency_key, req)
            except IdempotencyKeyReusedError:
                raise HTTPException(422) from None
            await s.commit()
            return {"id": dto.id, "status": "new"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(caller: str, key: str | None, variant: int) -> tuple[int, str, str]:
            headers = {"X-User-Id": caller}
            if key is not None:
                headers["Idempotency-Key"] = key
            resp = await client.post("/orders", headers=headers, json=body(variant))
            data = resp.json()
            return resp.status_code, str(data.get("id")), str(data.get("status"))

        async def set_status(id_: str, status: str) -> None:
            async with maker() as s:
                await s.execute(
                    text("UPDATE orders SET status = :s WHERE id = :id"),
                    {"s": status, "id": int(id_)},
                )
                await s.commit()

        await assert_replay_returns_stored("createOrder", send, set_status)
