"""Runs the expiry contract against a cleanup job with its comparison the wrong
way round (created_at > now() - ttl): it releases live keys and keeps expired
ones. `make verify` requires it to FAIL with BE-014."""

from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.order_repository import OrderRepository
from tests.contract import QueryCounter, assert_key_expiry, reset


async def test_bad_key_expiry_reversed(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    repo = OrderRepository(session)

    async def create(key: str) -> str:
        order_id = await repo.create("alice", key, "fingerprint", 1)
        await session.commit()
        return str(order_id)

    async def age(key: str, by: timedelta) -> None:
        await session.execute(
            text(
                "UPDATE orders SET created_at = now() - make_interval(secs => :s) WHERE idempotency_key = :k"
            ),
            {"s": by.total_seconds(), "k": key},
        )
        await session.commit()

    async def expire(ttl: timedelta) -> None:
        await session.execute(
            text(
                "UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL "
                "WHERE idempotency_key IS NOT NULL AND created_at > now() - make_interval(secs => :s)"
            ),
            {"s": ttl.total_seconds()},
        )
        await session.commit()

    async def stored(key: str) -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
        )
        return int(result.scalar_one())

    await assert_key_expiry("createOrder", timedelta(hours=24), create, age, expire, stored)
