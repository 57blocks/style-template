"""The key cleanup job (BE-014), run once per invocation:
`python -m app.jobs.expire_idempotency_keys`. A scheduler runs it (contracts/deploy/jobs.yaml)."""

import asyncio
import logging
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine

from app.config import load_settings
from app.repositories.order_repository import OrderRepository
from app.services.order_service import IDEMPOTENCY_TTL

log = logging.getLogger(__name__)

# lockId in contracts/deploy/jobs.yaml, shared by every stack.
EXPIRE_IDEMPOTENCY_KEYS_LOCK = 4815162342


@dataclass(frozen=True)
class JobResult:
    ran: bool
    released: int


async def expire_idempotency_keys(engine: AsyncEngine, ttl: timedelta, batch: int) -> JobResult:
    """Single-flight (BE-015): the lock is a session lock, so the run pins one
    connection in autocommit mode; the lock, every batch (each committing on its
    own) and the unlock all run on it."""
    async with engine.connect() as raw:
        conn = await raw.execution_options(isolation_level="AUTOCOMMIT")
        locked = (
            await conn.execute(
                text("SELECT pg_try_advisory_lock(:id)"), {"id": EXPIRE_IDEMPOTENCY_KEYS_LOCK}
            )
        ).scalar_one()
        if not locked:
            return JobResult(ran=False, released=0)  # another instance is running it
        try:
            async with AsyncSession(bind=conn) as session:
                released = await OrderRepository(session).expire_idempotency_keys(ttl, batch)
            return JobResult(ran=True, released=released)
        finally:
            # Unlock on the same connection, even on error: a lock left on a
            # pooled connection would make every later run skip.
            await conn.execute(
                text("SELECT pg_advisory_unlock(:id)"), {"id": EXPIRE_IDEMPOTENCY_KEYS_LOCK}
            )


async def _main() -> None:
    url = load_settings().database_url.replace("postgres://", "postgresql+asyncpg://", 1)
    engine = create_async_engine(url)
    try:
        result = await expire_idempotency_keys(engine, IDEMPOTENCY_TTL, batch=1000)
    finally:
        await engine.dispose()
    log.info("expire-idempotency-keys done", extra={"ran": result.ran, "released": result.released})


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s ran=%(ran)s released=%(released)s")
    asyncio.run(_main())
