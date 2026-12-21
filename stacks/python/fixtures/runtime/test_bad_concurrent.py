"""Runs the endpoint contract against a check-then-insert endpoint. Sequential
retries pass; concurrent ones race past the lookup and hit the unique index.
`make verify` requires it to FAIL with BE-011. The sleep stands in for the
latency between the two statements in production."""

import asyncio

from fastapi import FastAPI, Header, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.services.order_service import CreateOrder
from tests.contract import QueryCounter, assert_idempotent_endpoint, body, reset


async def test_bad_create_order_check_then_insert(db: tuple[AsyncSession, QueryCounter]) -> None:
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
        # Compares fingerprints and scopes keys to the caller, so only BE-011 (the race) fails.
        if not idempotency_key:
            raise HTTPException(400)
        async with maker() as s:
            found = (
                await s.execute(
                    text(
                        "SELECT id, idempotency_fingerprint FROM orders "
                        "WHERE idempotency_scope = :c AND idempotency_key = :k"
                    ),
                    {"c": caller, "k": idempotency_key},
                )
            ).one_or_none()
            if found is not None:
                if found.idempotency_fingerprint != req.fingerprint():
                    raise HTTPException(422)
                return {"id": found.id}
            await asyncio.sleep(0.05)
            try:
                new_id = (
                    await s.execute(
                        text(
                            "INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key, "
                            "idempotency_fingerprint) VALUES ('new', :c, :s, :k, :fp) RETURNING id"
                        ),
                        {
                            "c": req.customer_id,
                            "s": caller,
                            "k": idempotency_key,
                            "fp": req.fingerprint(),
                        },
                    )
                ).scalar_one()
                await s.commit()
            except IntegrityError as e:
                raise HTTPException(500) from e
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
