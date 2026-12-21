"""POST /payments: the payment processor reports a payment, deduplicated on paymentRef."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status

from app.api.auth import require_caller, require_role
from app.dependencies import get_payment_service
from app.services.payment_service import (
    PaymentConflictError,
    PaymentDTO,
    PaymentOrderNotFoundError,
    PaymentService,
    RecordPayment,
)

ROLE_PAYMENT_PROCESSOR = "payment-processor"

router = APIRouter(
    prefix="/payments",
    dependencies=[Depends(require_caller), Depends(require_role(ROLE_PAYMENT_PROCESSOR))],
)


@router.post("")
async def record_payment(
    req: RecordPayment,
    response: Response,
    service: Annotated[PaymentService, Depends(get_payment_service)],
) -> PaymentDTO:
    """201 recorded, 200 the same report again, 404 no such order, 409 the
    ref recorded with another order or amount."""
    try:
        dto, created = await service.record(req)
    except PaymentOrderNotFoundError:
        raise HTTPException(status_code=404, detail="order not found") from None
    except PaymentConflictError:
        raise HTTPException(
            status_code=409, detail="paymentRef already recorded with another order or amount"
        ) from None
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return dto
