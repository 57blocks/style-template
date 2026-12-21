package runtime

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

var requestSeq atomic.Int64

// TestBadCreateOrderEndpoint runs the endpoint contract against a handler that
// never reads Idempotency-Key and makes up a key per request: the repository
// is idempotent, but the endpoint is not. BE-010 must catch it.
func TestBadCreateOrderEndpoint(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	repo := repository.NewOrderRepository(db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/orders", func(c *gin.Context) {
		o, err := repo.Create(c.Request.Context(), c.GetHeader("X-User-Id"), fmt.Sprintf("generated-%d", requestSeq.Add(1)), "fingerprint", 1)
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		c.JSON(http.StatusCreated, gin.H{"id": o.ID, "status": o.Status})
	})
	ordertest.AssertIdempotentEndpoint(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		storedCount(db))
}

// storedCount counts the orders stored for an idempotency key.
func storedCount(db *sql.DB) func(string) int {
	return func(key string) int {
		var n int
		_ = db.QueryRowContext(context.Background(), `SELECT count(*) FROM orders WHERE idempotency_key = $1`, key).Scan(&n)
		return n
	}
}
