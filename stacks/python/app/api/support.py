"""Support endpoints: the support role, and only the agent's own region (BE-019, BE-020)."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException

from app.api.auth import ROLE_SUPPORT, Regions, require_caller, require_role
from app.dependencies import get_order_service
from app.services.order_service import OrderDTO, OrderNotFoundError, OrderService

router = APIRouter(
    prefix="/support",
    dependencies=[Depends(require_caller), Depends(require_role(ROLE_SUPPORT))],
)


@router.get("/orders/{order_id}")
async def support_get_order(
    order_id: int, regions: Regions, service: Annotated[OrderService, Depends(get_order_service)]
) -> OrderDTO:
    """An order in the caller's scope; out of scope is 404, like a missing one."""
    try:
        return await service.get_in_region(regions, order_id)
    except OrderNotFoundError:
        raise HTTPException(status_code=404, detail="order not found") from None
