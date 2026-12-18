package runtime

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

var errMismatch = errors.New("fingerprint mismatch")

// createCheckThenInsert looks the key up and inserts when it's missing. It
// compares fingerprints and scopes keys to the caller, so it passes BE-012 and
// BE-013, and one request at a time it is
// idempotent, so it passes BE-009 and BE-010; retries racing each other both
// miss the lookup and the loser hits the unique index. BE-011 must catch it.
// The sleep stands in for the latency between the two statements in production.
func createCheckThenInsert(ctx context.Context, db *sql.DB, caller, key string, req service.CreateOrder) (int64, error) {
	var id int64
	var fp sql.NullString
	err := db.QueryRowContext(ctx, `SELECT id, idempotency_fingerprint FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2`, caller, key).Scan(&id, &fp)
	if err == nil {
		if fp.String != req.Fingerprint() {
			return 0, errMismatch
		}
		return id, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	time.Sleep(50 * time.Millisecond)
	err = db.QueryRowContext(ctx, `INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key, idempotency_fingerprint) VALUES ('new', $1, $2, $3, $4) RETURNING id`,
		req.CustomerID, caller, key, req.Fingerprint()).Scan(&id)
	return id, err
}

func TestBadCreateOrderEndpointCheckThenInsert(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/orders", func(c *gin.Context) {
		key := c.GetHeader("Idempotency-Key")
		var req service.CreateOrder
		if key == "" || c.ShouldBindJSON(&req) != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		id, err := createCheckThenInsert(c.Request.Context(), db, c.GetHeader("X-User-Id"), key, req)
		switch {
		case errors.Is(err, errMismatch):
			c.Status(http.StatusUnprocessableEntity)
		case err != nil:
			c.Status(http.StatusInternalServerError)
		default:
			c.JSON(http.StatusCreated, gin.H{"id": id})
		}
	})
	ordertest.AssertIdempotentEndpoint(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		storedCount(db))
}
