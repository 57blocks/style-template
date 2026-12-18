from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from app.jobs.expire_idempotency_keys import EXPIRE_IDEMPOTENCY_KEYS_LOCK, expire_idempotency_keys
from app.repositories.order_repository import OrderRepository
from tests.contract import QueryCounter, assert_single_flight, reset


async def test_expire_idempotency_keys_single_flight(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)

    async def seed() -> None:
        await OrderRepository(session).create("alice", "job-old", "fingerprint", 1)
        await session.execute(
            text(
                "UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'"
            )
        )
        await session.commit()

    async def pending() -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = 'job-old'")
        )
        await session.commit()
        return int(result.scalar_one())

    async def run() -> bool:
        return (await expire_idempotency_keys(engine, timedelta(hours=24), batch=1000)).ran

    await assert_single_flight(
        "expire-idempotency-keys", engine, EXPIRE_IDEMPOTENCY_KEYS_LOCK, seed, pending, run
    )
