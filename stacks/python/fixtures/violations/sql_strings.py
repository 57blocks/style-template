"""SQL built from strings, on purpose. A `# expect: XXX` comment applies to the next
line; `# expect-clean: XXX` means it must not fire there."""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

SCOPE_SQL = "WITH RECURSIVE scope(code) AS (SELECT 1) "


async def queries(session: AsyncSession, status: str, column: str) -> None:
    # expect: BE-002
    await session.execute(text("SELECT id FROM orders WHERE status = '" + status + "'"))
    # expect: BE-002
    await session.execute(text("SELECT {} FROM orders".format(column)))
    # expect: BE-002
    await session.execute(text("SELECT %s FROM orders" % column))
    # expect-clean: BE-002
    await session.execute(text(SCOPE_SQL + "SELECT code FROM scope"))
    # expect-clean: BE-002
    await session.execute(text(f"{SCOPE_SQL} SELECT code FROM scope"))
    # expect-clean: BE-002
    await session.execute(text("SELECT id FROM orders WHERE status = :s"), {"s": status})
