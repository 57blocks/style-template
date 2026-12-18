from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.order_repository import OrderRepository
from datetime import timedelta

from tests.contract import (
    QueryCounter,
    assert_idempotent,
    assert_key_expiry,
    assert_query_budget,
    reset,
)


async def seed_orders(session: AsyncSession, n: int) -> None:
    await reset(session)
    for i in range(n):
        order_id = (
            await session.execute(
                text("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id")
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
        return len(await repo.list_with_items("alice", 100, 0))

    await assert_query_budget("listOrders", 2, counter, lambda n: seed_orders(session, n), list_)


async def test_create_order_idempotent(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    repo = OrderRepository(session)

    async def create(key: str) -> str:
        order_id = await repo.create("alice", key, "fingerprint", 1)
        await session.commit()
        return str(order_id)

    async def stored(key: str) -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
        )
        return int(result.scalar_one())

    await assert_idempotent("createOrder", create, stored)


async def test_create_order_key_expiry(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    await reset(session)
    repo = OrderRepository(session)

    async def create(key: str) -> str:
        order_id = await repo.create("alice", key, "fingerprint", 1)
        await session.commit()
        return str(order_id)

    async def age(key: str, by: timedelta) -> None:
        await session.execute(
            text(
                "UPDATE orders SET created_at = now() - make_interval(secs => :s) "
                "WHERE idempotency_key = :k"
            ),
            {"s": by.total_seconds(), "k": key},
        )
        await session.commit()

    async def expire(ttl: timedelta) -> None:
        # Batches of 2, so three expired keys take more than one statement.
        await repo.expire_idempotency_keys(ttl, batch=2)
        await session.commit()

    async def stored(key: str) -> int:
        result = await session.execute(
            text("SELECT count(*) FROM orders WHERE idempotency_key = :k"), {"k": key}
        )
        return int(result.scalar_one())

    await assert_key_expiry("createOrder", timedelta(hours=24), create, age, expire, stored)
