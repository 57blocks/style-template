package runtime

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// TestBadRoutesWithoutAuth registers the golden handlers without the auth
// middleware, plus an endpoint nobody documented: anonymous requests get
// through, and /admin/stats is unaudited. BE-017 must catch both.
func TestBadRoutesWithoutAuth(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	h := orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), slog.New(slog.NewTextHandler(io.Discard, nil)))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/orders/:id", h.Get)
	router.POST("/orders", h.Create)
	router.GET("/orders", h.List)
	router.GET("/admin/stats", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"orders": 42}) })
	var routes []ordertest.Route
	for _, r := range router.Routes() {
		routes = append(routes, ordertest.Route{Method: r.Method, Path: r.Path})
	}
	ordertest.AssertRouteCoverage(t, "../../../../contracts/api/openapi.yaml", routes, func(method, path string) int {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), method, path, nil))
		return rec.Code
	})
}

// TestBadGetOrderIgnoresOwner looks orders up by id alone: any caller reads
// anyone's order. BE-018 must catch it.
func TestBadGetOrderIgnoresOwner(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	h := orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), slog.New(slog.NewTextHandler(io.Discard, nil)))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	authed := router.Group("/", orderhttp.RequireCaller())
	authed.POST("/orders", h.Create)
	authed.GET("/orders/:id", func(c *gin.Context) {
		var id int64
		var status string
		err := db.QueryRowContext(c.Request.Context(), `SELECT id, status FROM orders WHERE id = $1`, c.Param("id")).Scan(&id, &status)
		if err != nil {
			c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"id": id, "status": status})
	})
	keys := 0
	ordertest.AssertOwnerScoped(t, "getOrder",
		func(caller string) string {
			keys++
			return ordertest.ServeJSON(router, "/orders", caller, fmt.Sprintf("owner-key-%d", keys), ordertest.Body(0)).ID
		},
		func(caller, id string) (int, bool) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/orders/"+id, nil)
			req.Header.Set("X-User-Id", caller)
			router.ServeHTTP(rec, req)
			return rec.Code, rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"id":`+id+`,`)
		})
}
