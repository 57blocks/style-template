// Package repository is the only layer that talks to Postgres.
package repository

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5/pgconn"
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

// foreignKeyViolation is Postgres' SQLSTATE for a write a foreign key refuses.
const foreignKeyViolation = "23503"

// isForeignKeyViolation reports that a foreign key refused the statement.
func isForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == foreignKeyViolation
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

// RegionScopeSQL lists every region in scope for the regions in $1: each of
// them and, through the regions table, everything below them. Never upwards:
// a sub-region doesn't see its parent's rows. Unknown codes and an empty list
// give an empty scope.
const RegionScopeSQL = `WITH RECURSIVE scope(code) AS (
	SELECT code FROM regions WHERE code = ANY($1)
	UNION
	SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code
)`

// FindInRegion loads an order whose region is in the scope of regions.
func (r *OrderRepository) FindInRegion(ctx context.Context, regions []string, id int64) (Order, error) {
	var o Order
	err := r.db.QueryRowContext(ctx, RegionScopeSQL+`
		SELECT id, status FROM orders WHERE id = $2 AND region IN (SELECT code FROM scope)`, regions, id).Scan(&o.ID, &o.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrOrderNotFound
	}
	if err != nil {
		return Order{}, fmt.Errorf("find order %d: %w", id, err)
	}
	return o, nil
}

// FindAnyByID loads any owner's order, for admins: it is not owner-scoped, so
// only a route that requires the admin role may reach it.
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

// FindByID loads one of owner's orders: another owner's order is
// ErrOrderNotFound, exactly like a missing one. Values are always bind
// parameters ($1), never formatted into the SQL text.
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
