from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

from app.platform.single_flight import run_single_flight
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


async def test_run_single_flight_is_single_flight(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    engine = session.bind
    assert isinstance(engine, AsyncEngine)

    async def work(conn: AsyncConnection) -> None:
        await conn.execute(text("DELETE FROM orders WHERE owner_id = :o"), {"o": PROBE_OWNER})

    async def run() -> bool:
        return await run_single_flight(engine, PROBE_LOCK, work)

    await assert_single_flight(
        PROBE_JOB,
        engine,
        PROBE_LOCK,
        lambda: seed_probe(session),
        lambda: probe_pending(session),
        run,
    )
