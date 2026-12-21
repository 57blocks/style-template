// Package http is the transport layer: it depends on services only.
package http

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/service"
)

// OrderGetter is the service method the handler needs.
type OrderGetter interface {
	Get(ctx context.Context, caller string, id int64) (service.OrderDTO, error)
	GetAny(ctx context.Context, id int64) (service.OrderDTO, error)
	GetInRegion(ctx context.Context, regions []string, id int64) (service.OrderDTO, error)
}

// OrderUseCases are the service methods the handler needs.
type OrderUseCases interface {
	OrderGetter
	Create(ctx context.Context, caller, idempotencyKey string, req service.CreateOrder) (service.OrderDTO, error)
	List(ctx context.Context, caller string, p service.Page) (service.OrderPage, error)
}

// IdempotencyKeyHeader is the request header that makes a write retryable.
const IdempotencyKeyHeader = "Idempotency-Key"

// CallerHeader stands in for the authenticated caller; a real service puts
// its auth middleware here. Idempotency keys and orders belong to it.
const CallerHeader = "X-User-Id"

// RolesHeader carries the caller's roles, comma-separated (stand-in, like CallerHeader).
const RolesHeader = "X-User-Roles"

// RegionHeader carries the regions the caller covers, comma-separated (stand-in, like CallerHeader).
const RegionHeader = "X-User-Region"

// RoleAdmin may read any caller's orders.
const RoleAdmin = "admin"

// RoleSupport may read the orders of the regions they cover.
const RoleSupport = "support"

const (
	callerKey = "caller"
	rolesKey  = "roles"
	regionKey = "region"
)

// RequireCaller is the auth middleware: every route registered behind it
// refuses an anonymous request with 401 before any handler runs. Register
// puts every route behind it; a public route is the exception, listed in the
// spec with security: [] and a reason.
func RequireCaller() gin.HandlerFunc {
	return func(c *gin.Context) {
		caller := c.GetHeader(CallerHeader)
		if caller == "" {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthenticated"})
			return
		}
		c.Set(callerKey, caller)
		c.Set(rolesKey, splitList(c.GetHeader(RolesHeader)))
		c.Set(regionKey, splitList(c.GetHeader(RegionHeader)))
		c.Next()
	}
}

// RequireRole refuses an authenticated caller without role with 403.
// It goes after RequireCaller; the spec lists the role in the route's x-roles.
func RequireRole(role string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !slices.Contains(c.GetStringSlice(rolesKey), role) {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden"})
			return
		}
		c.Next()
	}
}

// Regions are the regions the caller covers, as RequireCaller stored them (none if absent).
func Regions(c *gin.Context) []string { return c.GetStringSlice(regionKey) }

// splitList parses a comma-separated header, dropping blanks.
func splitList(v string) []string {
	var out []string
	for _, x := range strings.Split(v, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

// Caller is the authenticated caller RequireCaller stored on the request.
func Caller(c *gin.Context) string { return c.GetString(callerKey) }

// invalidOrderPage is listOrders' fixed answer to a page out of bounds.
var invalidOrderPage = fmt.Sprintf("limit must be between 1 and %d, after must be >= 0", service.MaxPageSize)

// OrderHandler serves /orders.
type OrderHandler struct {
	orders OrderUseCases
	log    *slog.Logger
}

// NewOrderHandler wires the handler.
func NewOrderHandler(orders OrderUseCases, log *slog.Logger) *OrderHandler {
	return &OrderHandler{orders: orders, log: log}
}

// Get handles GET /orders/:id. Errors are logged in full and answered with a
// fixed public message.
func (h *OrderHandler) Get(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid order id"})
		return
	}
	dto, err := h.orders.Get(c.Request.Context(), Caller(c), id)
	if errors.Is(err, service.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	if err != nil {
		h.log.ErrorContext(c.Request.Context(), "get order failed", "order_id", id, "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	c.JSON(http.StatusOK, dto)
}

// Create handles POST /orders. The Idempotency-Key header is required and is
// passed through to the repository, so a retried request returns the order
// the first one created; the same key with another body is 422. Keys belong
// to the caller.
func (h *OrderHandler) Create(c *gin.Context) {
	caller := Caller(c)
	key := c.GetHeader(IdempotencyKeyHeader)
	if key == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Idempotency-Key header is required"})
		return
	}
	var req service.CreateOrder
	if err := c.ShouldBindJSON(&req); err != nil || req.CustomerID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "body must be {\"customerId\": <positive integer>}"})
		return
	}
	dto, err := h.orders.Create(c.Request.Context(), caller, key, req)
	if errors.Is(err, service.ErrIdempotencyConflict) {
		c.JSON(http.StatusUnprocessableEntity, gin.H{"error": "Idempotency-Key was already used with a different request"})
		return
	}
	if err != nil {
		h.log.ErrorContext(c.Request.Context(), "create order failed", "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	c.JSON(http.StatusCreated, dto)
}

// List handles GET /orders?limit=&after=: limit defaults to
// service.DefaultPageSize and may not exceed service.MaxPageSize; after is the
// previous page's nextAfter.
func (h *OrderHandler) List(c *gin.Context) {
	page := service.Page{Limit: service.DefaultPageSize}
	var err error
	if v := c.Query("limit"); v != "" {
		if page.Limit, err = strconv.Atoi(v); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "limit must be an integer"})
			return
		}
	}
	if v := c.Query("after"); v != "" {
		if page.After, err = strconv.ParseInt(v, 10, 64); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "after must be an integer"})
			return
		}
	}
	result, err := h.orders.List(c.Request.Context(), Caller(c), page)
	if errors.Is(err, service.ErrInvalidPage) {
		c.JSON(http.StatusBadRequest, gin.H{"error": invalidOrderPage})
		return
	}
	if err != nil {
		h.log.ErrorContext(c.Request.Context(), "list orders failed", "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	c.JSON(http.StatusOK, result)
}

// AdminGet handles GET /admin/orders/:id: any caller's order, admin only.
func (h *OrderHandler) AdminGet(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid order id"})
		return
	}
	dto, err := h.orders.GetAny(c.Request.Context(), id)
	if errors.Is(err, service.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	if err != nil {
		h.log.ErrorContext(c.Request.Context(), "admin get order failed", "order_id", id, "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	c.JSON(http.StatusOK, dto)
}

// SupportGet handles GET /support/orders/:id: an order of the caller's region.
func (h *OrderHandler) SupportGet(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid order id"})
		return
	}
	dto, err := h.orders.GetInRegion(c.Request.Context(), Regions(c), id)
	if errors.Is(err, service.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	if err != nil {
		h.log.ErrorContext(c.Request.Context(), "support get order failed", "order_id", id, "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	c.JSON(http.StatusOK, dto)
}

// routes registers the order routes on a group behind RequireCaller (see Register).
func (h *OrderHandler) routes(authed gin.IRouter) {
	authed.GET("/orders/:id", h.Get)
	authed.POST("/orders", h.Create)
	authed.GET("/orders", h.List)
	admin := authed.Group("/admin", RequireRole(RoleAdmin))
	admin.GET("/orders/:id", h.AdminGet)
	support := authed.Group("/support", RequireRole(RoleSupport))
	support.GET("/orders/:id", h.SupportGet)
}
