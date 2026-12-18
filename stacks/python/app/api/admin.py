"""Support endpoints: every route needs the admin role (BE-019)."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException

from app.api.auth import ROLE_ADMIN, require_caller, require_role
from app.dependencies import get_order_service
from app.services.order_service import OrderDTO, OrderNotFoundError, OrderService

router = APIRouter(
    prefix="/admin", dependencies=[Depends(require_caller), Depends(require_role(ROLE_ADMIN))]
)


@router.get("/orders/{order_id}")
async def admin_get_order(
    order_id: int, service: Annotated[OrderService, Depends(get_order_service)]
) -> OrderDTO:
    """Any caller's order."""
    try:
        return await service.get_any(order_id)
    except OrderNotFoundError:
        raise HTTPException(status_code=404, detail="order not found") from None
