// Records payments once per payment_ref.
import { Injectable } from "@nestjs/common";
import { Pool } from "pg";

import { isForeignKeyViolation } from "../platform/pg-errors.js";

export interface Payment {
  id: number;
  paymentRef: string;
  orderId: number;
  amount: number;
}

// The payment names an order that doesn't exist (payments_order_id_fkey).
export class OrderMissingError extends Error {}

const RECORD_SQL =
  "INSERT INTO payments (payment_ref, order_id, amount) VALUES ($1, $2, $3) ON CONFLICT (payment_ref) DO NOTHING RETURNING id";
const FIND_SQL =
  "SELECT id, payment_ref, order_id, amount FROM payments WHERE payment_ref = $1";

@Injectable()
export class PaymentsRepository {
  constructor(private readonly pool: Pool) {}

  // Inserts the payment unless its payment_ref is recorded, in one statement
  // that can't race (ON CONFLICT on the unique payment_ref); returns the stored
  // payment and whether this call created it. An existing row is returned as
  // it is: the caller compares it.
  async record(
    payment: Omit<Payment, "id">,
  ): Promise<{ payment: Payment; created: boolean }> {
    let rows: { id: string }[];
    try {
      ({ rows } = await this.pool.query<{ id: string }>(RECORD_SQL, [
        payment.paymentRef,
        payment.orderId,
        payment.amount,
      ]));
    } catch (err) {
      if (isForeignKeyViolation(err))
        throw new OrderMissingError(String(payment.orderId));
      throw err;
    }
    const inserted = rows[0];
    if (inserted !== undefined)
      return {
        payment: { ...payment, id: Number(inserted.id) },
        created: true,
      };
    const found = await this.pool.query<{
      id: string;
      payment_ref: string;
      order_id: string;
      amount: string;
    }>(FIND_SQL, [payment.paymentRef]);
    const stored = found.rows[0];
    if (stored === undefined)
      throw new Error(
        `payment ${payment.paymentRef} vanished after a conflict`,
      );
    return {
      payment: {
        id: Number(stored.id),
        paymentRef: stored.payment_ref,
        orderId: Number(stored.order_id),
        amount: Number(stored.amount),
      },
      created: false,
    };
  }
}
