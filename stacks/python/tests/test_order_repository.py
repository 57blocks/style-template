from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.order_repository import OrderRepository
from tests.contract import (
    ALICE,
    QueryCounter,
    assert_idempotent,
    assert_query_budget,
    reset,
)


async def seed_orders_with_items(session: AsyncSession, n: int) -> None:
    """Empty the order tables and store n of Alice's orders, each with its items, so
    a list that loads items one order at a time shows up as N+1."""
    await reset(session)
    for i in range(n):
        order_id = (
            await session.execute(
                text("INSERT INTO orders (status, owner_id) VALUES ('new', :owner) RETURNING id"),
                {"owner": ALICE},
            )
        ).scalar_one()
        for j in range(3):
            await session.execute(
                text("INSERT INTO order_items (order_id, sku, quantity) VALUES (:o, :s, 1)"),
                {"o": order_id, "s": f"sku-{i}-{j}"},
            )
    await session.commit()


async def test_list_orders_query_budget(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, counter = db
    repo = OrderRepository(session)

    async def list_() -> int:
        return len(await repo.list_with_items(ALICE, 100, 0))

    await assert_query_budget(
        "listOrders", 2, counter, lambda n: seed_orders_with_items(session, n), list_
    )


async def test_create_order_idempotent(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    repo = OrderRepository(session)

    async def create(key: str) -> str:
        order = await repo.create(ALICE, key, "fingerprint", 1)
        await session.commit()
        return str(order.id)

    async def stored(key: str) -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
        )
        return int(result.scalar_one())

    await assert_idempotent("createOrder", create, stored)
