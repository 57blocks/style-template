// Records payments the payment processor reports, once per paymentRef.
import { Injectable } from "@nestjs/common";

import {
  OrderMissingError,
  type Payment,
  PaymentsRepository,
} from "./payments.repository.js";

export class InvalidPaymentError extends Error {}
export class PaymentOrderNotFoundError extends Error {}
// The paymentRef was already recorded with another order or amount.
export class PaymentConflictError extends Error {}

export interface RecordPayment {
  paymentRef: string;
  orderId: number;
  amount: number;
}

export interface PaymentDto {
  id: number;
  paymentRef: string;
  orderId: number;
  amount: number;
}

const PAYMENT_REF = /^[A-Za-z0-9_-]{1,64}$/;

function toDto(payment: Payment): PaymentDto {
  return {
    id: payment.id,
    paymentRef: payment.paymentRef,
    orderId: payment.orderId,
    amount: payment.amount,
  };
}

@Injectable()
export class PaymentsService {
  constructor(private readonly payments: PaymentsRepository) {}

  // Stores the payment once per paymentRef, its natural key: a repeat of the
  // same report returns the same payment; the ref with another order or
  // amount is a conflict. Reports whether this call created it.
  async record(
    req: RecordPayment,
  ): Promise<{ payment: PaymentDto; created: boolean }> {
    if (
      !PAYMENT_REF.test(req.paymentRef) ||
      !isPositiveInt(req.orderId) ||
      !isPositiveInt(req.amount)
    )
      throw new InvalidPaymentError();
    let result: { payment: Payment; created: boolean };
    try {
      result = await this.payments.record(req);
    } catch (err) {
      if (err instanceof OrderMissingError)
        throw new PaymentOrderNotFoundError();
      throw err;
    }
    if (
      result.payment.orderId !== req.orderId ||
      result.payment.amount !== req.amount
    )
      throw new PaymentConflictError();
    return { payment: toDto(result.payment), created: result.created };
  }
}

function isPositiveInt(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}
