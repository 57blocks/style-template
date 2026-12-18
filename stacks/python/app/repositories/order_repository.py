"""The only layer that talks to Postgres (BE-001)."""

from dataclasses import dataclass, field
from datetime import timedelta

from sqlalchemy import bindparam, text
from sqlalchemy.ext.asyncio import AsyncSession

# An order whose region is in scope for :regions: each of them and, through the
# regions table, everything below them (BE-020). Never upwards: a sub-region
# doesn't see its parent's rows. Unknown codes and an empty list give an empty
# scope. One literal (adjacent strings), not a concatenation: Ruff's S608 can't
# tell constant + constant from SQL built out of input.
FIND_IN_REGION_SQL = (
    "WITH RECURSIVE scope(code) AS ("
    " SELECT code FROM regions WHERE code = ANY(CAST(:regions AS text[]))"
    " UNION"
    " SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code"
    ")"
    " SELECT id, status FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)"
)


class IdempotencyConflictError(Exception):
    """The idempotency key was already used with a different request (BE-012)."""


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
        """An order whose region is in the scope of regions (BE-020)."""
        result = await self._session.execute(
            text(FIND_IN_REGION_SQL),
            {"id": order_id, "regions": regions},
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def find_any_by_id(self, order_id: int) -> OrderRow | None:
        """Any owner's order, for role-gated support access (BE-019)."""
        result = await self._session.execute(
            text("SELECT id, status FROM orders WHERE id = :id"), {"id": order_id}
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def find_by_id(self, owner: str, order_id: int) -> OrderRow | None:
        """One of owner's orders (BE-018); another owner's is None, like a missing one.
        Values are bind parameters (:id), never formatted into SQL (BE-002)."""
        result = await self._session.execute(
            text("SELECT id, status FROM orders WHERE id = :id AND owner_id = :owner"),
            {"id": order_id, "owner": owner},
        )
        row = result.one_or_none()
        return OrderRow(id=row.id, status=row.status) if row else None

    async def list_with_items(self, owner: str, limit: int, after: int = 0) -> list[OrderWithItems]:
        """Up to limit of owner's orders (BE-018) with ids above after, with their items,
        in two statements whatever the page size (BE-008). Keyset paging costs the same
        on every page."""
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
    ) -> int:
        """Insert once per (scope, key) (BE-009, BE-011, BE-013): the scope is the
        caller. A repeat with the same fingerprint returns the first order; another
        fingerprint is a conflict (BE-012)."""
        inserted = await self._session.execute(
            text(
                "INSERT INTO orders "
                "(status, customer_id, owner_id, idempotency_scope, idempotency_key, "
                "idempotency_fingerprint) "
                "VALUES ('new', :customer, :scope, :scope, :key, :fp) "
                "ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id"
            ),
            {"customer": customer_id, "scope": scope, "key": idempotency_key, "fp": fingerprint},
        )
        order_id = inserted.scalar_one_or_none()
        if order_id is not None:
            return int(order_id)
        existing = (
            await self._session.execute(
                text(
                    "SELECT id, idempotency_fingerprint FROM orders "
                    "WHERE idempotency_scope = :scope AND idempotency_key = :key"
                ),
                {"scope": scope, "key": idempotency_key},
            )
        ).one()
        if existing.idempotency_fingerprint != fingerprint:
            raise IdempotencyConflictError(idempotency_key)
        return int(existing.id)

    async def expire_idempotency_keys(self, ttl: timedelta, batch: int) -> int:
        """Release the keys of orders created more than ttl ago (BE-014), batch
        rows per statement so no statement holds many row locks. Orders are kept."""
        total = 0
        while True:
            result = await self._session.execute(
                text(
                    "UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, "
                    "idempotency_fingerprint = NULL WHERE id IN ("
                    "SELECT id FROM orders WHERE idempotency_key IS NOT NULL "
                    "AND created_at < now() - make_interval(secs => :secs) "
                    "ORDER BY created_at LIMIT :batch FOR UPDATE SKIP LOCKED)"
                ),
                {"secs": ttl.total_seconds(), "batch": batch},
            )
            released = result.rowcount  # type: ignore[attr-defined]
            total += released
            if released < batch:
                return total
