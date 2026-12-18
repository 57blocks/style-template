// Package repository is the only layer that talks to Postgres.
package repository

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// Order is a row of the orders table.
type Order struct {
	ID     int64
	Status string
}

// DBTX is what the repository runs statements on: a *sql.DB, or a *sql.Conn
// when a job needs every statement on one session (its advisory lock).
type DBTX interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// OrderRepository reads and writes orders.
type OrderRepository struct {
	db DBTX
}

// NewOrderRepository wires the repository to a database handle.
func NewOrderRepository(db DBTX) *OrderRepository {
	return &OrderRepository{db: db}
}

// ErrOrderNotFound means no order with that id belongs to the owner.
var ErrOrderNotFound = errors.New("order not found")

// RegionScopeSQL lists every region in scope for the regions in $2: each of
// them and, through the regions table, everything below them (BE-020). Never
// upwards: a sub-region doesn't see its parent's rows. Unknown codes and an
// empty list give an empty scope.
const RegionScopeSQL = `WITH RECURSIVE scope(code) AS (
	SELECT code FROM regions WHERE code = ANY($2)
	UNION
	SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code
)`

// FindInRegion loads an order whose region is in the scope of regions (BE-020).
func (r *OrderRepository) FindInRegion(ctx context.Context, regions []string, id int64) (Order, error) {
	var o Order
	err := r.db.QueryRowContext(ctx, RegionScopeSQL+`
		SELECT id, status FROM orders WHERE id = $1 AND region IN (SELECT code FROM scope)`, id, regions).Scan(&o.ID, &o.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrOrderNotFound
	}
	if err != nil {
		return Order{}, fmt.Errorf("find order %d: %w", id, err)
	}
	return o, nil
}

// FindAnyByID loads any owner's order, for role-gated support access (BE-019).
func (r *OrderRepository) FindAnyByID(ctx context.Context, id int64) (Order, error) {
	var o Order
	err := r.db.QueryRowContext(ctx, `SELECT id, status FROM orders WHERE id = $1`, id).Scan(&o.ID, &o.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrOrderNotFound
	}
	if err != nil {
		return Order{}, fmt.Errorf("find order %d: %w", id, err)
	}
	return o, nil
}

// FindByID loads one of owner's orders (BE-018): another owner's order is
// ErrOrderNotFound, exactly like a missing one. Values are always bind
// parameters ($1), never formatted into the SQL text (BE-002).
func (r *OrderRepository) FindByID(ctx context.Context, owner string, id int64) (Order, error) {
	var o Order
	err := r.db.QueryRowContext(ctx, `SELECT id, status FROM orders WHERE id = $1 AND owner_id = $2`, id, owner).Scan(&o.ID, &o.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrOrderNotFound
	}
	if err != nil {
		return Order{}, fmt.Errorf("find order %d: %w", id, err)
	}
	return o, nil
}
