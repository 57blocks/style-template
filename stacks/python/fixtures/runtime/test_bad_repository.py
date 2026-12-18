"""Runs the BE-008/BE-009 contract against a deliberately broken repository.
`make verify` requires these tests to FAIL with both rule ids."""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from tests.contract import QueryCounter, assert_idempotent, assert_query_budget, reset


async def list_n_plus_one(session: AsyncSession) -> int:
    ids = [r.id for r in await session.execute(text("SELECT id FROM orders ORDER BY id"))]
    for order_id in ids:  # one query per order: the N+1 BE-008 must catch
        await session.execute(
            text("SELECT * FROM order_items WHERE order_id = :o"), {"o": order_id}
        )
    return len(ids)


async def test_bad_list_orders_query_budget(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, counter = db

    async def seed(n: int) -> None:
        await reset(session)
        for _ in range(n):
            await session.execute(text("INSERT INTO orders (status) VALUES ('new')"))
        await session.commit()

    await assert_query_budget("listOrders", 2, counter, seed, lambda: list_n_plus_one(session))


async def test_bad_create_order_idempotent(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)

    async def create(_key: str) -> str:  # ignores the key: the duplicate BE-009 must catch
        order_id = (
            await session.execute(text("INSERT INTO orders (status) VALUES ('new') RETURNING id"))
        ).scalar_one()
        await session.commit()
        return str(order_id)

    async def stored(key: str) -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
        )
        return int(result.scalar_one())

    await assert_idempotent("createOrder", create, stored)
