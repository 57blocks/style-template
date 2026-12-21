"""Orders and their items in Postgres; services reach the database only through here."""

from dataclasses import dataclass, field

from sqlalchemy import bindparam, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.region_repository import REGION_SCOPE_SQL

# An order whose region is in scope for :regions.
FIND_IN_REGION_SQL = (
    REGION_SCOPE_SQL
    + " SELECT id, status FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)"
)


class IdempotencyConflictError(Exception):
    """The idempotency key was already used with a different request."""


@dataclass(frozen=True)
class OrderRow:
    id: int
    status: str


@dataclass(frozen=True)
class ItemRow:
    sku: str
    quantity: int


@dataclass
class OrderWithItems:
    id: int
    status: str
    items: list[ItemRow] = field(default_factory=list)


class OrderRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def find_in_region(self, regions: list[str], order_id: int) -> OrderRow | None:
        """An order whose region is one of regions or lies below one of them."""
        result = await self._session.execute(
            text(FIND_IN_REGION_SQL),
            {"id": order_id, "regions": regions},
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def find_any_by_id(self, order_id: int) -> OrderRow | None:
        """Any owner's order; only a role-gated route may call this."""
        result = await self._session.execute(
            text("SELECT id, status FROM orders WHERE id = :id"), {"id": order_id}
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def find_by_id(self, owner: str, order_id: int) -> OrderRow | None:
        """One of owner's orders; another owner's is None, like a missing one, so ids
        can't be probed."""
        result = await self._session.execute(
            text("SELECT id, status FROM orders WHERE id = :id AND owner_id = :owner"),
            {"id": order_id, "owner": owner},
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def list_with_items(self, owner: str, limit: int, after: int = 0) -> list[OrderWithItems]:
        """Up to limit of owner's orders with ids above after, with their items, in two
        statements whatever the page size. Keyset paging costs the same on every page."""
        result = await self._session.execute(
            text(
                "SELECT id, status FROM orders WHERE owner_id = :owner AND id > :after "
                "ORDER BY id LIMIT :limit"
            ),
            {"limit": limit, "after": after, "owner": owner},
        )
        orders = {r.id: OrderWithItems(id=r.id, status=r.status) for r in result}
        if not orders:
            return []
        items = await self._session.execute(
            text(
                "SELECT order_id, sku, quantity FROM order_items WHERE order_id IN :ids ORDER BY id"
            ).bindparams(bindparam("ids", expanding=True)),
            {"ids": list(orders)},
        )
        for r in items:
            orders[r.order_id].items.append(ItemRow(sku=r.sku, quantity=r.quantity))
        return list(orders.values())

    async def create(
        self, scope: str, idempotency_key: str, fingerprint: str, customer_id: int
    ) -> OrderRow:
        """Insert once per (scope, key); the scope is the caller, so callers never
        share keys. Retries can race, so the insert itself dedups (ON CONFLICT). A
        repeat with the same fingerprint returns the stored order; another fingerprint
        is IdempotencyConflictError."""
        inserted = await self._session.execute(
            text(
                "INSERT INTO orders "
                "(status, customer_id, owner_id, idempotency_scope, idempotency_key, "
                "idempotency_fingerprint) "
                "VALUES ('new', :customer, :scope, :scope, :key, :fp) "
                "ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id, status"
            ),
            {"customer": customer_id, "scope": scope, "key": idempotency_key, "fp": fingerprint},
        )
        created = inserted.one_or_none()
        if created is not None:
            return OrderRow(id=created.id, status=created.status)
        stored = (
            await self._session.execute(
                text(
                    "SELECT id, status, idempotency_fingerprint FROM orders "
                    "WHERE idempotency_scope = :scope AND idempotency_key = :key"
                ),
                {"scope": scope, "key": idempotency_key},
            )
        ).one()
        if stored.idempotency_fingerprint != fingerprint:
            raise IdempotencyConflictError(idempotency_key)
        return OrderRow(id=stored.id, status=stored.status)
