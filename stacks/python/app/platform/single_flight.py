"""Every scheduled job runs its work through run_single_flight, so runs never
overlap across instances: a run that finds the job's advisory lock taken skips."""

from collections.abc import Awaitable, Callable

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from app.repositories.lock_repository import LockNotHeldError, LockRepository


async def run_single_flight(
    engine: AsyncEngine, lock_id: int, work: Callable[[AsyncConnection], Awaitable[object]]
) -> bool:
    """Returns False when another holder has the lock. The lock is a session lock,
    so the lock, the work (autocommit, each statement on its own) and the unlock
    all run on one pinned connection. A failed unlock is raised."""
    async with engine.connect() as conn:
        await conn.execution_options(isolation_level="AUTOCOMMIT")
        locks = LockRepository(conn)
        if not await locks.try_lock(lock_id):
            return False
        try:
            await work(conn)
        finally:
            await _unlock(conn, locks, lock_id)
        return True


async def _unlock(conn: AsyncConnection, locks: LockRepository, lock_id: int) -> None:
    """Unlock on the same connection, even after an error. If that fails the session
    may still hold the lock, and back in the pool it would make every later run
    skip: discard the connection, which ends the session and its locks."""
    try:
        await locks.unlock(lock_id)
    except (SQLAlchemyError, LockNotHeldError):
        await conn.invalidate()
        raise
