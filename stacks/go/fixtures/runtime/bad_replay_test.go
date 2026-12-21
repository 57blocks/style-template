package runtime

import (
	"context"
	"errors"
	"net/http"
	"os"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// TestBadCreateOrderEndpointReplaysNew runs the replay check against an
// endpoint that is idempotent in every other way but answers with status "new"
// instead of the stored one, so a retry hides what the order became since.
// BE-010 must catch it.
func TestBadCreateOrderEndpointReplaysNew(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	orders := service.NewOrderService(repository.NewOrderRepository(db))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/orders", func(c *gin.Context) {
		key := c.GetHeader("Idempotency-Key")
		var req service.CreateOrder
		if key == "" || c.ShouldBindJSON(&req) != nil || req.CustomerID <= 0 {
			c.Status(http.StatusBadRequest)
			return
		}
		dto, err := orders.Create(c.Request.Context(), c.GetHeader("X-User-Id"), key, req)
		switch {
		case errors.Is(err, service.ErrIdempotencyConflict):
			c.Status(http.StatusUnprocessableEntity)
		case err != nil:
			c.Status(http.StatusInternalServerError)
		default:
			c.JSON(http.StatusCreated, gin.H{"id": dto.ID, "status": "new"})
		}
	})
	ordertest.AssertReplayReturnsStored(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		func(id, orderStatus string) {
			if _, err := db.ExecContext(context.Background(), `UPDATE orders SET status = $1 WHERE id = $2`, orderStatus, id); err != nil {
				t.Fatalf("set status: %v", err)
			}
		})
}
