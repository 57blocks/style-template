"""recordPayment with a plain INSERT that answers a duplicate payment_ref with 409: a
retried report of a recorded payment is told it failed. `make verify` requires BE-023."""

from collections.abc import AsyncIterator

from fastapi import Body, Depends, FastAPI, HTTPException, Response
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.auth import require_caller, require_role
from tests.contract import QueryCounter, assert_natural_key_dedup, reset


async def test_bad_payments_duplicate_is_conflict(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    order_id = (
        await session.execute(text("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id"))
    ).scalar_one()
    await session.commit()
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def per_request() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s

    app = FastAPI()

    @app.post("/payments", dependencies=[Depends(require_caller), Depends(require_role("payment-processor"))])
    async def record(response: Response, body: dict = Body(), s: AsyncSession = Depends(per_request)) -> dict:  # noqa: B008 - FastAPI's dependency idiom
        try:
            new_id = (
                await s.execute(
                    text("INSERT INTO payments (payment_ref, order_id, amount) VALUES (:r, :o, :a) RETURNING id"),
                    {"r": body["paymentRef"], "o": body["orderId"], "a": body["amount"]},
                )
            ).scalar_one()
            await s.commit()
        except IntegrityError:
            raise HTTPException(status_code=409, detail="duplicate payment") from None
        response.status_code = 201
        return {"id": new_id}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def send(ref: str, variant: int) -> tuple[int, str]:
            body = {"paymentRef": ref, "orderId": order_id, "amount": 100 + variant}
            resp = await client.post("/payments", headers={"X-User-Id": "psp", "X-User-Roles": "payment-processor"}, json=body)
            return resp.status_code, str(resp.json().get("id", "")) if resp.status_code < 300 else ""

        async def stored(ref: str) -> int:
            async with maker() as s:
                return (await s.execute(text("SELECT count(*) FROM payments WHERE payment_ref = :r"), {"r": ref})).scalar_one()

        await assert_natural_key_dedup("recordPayment", send, stored)
