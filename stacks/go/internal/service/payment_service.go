package service

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"example.com/styletemplate/internal/repository"
)

// Errors of recording a payment; handlers map them to 400, 404 and 409.
var (
	ErrInvalidPayment  = errors.New("invalid payment")
	ErrPaymentConflict = errors.New("payment reference already recorded with another order or amount")
)

var paymentRef = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// RecordPayment is the recordPayment request body.
type RecordPayment struct {
	PaymentRef string `json:"paymentRef"`
	OrderID    int64  `json:"orderId"`
	Amount     int64  `json:"amount"`
}

// PaymentDTO is a payment as the API returns it.
type PaymentDTO struct {
	ID         int64  `json:"id"`
	PaymentRef string `json:"paymentRef"`
	OrderID    int64  `json:"orderId"`
	Amount     int64  `json:"amount"`
}

// PaymentStore is the repository the payment service needs.
type PaymentStore interface {
	Record(ctx context.Context, p repository.Payment) (repository.Payment, bool, error)
}

// PaymentService records payments reported by the payment processor.
type PaymentService struct {
	payments PaymentStore
}

// NewPaymentService wires the service.
func NewPaymentService(payments PaymentStore) *PaymentService {
	return &PaymentService{payments: payments}
}

// Record stores a payment once per paymentRef, its natural key (BE-023): a
// repeat of the same report returns the same payment, the same ref with
// another order or amount is ErrPaymentConflict. It reports whether this call
// created the payment.
func (s *PaymentService) Record(ctx context.Context, req RecordPayment) (PaymentDTO, bool, error) {
	if !paymentRef.MatchString(req.PaymentRef) || req.OrderID <= 0 || req.Amount <= 0 {
		return PaymentDTO{}, false, ErrInvalidPayment
	}
	p, created, err := s.payments.Record(ctx, repository.Payment{PaymentRef: req.PaymentRef, OrderID: req.OrderID, Amount: req.Amount})
	switch {
	case errors.Is(err, repository.ErrOrderMissing):
		return PaymentDTO{}, false, ErrNotFound
	case err != nil:
		return PaymentDTO{}, false, fmt.Errorf("record payment: %w", err)
	case p.OrderID != req.OrderID || p.Amount != req.Amount:
		return PaymentDTO{}, false, ErrPaymentConflict
	}
	return PaymentDTO{ID: p.ID, PaymentRef: p.PaymentRef, OrderID: p.OrderID, Amount: p.Amount}, created, nil
}
