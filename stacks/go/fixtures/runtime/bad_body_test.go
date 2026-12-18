package runtime

import (
	"net/http"
	"os"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// TestBadCreateOrderEndpointIgnoresBody runs the endpoint contract against an
// endpoint that keys on Idempotency-Key alone (INSERT ... ON CONFLICT, no
// fingerprint): concurrent-safe, but a reused key with a different body
// silently returns the first order. BE-012 must catch it.
func TestBadCreateOrderEndpointIgnoresBody(t *testing.T) {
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
		ctx := c.Request.Context()
		var id int64
		err := db.QueryRowContext(ctx, `INSERT INTO orders (status, customer_id, idempotency_scope, idempotency_key) VALUES ('new', $1, $2, $3)
			ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id`, req.CustomerID, c.GetHeader("X-User-Id"), key).Scan(&id)
		if err != nil {
			err = db.QueryRowContext(ctx, `SELECT id FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2`, c.GetHeader("X-User-Id"), key).Scan(&id)
		}
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		c.JSON(http.StatusCreated, gin.H{"id": id})
	})
	ordertest.AssertIdempotentEndpoint(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		storedCount(db))
}
