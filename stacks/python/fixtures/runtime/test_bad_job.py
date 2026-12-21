"""Runs the single-flight contract against two broken jobs: one with no advisory
lock (every instance runs it at once), one that never unlocks (every later run
skips). `make verify` requires both to FAIL with BE-015."""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

from tests.contract import (
    PROBE_JOB,
    PROBE_LOCK,
    PROBE_OWNER,
    QueryCounter,
    assert_single_flight,
    probe_pending,
    reset,
    seed_probe,
)


async def _work(conn: AsyncConnection) -> None:
    await conn.execute(text("DELETE FROM orders WHERE owner_id = :o"), {"o": PROBE_OWNER})


async def test_bad_job_without_lock(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)

    async def run() -> bool:
        async with engine.begin() as conn:
            await _work(conn)
        return True

    await assert_single_flight(
        PROBE_JOB,
        engine,
        PROBE_LOCK,
        lambda: seed_probe(session),
        lambda: probe_pending(session),
        run,
    )


async def test_bad_job_leaks_lock(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)

    async def run() -> bool:
        async with engine.connect() as raw:
            conn = await raw.execution_options(isolation_level="AUTOCOMMIT")
            got = (
                await conn.execute(text("SELECT pg_try_advisory_lock(:id)"), {"id": PROBE_LOCK})
            ).scalar_one()
            if not got:
                return False
            await _work(conn)
            return True  # forgot pg_advisory_unlock; the connection goes back to the pool locked

    await assert_single_flight(
        PROBE_JOB,
        engine,
        PROBE_LOCK,
        lambda: seed_probe(session),
        lambda: probe_pending(session),
        run,
    )
