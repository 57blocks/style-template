package runtime

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// TestBadCreateOrderEndpointGlobalKeys runs the endpoint contract against the
// golden service called with one scope for everybody: keys are global. It
// passes every other check; Bob reusing Alice's key gets her order (or a 422
// that reveals her key exists). BE-013 must catch it.
func TestBadCreateOrderEndpointGlobalKeys(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	svc := service.NewOrderService(repository.NewOrderRepository(db))
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/orders", func(c *gin.Context) {
		key := c.GetHeader("Idempotency-Key")
		var req service.CreateOrder
		if c.GetHeader("X-User-Id") == "" || key == "" || c.ShouldBindJSON(&req) != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		dto, err := svc.Create(c.Request.Context(), "global", key, req)
		switch {
		case errors.Is(err, service.ErrIdempotencyConflict):
			c.Status(http.StatusUnprocessableEntity)
		case err != nil:
			log.Error("create", "err", err)
			c.Status(http.StatusInternalServerError)
		default:
			c.JSON(http.StatusCreated, dto)
		}
	})
	ordertest.AssertIdempotentEndpoint(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		storedCount(db))
}
