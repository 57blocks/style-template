package http

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/service"
)

// RolePaymentProcessor is the payment processor's service account.
const RolePaymentProcessor = "payment-processor"

// PaymentUseCases are the service methods the payment handler needs.
type PaymentUseCases interface {
	Record(ctx context.Context, req service.RecordPayment) (service.PaymentDTO, bool, error)
}

// PaymentHandler serves /payments.
type PaymentHandler struct {
	payments PaymentUseCases
	log      *slog.Logger
}

// NewPaymentHandler wires the handler.
func NewPaymentHandler(payments PaymentUseCases, log *slog.Logger) *PaymentHandler {
	return &PaymentHandler{payments: payments, log: log}
}

// Record handles POST /payments: 201 recorded, 200 the same report again
// (BE-023), 404 no such order, 409 the ref recorded with another order or amount.
func (h *PaymentHandler) Record(c *gin.Context) {
	var req service.RecordPayment
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": `body must be {"paymentRef": "...", "orderId": <id>, "amount": <positive integer>}`})
		return
	}
	dto, created, err := h.payments.Record(c.Request.Context(), req)
	switch {
	case errors.Is(err, service.ErrInvalidPayment):
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid paymentRef, orderId or amount"})
	case errors.Is(err, service.ErrNotFound):
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
	case errors.Is(err, service.ErrPaymentConflict):
		c.JSON(http.StatusConflict, gin.H{"error": "paymentRef already recorded with another order or amount"})
	case err != nil:
		h.log.ErrorContext(c.Request.Context(), "record payment failed", "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
	case created:
		c.JSON(http.StatusCreated, dto)
	default:
		c.JSON(http.StatusOK, dto)
	}
}
