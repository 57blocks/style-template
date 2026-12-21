package http

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/service"
)

// RoleRegionAdmin manages the regions below the ones they cover.
const RoleRegionAdmin = "region-admin"

// RoleRegionRootAdmin creates top-level regions, which no region admin covers.
const RoleRegionRootAdmin = "region-root-admin"

// RegionUseCases are the service methods the region handler needs.
type RegionUseCases interface {
	List(ctx context.Context, covered []string, q service.ListQuery) (service.RegionPage, error)
	Put(ctx context.Context, covered []string, code, parent string) (bool, error)
	Delete(ctx context.Context, covered []string, code string) error
	PutRoot(ctx context.Context, code string) (bool, error)
	DeleteRoot(ctx context.Context, code string) error
}

// invalidRegionPage is listRegions' fixed answer to parameters out of bounds.
var invalidRegionPage = fmt.Sprintf(
	"limit must be 1..%d, depth 0..%d and not with parent, q 1..%d characters, sort one of code, -code, parent, -parent, after a cursor from this sort",
	service.MaxPageSize, service.MaxRegionDepth, service.MaxSearchLength)

// RegionHandler serves /admin/regions.
type RegionHandler struct {
	regions RegionUseCases
	log     *slog.Logger
}

// NewRegionHandler wires the handler.
func NewRegionHandler(regions RegionUseCases, log *slog.Logger) *RegionHandler {
	return &RegionHandler{regions: regions, log: log}
}

// List handles GET /admin/regions?limit=&after=&parent=&depth=&sort=&q=: the
// caller's subtree, or the direct sub-regions of parent within it, or its
// regions down to depth levels, a page at a time; after is the previous
// page's nextAfter.
func (h *RegionHandler) List(c *gin.Context) {
	q, ok := listQuery(c)
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "limit and depth must be integers"})
		return
	}
	page, err := h.regions.List(c.Request.Context(), Regions(c), q)
	if errors.Is(err, service.ErrInvalidPage) {
		c.JSON(http.StatusBadRequest, gin.H{"error": invalidRegionPage})
		return
	}
	if err != nil {
		h.fail(c, "list regions", err)
		return
	}
	c.JSON(http.StatusOK, page)
}

// Put handles PUT /admin/regions/:code {"parent": "..."}: 201 created, 200
// moved or unchanged.
func (h *RegionHandler) Put(c *gin.Context) {
	var body struct {
		Parent string `json:"parent"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": `body must be {"parent": "<region>"}`})
		return
	}
	created, err := h.regions.Put(c.Request.Context(), Regions(c), c.Param("code"), body.Parent)
	if err != nil {
		h.fail(c, "put region", err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	c.JSON(status, service.RegionDTO{Code: c.Param("code"), Parent: &body.Parent})
}

// PutRoot handles PUT /admin/root-regions/:code: 201 created, 200 already a
// top-level region, 409 if it exists under a parent.
func (h *RegionHandler) PutRoot(c *gin.Context) {
	created, err := h.regions.PutRoot(c.Request.Context(), c.Param("code"))
	if err != nil {
		h.fail(c, "put root region", err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	c.JSON(status, service.RegionDTO{Code: c.Param("code")})
}

// DeleteRoot handles DELETE /admin/root-regions/:code: 204, then 404 on a
// repeat; 404 for a sub-region, 409 while it has sub-regions or orders.
func (h *RegionHandler) DeleteRoot(c *gin.Context) {
	if err := h.regions.DeleteRoot(c.Request.Context(), c.Param("code")); err != nil {
		h.fail(c, "delete root region", err)
		return
	}
	c.Status(http.StatusNoContent)
}

// Delete handles DELETE /admin/regions/:code: 204, then 404 on a repeat.
func (h *RegionHandler) Delete(c *gin.Context) {
	if err := h.regions.Delete(c.Request.Context(), Regions(c), c.Param("code")); err != nil {
		h.fail(c, "delete region", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (h *RegionHandler) fail(c *gin.Context, what string, err error) {
	switch {
	case errors.Is(err, service.ErrInvalidRegion):
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid region code or parent"})
	case errors.Is(err, service.ErrRegionNotFound):
		c.JSON(http.StatusNotFound, gin.H{"error": "region not found"})
	case errors.Is(err, service.ErrRegionConflict):
		c.JSON(http.StatusConflict, gin.H{"error": "the region tree doesn't allow this change"})
	default:
		h.log.ErrorContext(c.Request.Context(), what+" failed", "err", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
	}
}

// Register registers every route behind RequireCaller.
func Register(r gin.IRouter, orders *OrderHandler, regions *RegionHandler, payments *PaymentHandler) {
	authed := r.Group("/", RequireCaller())
	authed.Group("/payments", RequireRole(RolePaymentProcessor)).POST("", payments.Record)
	orders.routes(authed)
	admin := authed.Group("/admin/regions", RequireRole(RoleRegionAdmin))
	admin.GET("", regions.List)
	admin.PUT("/:code", regions.Put)
	admin.DELETE("/:code", regions.Delete)
	roots := authed.Group("/admin/root-regions", RequireRole(RoleRegionRootAdmin))
	roots.PUT("/:code", regions.PutRoot)
	roots.DELETE("/:code", regions.DeleteRoot)
}

// listQuery reads listRegions' parameters; false when limit or depth isn't
// an integer. An absent depth or q stays nil; a q given empty is kept, for
// the service to refuse.
func listQuery(c *gin.Context) (service.ListQuery, bool) {
	q := service.ListQuery{After: c.Query("after"), Parent: c.Query("parent"), Sort: c.Query("sort")}
	if v, ok := c.GetQuery("q"); ok {
		q.Search = &v
	}
	limit, okLimit := intQuery(c, "limit")
	q.Limit = service.DefaultPageSize
	if limit != nil {
		q.Limit = *limit
	}
	var okDepth bool
	q.Depth, okDepth = intQuery(c, "depth")
	return q, okLimit && okDepth
}

// intQuery reads an integer query parameter, nil when absent; false when it isn't an integer.
func intQuery(c *gin.Context, name string) (*int, bool) {
	v := c.Query(name)
	if v == "" {
		return nil, true
	}
	n, err := strconv.Atoi(v)
	return &n, err == nil
}
