package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository/ordertest"
)

// TestBadPaymentsDuplicateIsConflict records a payment with a plain INSERT and
// answers a duplicate payment_ref with 409: the processor's retry of a payment
// that was recorded is told it failed. BE-023 must catch it.
func TestBadPaymentsDuplicateIsConflict(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	var orderID int64
	if err := db.QueryRowContext(context.Background(), `INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id`).Scan(&orderID); err != nil {
		t.Fatalf("order: %v", err)
	}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/payments", orderhttp.RequireCaller(), orderhttp.RequireRole(orderhttp.RolePaymentProcessor), func(c *gin.Context) {
		var req struct {
			PaymentRef string `json:"paymentRef"`
			OrderID    int64  `json:"orderId"`
			Amount     int64  `json:"amount"`
		}
		if c.ShouldBindJSON(&req) != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		var id int64
		err := db.QueryRowContext(c.Request.Context(),
			`INSERT INTO payments (payment_ref, order_id, amount) VALUES ($1, $2, $3) RETURNING id`,
			req.PaymentRef, req.OrderID, req.Amount).Scan(&id)
		var pgErr *pgconn.PgError
		switch {
		case errors.As(err, &pgErr) && pgErr.Code == "23505":
			c.JSON(http.StatusConflict, gin.H{"error": "duplicate payment"})
		case err != nil:
			c.Status(http.StatusInternalServerError)
		default:
			c.JSON(http.StatusCreated, gin.H{"id": id})
		}
	})
	send := func(ref string, variant int) ordertest.Sent {
		body := fmt.Sprintf(`{"paymentRef": %q, "orderId": %d, "amount": %d}`, ref, orderID, 100+variant)
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/payments", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-User-Id", "psp")
		req.Header.Set("X-User-Roles", orderhttp.RolePaymentProcessor)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var out struct {
			ID int64 `json:"id"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		id := ""
		if out.ID != 0 {
			id = strconv.FormatInt(out.ID, 10)
		}
		return ordertest.Sent{Status: rec.Code, ID: id}
	}
	ordertest.AssertNaturalKeyDedup(t, "recordPayment", send, func(ref string) int {
		var n int
		if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM payments WHERE payment_ref = $1`, ref).Scan(&n); err != nil {
			t.Fatalf("count: %v", err)
		}
		return n
	})
}
