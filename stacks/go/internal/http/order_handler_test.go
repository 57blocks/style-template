package http_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

func TestCreateOrderEndpointIdempotent(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(repository.NewRegionRepository(db)), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))

	ordertest.AssertIdempotentEndpoint(t, "createOrder",
		func(caller, key string, variant int) ordertest.Response {
			return ordertest.ServeJSON(router, "/orders", caller, key, ordertest.Body(variant))
		},
		func(key string) int {
			var n int
			if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM orders WHERE idempotency_key = $1`, key).Scan(&n); err != nil {
				t.Fatalf("count: %v", err)
			}
			return n
		})
}

func TestListOrdersEndpointPaging(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(repository.NewRegionRepository(db)), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))

	ordertest.AssertPageBounds(t, "listOrders", service.MaxPageSize, service.DefaultPageSize,
		func(n int) { ordertest.SeedOrders(t, db, n) },
		func(query string) ordertest.PageResponse {
			return ordertest.GetPage(router, "/orders", ordertest.Alice, query)
		})
}

// newRouter builds the router exactly as the service does.
func newRouter(t *testing.T) (*gin.Engine, *sql.DB) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(repository.NewRegionRepository(db)), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	return router, db
}

func TestRouteCoverage(t *testing.T) {
	router, _ := newRouter(t)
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

func TestOrdersOwnerScoped(t *testing.T) {
	router, db := newRouter(t)
	ordertest.Reset(t, db)
	keys := 0
	create := func(caller string) string {
		keys++
		return ordertest.ServeJSON(router, "/orders", caller, fmt.Sprintf("owner-key-%d", keys), ordertest.Body(0)).ID
	}
	ordertest.AssertOwnerScoped(t, "getOrder", create, func(caller, id string) (int, bool) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/orders/"+id, nil)
		req.Header.Set(orderhttp.CallerHeader, caller)
		router.ServeHTTP(rec, req)
		return rec.Code, rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"id":`+id+`,`)
	})
	ordertest.AssertOwnerScoped(t, "listOrders", create, func(caller, id string) (int, bool) {
		page := ordertest.GetPage(router, "/orders", caller, "limit=100")
		return page.Status, slices.Contains(page.Keys, id)
	})
}

func TestRoleCoverage(t *testing.T) {
	router, _ := newRouter(t)
	var routes []ordertest.Route
	for _, r := range router.Routes() {
		routes = append(routes, ordertest.Route{Method: r.Method, Path: r.Path})
	}
	ordertest.AssertRoleCoverage(t, "../../../../contracts/api/openapi.yaml", routes, func(method, path string, roles []string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), method, path, nil)
		req.Header.Set(orderhttp.CallerHeader, "carol")
		req.Header.Set(orderhttp.RolesHeader, strings.Join(roles, ","))
		router.ServeHTTP(rec, req)
		return rec.Code
	})
}

// supportProbe asks GET /support/orders/{id} as a support agent covering scopes (none = no header).
func supportProbe(router http.Handler) func(scopes []string, id string) (int, bool) {
	return func(scopes []string, id string) (int, bool) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/support/orders/"+id, nil)
		req.Header.Set(orderhttp.CallerHeader, "sam")
		req.Header.Set(orderhttp.RolesHeader, orderhttp.RoleSupport)
		if len(scopes) > 0 {
			req.Header.Set(orderhttp.RegionHeader, strings.Join(scopes, ","))
		}
		router.ServeHTTP(rec, req)
		return rec.Code, rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"id":`+id+`,`)
	}
}

// createInRegion stores one of Alice's orders and assigns it to region, as fulfilment would.
func createInRegion(t *testing.T, db *sql.DB) func(region string) string {
	n := 0
	return func(region string) string {
		n++
		ctx := context.Background()
		id, err := repository.NewOrderRepository(db).Create(ctx, ordertest.Alice, fmt.Sprintf("region-key-%d", n), "fingerprint", 1)
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		if _, err := db.ExecContext(ctx, `UPDATE orders SET region = $1 WHERE id = $2`, region, id); err != nil {
			t.Fatalf("set region: %v", err)
		}
		return strconv.FormatInt(id, 10)
	}
}

func TestSupportOrdersRowScoped(t *testing.T) {
	router, db := newRouter(t)
	ordertest.Reset(t, db)
	ordertest.AssertRowScoped(t, "supportGetOrder", createInRegion(t, db), supportProbe(router))
}

// sendPayment posts a payment for orderID as the payment processor; variant 1 changes the amount.
func sendPayment(router http.Handler, orderID int64) func(ref string, variant int) ordertest.Sent {
	return func(ref string, variant int) ordertest.Sent {
		body := fmt.Sprintf(`{"paymentRef": %q, "orderId": %d, "amount": %d}`, ref, orderID, 100+variant)
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/payments", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(orderhttp.CallerHeader, "psp")
		req.Header.Set(orderhttp.RolesHeader, orderhttp.RolePaymentProcessor)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var out struct {
			ID int64 `json:"id"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out) //nolint:errcheck // STY-004: error responses have no id; the helper checks the status.
		id := ""
		if out.ID != 0 {
			id = strconv.FormatInt(out.ID, 10)
		}
		return ordertest.Sent{Status: rec.Code, ID: id}
	}
}

func TestRecordPaymentNaturalKey(t *testing.T) {
	router, db := newRouter(t)
	ordertest.Reset(t, db)
	orderID, err := strconv.ParseInt(createInRegion(t, db)("eu"), 10, 64)
	if err != nil {
		t.Fatalf("order id: %v", err)
	}
	ordertest.AssertNaturalKeyDedup(t, "recordPayment", sendPayment(router, orderID), func(ref string) int {
		var n int
		if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM payments WHERE payment_ref = $1`, ref).Scan(&n); err != nil {
			t.Fatalf("count: %v", err)
		}
		return n
	})
}
