// Package service holds the business rules; handlers call it, it calls repositories.
package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"example.com/styletemplate/internal/repository"
)

// ErrNotFound is returned when an order does not exist.
var ErrNotFound = errors.New("order not found")

// Page sizes of listOrders: limit's default and maximum in contracts/api/openapi.yaml (BE-016).
const (
	DefaultPageSize = 20
	MaxPageSize     = 100
)

// ErrInvalidPage is returned for a limit outside 1..MaxPageSize or a negative cursor.
var ErrInvalidPage = errors.New("invalid page")

// Page selects one page of a list: at most Limit rows with ids above After.
type Page struct {
	Limit int
	After int64
}

// ItemDTO is an order item as the API returns it.
type ItemDTO struct {
	SKU      string `json:"sku"`
	Quantity int64  `json:"quantity"`
}

// OrderListItem is an order with its items as the API returns it.
type OrderListItem struct {
	ID     int64     `json:"id"`
	Status string    `json:"status"`
	Items  []ItemDTO `json:"items"`
}

// OrderPage is one page of orders. NextAfter is the cursor of the next page,
// nil on the last one.
type OrderPage struct {
	Items     []OrderListItem `json:"items"`
	NextAfter *int64          `json:"nextAfter"`
}

// ErrIdempotencyConflict is returned when an idempotency key is reused with a
// different request (BE-012).
var ErrIdempotencyConflict = errors.New("idempotency key reused with a different request")

// CreateOrder is the createOrder request body.
type CreateOrder struct {
	CustomerID int64 `json:"customerId"`
}

// Fingerprint identifies the request: equal requests have equal
// fingerprints, whatever their JSON formatting (BE-012).
func (c CreateOrder) Fingerprint() string {
	sum := sha256.Sum256(fmt.Appendf(nil, "customer_id=%d", c.CustomerID))
	return hex.EncodeToString(sum[:])
}

// OrderFinder is the repository method the service needs.
type OrderFinder interface {
	FindByID(ctx context.Context, owner string, id int64) (repository.Order, error)
	FindAnyByID(ctx context.Context, id int64) (repository.Order, error)
	FindInRegion(ctx context.Context, regions []string, id int64) (repository.Order, error)
}

// OrderStore is the repository the service needs.
type OrderStore interface {
	OrderFinder
	Create(ctx context.Context, scope, idempotencyKey, fingerprint string, customerID int64) (int64, error)
	ExpireIdempotencyKeys(ctx context.Context, ttl time.Duration, batch int) (int64, error)
	ListWithItems(ctx context.Context, owner string, limit int, after int64) ([]repository.OrderWithItems, error)
}

// OrderDTO is what the API returns; repository rows never leave the service.
type OrderDTO struct {
	ID     int64  `json:"id"`
	Status string `json:"status"`
}

// OrderService implements order use cases.
type OrderService struct {
	orders OrderStore
}

// NewOrderService wires the service.
func NewOrderService(orders OrderStore) *OrderService {
	return &OrderService{orders: orders}
}

// Get returns one of caller's orders as a DTO (BE-018). Another caller's
// order is ErrNotFound, the same as a missing one, so ids can't be probed.
func (s *OrderService) Get(ctx context.Context, caller string, id int64) (OrderDTO, error) {
	o, err := s.orders.FindByID(ctx, caller, id)
	if errors.Is(err, repository.ErrOrderNotFound) {
		return OrderDTO{}, ErrNotFound
	}
	if err != nil {
		return OrderDTO{}, fmt.Errorf("get order: %w", err)
	}
	return OrderDTO{ID: o.ID, Status: o.Status}, nil
}

// IdempotencyTTL is how long an Idempotency-Key is honoured: the
// x-idempotency-ttl of createOrder in contracts/api/openapi.yaml (BE-014).
const IdempotencyTTL = 24 * time.Hour

// ExpireBatchSize is how many keys the cleanup job deletes per statement, so
// one run never holds a long lock.
const ExpireBatchSize = 1000

// Create creates an order once per caller and idempotency key (BE-009 to BE-013).
func (s *OrderService) Create(ctx context.Context, caller, idempotencyKey string, req CreateOrder) (OrderDTO, error) {
	id, err := s.orders.Create(ctx, caller, idempotencyKey, req.Fingerprint(), req.CustomerID)
	if errors.Is(err, repository.ErrIdempotencyConflict) {
		return OrderDTO{}, ErrIdempotencyConflict
	}
	if err != nil {
		return OrderDTO{}, fmt.Errorf("create order: %w", err)
	}
	return OrderDTO{ID: id, Status: "new"}, nil
}

// ExpireIdempotencyKeys is the cleanup job (BE-014): run it on a schedule
// shorter than IdempotencyTTL, e.g. hourly.
func (s *OrderService) ExpireIdempotencyKeys(ctx context.Context) (int64, error) {
	n, err := s.orders.ExpireIdempotencyKeys(ctx, IdempotencyTTL, ExpireBatchSize)
	if err != nil {
		return n, fmt.Errorf("expire idempotency keys: %w", err)
	}
	return n, nil
}

// List returns one page of caller's orders (BE-016, BE-018). The bounds are checked here, not
// only in the handler, so no caller can ask the repository for the whole table.
func (s *OrderService) List(ctx context.Context, caller string, p Page) (OrderPage, error) {
	if p.Limit < 1 || p.Limit > MaxPageSize || p.After < 0 {
		return OrderPage{}, ErrInvalidPage
	}
	rows, err := s.orders.ListWithItems(ctx, caller, p.Limit, p.After)
	if err != nil {
		return OrderPage{}, fmt.Errorf("list orders: %w", err)
	}
	page := OrderPage{Items: make([]OrderListItem, 0, len(rows))}
	for _, o := range rows {
		item := OrderListItem{ID: o.ID, Status: o.Status, Items: make([]ItemDTO, 0, len(o.Items))}
		for _, it := range o.Items {
			item.Items = append(item.Items, ItemDTO{SKU: it.SKU, Quantity: it.Quantity})
		}
		page.Items = append(page.Items, item)
	}
	if len(rows) == p.Limit {
		next := rows[len(rows)-1].ID
		page.NextAfter = &next
	}
	return page, nil
}

// GetAny returns any caller's order, for support staff. It is not
// owner-scoped, so its route requires the admin role (BE-019).
func (s *OrderService) GetAny(ctx context.Context, id int64) (OrderDTO, error) {
	o, err := s.orders.FindAnyByID(ctx, id)
	if errors.Is(err, repository.ErrOrderNotFound) {
		return OrderDTO{}, ErrNotFound
	}
	if err != nil {
		return OrderDTO{}, fmt.Errorf("get order: %w", err)
	}
	return OrderDTO{ID: o.ID, Status: o.Status}, nil
}

// GetInRegion returns an order of a region the support agent covers, or of
// a sub-region of one (BE-020). A caller without regions sees nothing, and an
// order out of scope is ErrNotFound, the same as a missing one.
func (s *OrderService) GetInRegion(ctx context.Context, regions []string, id int64) (OrderDTO, error) {
	if len(regions) == 0 {
		return OrderDTO{}, ErrNotFound
	}
	o, err := s.orders.FindInRegion(ctx, regions, id)
	if errors.Is(err, repository.ErrOrderNotFound) {
		return OrderDTO{}, ErrNotFound
	}
	if err != nil {
		return OrderDTO{}, fmt.Errorf("get order: %w", err)
	}
	return OrderDTO{ID: o.ID, Status: o.Status}, nil
}
