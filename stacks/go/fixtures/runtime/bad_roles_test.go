package runtime

import (
	"context"
	"io"
	"log/slog"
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

// TestBadAdminRouteWithoutRole registers the admin route behind the auth
// middleware but forgets RequireRole: any signed-in caller reads anyone's
// order. BE-019 must catch it.
func TestBadAdminRouteWithoutRole(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	h := orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), slog.New(slog.NewTextHandler(io.Discard, nil)))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	authed := router.Group("/", orderhttp.RequireCaller())
	authed.GET("/orders/:id", h.Get)
	authed.POST("/orders", h.Create)
	authed.GET("/orders", h.List)
	authed.GET("/admin/orders/:id", h.AdminGet)
	var routes []ordertest.Route
	for _, r := range router.Routes() {
		routes = append(routes, ordertest.Route{Method: r.Method, Path: r.Path})
	}
	ordertest.AssertRoleCoverage(t, "../../../../contracts/api/openapi.yaml", routes, func(method, path string, roles []string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), method, path, nil)
		req.Header.Set("X-User-Id", "carol")
		req.Header.Set("X-User-Roles", strings.Join(roles, ","))
		router.ServeHTTP(rec, req)
		return rec.Code
	})
}
