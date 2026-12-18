// POST /payments: the payment processor reports a payment (BE-019, BE-023).
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpStatus,
  NotFoundException,
  Post,
  Res,
} from "@nestjs/common";

import { Roles } from "../auth/caller.guard.js";
import type { Payment } from "./payments.repository.js";
import {
  InvalidPaymentError,
  PaymentConflictError,
  PaymentOrderNotFoundError,
  PaymentsService,
  type RecordPayment,
} from "./payments.service.js";

export const ROLE_PAYMENT_PROCESSOR = "payment-processor";

@Controller("payments")
@Roles(ROLE_PAYMENT_PROCESSOR)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // 201 recorded, 200 the same report again (BE-023), 404 no such order, 409
  // the ref recorded with another order or amount.
  @Post()
  async record(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ): Promise<Payment> {
    try {
      const { payment, created } = await this.payments.record(
        parseRecordPayment(body),
      );
      res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
      return payment;
    } catch (err) {
      if (err instanceof InvalidPaymentError)
        throw new BadRequestException("invalid paymentRef, orderId or amount");
      if (err instanceof PaymentOrderNotFoundError)
        throw new NotFoundException("order not found");
      if (err instanceof PaymentConflictError)
        throw new ConflictException(
          "paymentRef already recorded with another order or amount",
        );
      throw err;
    }
  }
}

function parseRecordPayment(body: unknown): RecordPayment {
  const b = (body ?? {}) as Partial<Record<keyof RecordPayment, unknown>>;
  if (
    typeof b.paymentRef !== "string" ||
    typeof b.orderId !== "number" ||
    typeof b.amount !== "number"
  )
    throw new InvalidPaymentError();
  return { paymentRef: b.paymentRef, orderId: b.orderId, amount: b.amount };
}
