"""Records payments once per payment_ref (BE-023)."""

from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession


class OrderMissingError(Exception):
    """The payment names an order that doesn't exist (payments_order_id_fkey)."""


@dataclass(frozen=True)
class Payment:
    id: int
    payment_ref: str
    order_id: int
    amount: int


class PaymentRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def record(self, payment_ref: str, order_id: int, amount: int) -> tuple[Payment, bool]:
        """Insert the payment unless its payment_ref is recorded, in one statement that
        can't race (ON CONFLICT on the unique payment_ref); return the stored payment and
        whether this call created it. An existing row is returned as it is: the caller
        compares it."""
        try:
            row = (
                await self._session.execute(
                    text(
                        "INSERT INTO payments (payment_ref, order_id, amount)"
                        " VALUES (:ref, :order_id, :amount)"
                        " ON CONFLICT (payment_ref) DO NOTHING RETURNING id"
                    ),
                    {"ref": payment_ref, "order_id": order_id, "amount": amount},
                )
            ).first()
        except IntegrityError as e:
            raise OrderMissingError(order_id) from e
        if row is not None:
            return Payment(row.id, payment_ref, order_id, amount), True
        stored = (
            await self._session.execute(
                text(
                    "SELECT id, payment_ref, order_id, amount FROM payments"
                    " WHERE payment_ref = :ref"
                ),
                {"ref": payment_ref},
            )
        ).one()
        return Payment(stored.id, stored.payment_ref, stored.order_id, stored.amount), False
