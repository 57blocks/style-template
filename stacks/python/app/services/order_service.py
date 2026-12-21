"""Business rules; routers call services, services call repositories."""

import hashlib

from pydantic import BaseModel, ConfigDict, Field

from app.repositories.order_repository import IdempotencyConflictError, OrderRepository
from app.services.paging import MAX_PAGE_SIZE, InvalidPageError


class OrderNotFoundError(Exception):
    pass


MAX_ORDER_ID = 2**63 - 1
"""The largest id orders.id (a Postgres bigint) holds; a cursor past it names no
order, and Postgres would reject it as out of range."""


class ItemDTO(BaseModel):
    sku: str
    quantity: int


class OrderListItem(BaseModel):
    id: int
    status: str
    items: list[ItemDTO]


class OrderPage(BaseModel):
    """One page of orders; next_after is the cursor of the next page, None on the last."""

    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)

    items: list[OrderListItem]
    next_after: int | None = Field(alias="nextAfter")


class IdempotencyKeyReusedError(Exception):
    """The idempotency key was already used with a different request."""


class CreateOrder(BaseModel):
    customer_id: int = Field(alias="customerId", gt=0)

    def fingerprint(self) -> str:
        """Equal requests have equal fingerprints, whatever their JSON formatting."""
        return hashlib.sha256(f"customer_id={self.customer_id}".encode()).hexdigest()


class OrderDTO(BaseModel):
    id: int
    status: str


class OrderService:
    def __init__(self, orders: OrderRepository) -> None:
        self._orders = orders

    async def get(self, caller: str, order_id: int) -> OrderDTO:
        """One of caller's orders; another caller's is OrderNotFoundError,
        the same as a missing one, so ids can't be probed."""
        row = await self._orders.find_by_id(caller, order_id)
        if row is None:
            raise OrderNotFoundError(order_id)
        return OrderDTO(id=row.id, status=row.status)

    async def create(self, caller: str, idempotency_key: str, req: CreateOrder) -> OrderDTO:
        """Create an order once per caller and idempotency key. A retry gets the stored
        order as it is now; the key with another request is IdempotencyKeyReusedError."""
        try:
            row = await self._orders.create(
                caller, idempotency_key, req.fingerprint(), req.customer_id
            )
        except IdempotencyConflictError as e:
            raise IdempotencyKeyReusedError(idempotency_key) from e
        return OrderDTO(id=row.id, status=row.status)

    async def list(self, caller: str, limit: int, after: int) -> OrderPage:
        """One page of orders. The bounds are checked here, not only in
        the router, so no caller can ask the repository for the whole table."""
        if not 1 <= limit <= MAX_PAGE_SIZE or not 0 <= after <= MAX_ORDER_ID:
            raise InvalidPageError
        rows = await self._orders.list_with_items(caller, limit, after)
        items = [
            OrderListItem(
                id=o.id,
                status=o.status,
                items=[ItemDTO(sku=i.sku, quantity=i.quantity) for i in o.items],
            )
            for o in rows
        ]
        return OrderPage(items=items, next_after=rows[-1].id if len(rows) == limit else None)

    async def get_any(self, order_id: int) -> OrderDTO:
        """Any caller's order, for support staff. Not owner-scoped, so its route
        requires the admin role."""
        row = await self._orders.find_any_by_id(order_id)
        if row is None:
            raise OrderNotFoundError(order_id)
        return OrderDTO(id=row.id, status=row.status)

    async def get_in_region(self, regions: list[str], order_id: int) -> OrderDTO:
        """An order of a region the agent covers, or of a sub-region of one.
        A caller without regions sees nothing; an order out of scope is
        OrderNotFoundError, like a missing one."""
        if not regions:
            raise OrderNotFoundError(order_id)
        row = await self._orders.find_in_region(regions, order_id)
        if row is None:
            raise OrderNotFoundError(order_id)
        return OrderDTO(id=row.id, status=row.status)
