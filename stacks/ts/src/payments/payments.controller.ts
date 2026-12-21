// POST /payments: the payment processor reports a payment.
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
import {
  InvalidPaymentError,
  PaymentConflictError,
  type PaymentDto,
  PaymentOrderNotFoundError,
  PaymentsService,
  type RecordPayment,
} from "./payments.service.js";

export const ROLE_PAYMENT_PROCESSOR = "payment-processor";

@Controller("payments")
@Roles(ROLE_PAYMENT_PROCESSOR)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // 201 recorded, 200 the same report again, 404 no such order, 409 the ref
  // recorded with another order or amount.
  @Post()
  async record(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ): Promise<PaymentDto> {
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
  const fields = (body ?? {}) as Partial<Record<keyof RecordPayment, unknown>>;
  const { paymentRef, orderId, amount } = fields;
  if (
    typeof paymentRef !== "string" ||
    typeof orderId !== "number" ||
    typeof amount !== "number"
  )
    throw new InvalidPaymentError();
  return { paymentRef, orderId, amount };
}
