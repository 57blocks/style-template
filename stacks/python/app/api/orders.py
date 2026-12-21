"""Order endpoints: the transport layer, which depends on services only."""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status

from app.api.auth import Caller, require_caller
from app.dependencies import get_order_service
from app.services.order_service import (
    MAX_ORDER_ID,
    CreateOrder,
    IdempotencyKeyReusedError,
    OrderDTO,
    OrderNotFoundError,
    OrderPage,
    OrderService,
)
from app.services.paging import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, InvalidPageError

log = logging.getLogger(__name__)
# Every route on this router needs a caller.
router = APIRouter(prefix="/orders", dependencies=[Depends(require_caller)])


@router.get("/{order_id}")
async def get_order(
    order_id: int, caller: Caller, service: Annotated[OrderService, Depends(get_order_service)]
) -> OrderDTO:
    try:
        return await service.get(caller, order_id)
    except OrderNotFoundError:
        # A fixed public message; the exception text stays in the logs.
        raise HTTPException(status_code=404, detail="order not found") from None


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_order(
    req: CreateOrder,
    caller: Caller,
    service: Annotated[OrderService, Depends(get_order_service)],
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> OrderDTO:
    """The Idempotency-Key header is required and passed through to the
    repository, so a retried request returns the first order; the same key with
    another body is 422. Keys belong to the caller."""
    if not idempotency_key:
        raise HTTPException(status_code=400, detail="Idempotency-Key header is required")
    try:
        return await service.create(caller, idempotency_key, req)
    except IdempotencyKeyReusedError:
        raise HTTPException(
            status_code=422, detail="Idempotency-Key was already used with a different request"
        ) from None


@router.get("")
async def list_orders(
    caller: Caller,
    service: Annotated[OrderService, Depends(get_order_service)],
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = DEFAULT_PAGE_SIZE,
    after: Annotated[int, Query(ge=0, le=MAX_ORDER_ID)] = 0,
) -> OrderPage:
    """GET /orders?limit=&after=. Out-of-range values are rejected by
    FastAPI's validation (422) before the service checks them again."""
    try:
        return await service.list(caller, limit, after)
    except InvalidPageError:
        raise HTTPException(status_code=400, detail="limit or after out of range") from None
