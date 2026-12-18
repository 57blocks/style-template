"""Runs the single-flight contract against two broken cleanup jobs: one with no
advisory lock (every instance runs it at once), one that never unlocks (every
later run skips). `make verify` requires both to FAIL with BE-015."""

from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from app.jobs.expire_idempotency_keys import EXPIRE_IDEMPOTENCY_KEYS_LOCK
from app.repositories.order_repository import OrderRepository
from tests.contract import QueryCounter, assert_single_flight, reset


def _helpers(session: AsyncSession):  # noqa: ANN202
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

    return seed, pending


async def test_bad_job_without_lock(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)
    seed, pending = _helpers(session)

    async def run() -> bool:
        async with AsyncSession(engine) as s:
            await OrderRepository(s).expire_idempotency_keys(timedelta(hours=24), batch=1000)
            await s.commit()
        return True

    await assert_single_flight(
        "expire-idempotency-keys", engine, EXPIRE_IDEMPOTENCY_KEYS_LOCK, seed, pending, run
    )


async def test_bad_job_leaks_lock(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)
    seed, pending = _helpers(session)

    async def run() -> bool:
        async with engine.connect() as raw:
            conn = await raw.execution_options(isolation_level="AUTOCOMMIT")
            got = (
                await conn.execute(
                    text("SELECT pg_try_advisory_lock(:id)"), {"id": EXPIRE_IDEMPOTENCY_KEYS_LOCK}
                )
            ).scalar_one()
            if not got:
                return False
            async with AsyncSession(bind=conn) as s:
                await OrderRepository(s).expire_idempotency_keys(timedelta(hours=24), batch=1000)
            return True  # forgot pg_advisory_unlock; the connection goes back to the pool locked

    await assert_single_flight(
        "expire-idempotency-keys", engine, EXPIRE_IDEMPOTENCY_KEYS_LOCK, seed, pending, run
    )
