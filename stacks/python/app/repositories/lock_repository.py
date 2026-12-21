"""Postgres advisory locks, held by the session of the connection they are taken on."""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection


class LockNotHeldError(Exception):
    """pg_advisory_unlock found no lock of this session to release."""


class LockRepository:
    """Built on one pinned connection: a session lock belongs to that connection,
    so taking and releasing it must both run here."""

    def __init__(self, conn: AsyncConnection) -> None:
        self._conn = conn

    async def try_lock(self, lock_id: int) -> bool:
        """Take the lock without waiting; False when another session holds it."""
        result = await self._conn.execute(text("SELECT pg_try_advisory_lock(:id)"), {"id": lock_id})
        return bool(result.scalar_one())

    async def unlock(self, lock_id: int) -> None:
        """Release the lock this connection's session took. Postgres answers false,
        not an error, when the session doesn't hold it: that is LockNotHeldError."""
        result = await self._conn.execute(text("SELECT pg_advisory_unlock(:id)"), {"id": lock_id})
        if not result.scalar_one():
            raise LockNotHeldError(lock_id)
