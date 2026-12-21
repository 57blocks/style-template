package repository

import (
	"context"
	"errors"
	"fmt"
)

// Payment is a row of the payments table.
type Payment struct {
	ID         int64
	PaymentRef string
	OrderID    int64
	Amount     int64
}

// ErrOrderMissing means the payment names an order that doesn't exist (payments_order_id_fkey).
var ErrOrderMissing = errors.New("order missing")

// PaymentRepository records payments once per payment_ref.
type PaymentRepository struct {
	db DBTX
}

// NewPaymentRepository wires the repository.
func NewPaymentRepository(db DBTX) *PaymentRepository {
	return &PaymentRepository{db: db}
}

// Record inserts p unless its payment_ref is already recorded, in one
// statement that can't race (ON CONFLICT on the unique payment_ref), and
// returns the stored payment and whether this call created it. When the ref
// exists, the stored row is returned as it is: the caller compares it.
func (r *PaymentRepository) Record(ctx context.Context, p Payment) (Payment, bool, error) {
	err := r.db.QueryRowContext(ctx,
		`INSERT INTO payments (payment_ref, order_id, amount) VALUES ($1, $2, $3)
		 ON CONFLICT (payment_ref) DO NOTHING RETURNING id`,
		p.PaymentRef, p.OrderID, p.Amount).Scan(&p.ID)
	switch {
	case isForeignKeyViolation(err):
		return Payment{}, false, ErrOrderMissing
	case err == nil:
		return p, true, nil
	case !isNoRows(err):
		return Payment{}, false, fmt.Errorf("record payment: %w", err)
	}
	var stored Payment
	err = r.db.QueryRowContext(ctx,
		`SELECT id, payment_ref, order_id, amount FROM payments WHERE payment_ref = $1`, p.PaymentRef).
		Scan(&stored.ID, &stored.PaymentRef, &stored.OrderID, &stored.Amount)
	if err != nil {
		return Payment{}, false, fmt.Errorf("find payment %s: %w", p.PaymentRef, err)
	}
	return stored, false, nil
}
