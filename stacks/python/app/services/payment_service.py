"""Records payments the payment processor reports, once per paymentRef."""

from pydantic import BaseModel, ConfigDict, Field

from app.repositories.payment_repository import OrderMissingError, PaymentRepository


class PaymentOrderNotFoundError(Exception):
    """The payment names an order that doesn't exist."""


class PaymentConflictError(Exception):
    """The paymentRef was already recorded with another order or amount."""


class RecordPayment(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    payment_ref: str = Field(alias="paymentRef", pattern=r"^[A-Za-z0-9_-]{1,64}$")
    order_id: int = Field(alias="orderId", gt=0)
    amount: int = Field(gt=0)


class PaymentDTO(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)

    id: int
    payment_ref: str = Field(alias="paymentRef")
    order_id: int = Field(alias="orderId")
    amount: int


class PaymentService:
    def __init__(self, payments: PaymentRepository) -> None:
        self._payments = payments

    async def record(self, req: RecordPayment) -> tuple[PaymentDTO, bool]:
        """Store the payment once per paymentRef, its natural key: a repeat of the same
        report returns the same payment; the ref with another order or amount is
        PaymentConflictError. Returns the payment and whether this call created it."""
        try:
            stored, created = await self._payments.record(req.payment_ref, req.order_id, req.amount)
        except OrderMissingError as e:
            raise PaymentOrderNotFoundError from e
        if (stored.order_id, stored.amount) != (req.order_id, req.amount):
            raise PaymentConflictError
        dto = PaymentDTO(
            id=stored.id,
            payment_ref=stored.payment_ref,
            order_id=stored.order_id,
            amount=stored.amount,
        )
        return dto, created
