package repository

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Item is a row of the order_items table.
type Item struct {
	SKU      string
	Quantity int64
}

// OrderWithItems is an order and its items.
type OrderWithItems struct {
	Order
	Items []Item
}

// ListWithItems returns up to limit of owner's orders (BE-018) with ids above after, with their
// items, in two statements whatever the page size: one for the orders, one for
// all of their items (BE-008). Loading items per order would be one statement
// per row (N+1). Keyset paging (id > after) costs the same on every page.
func (r *OrderRepository) ListWithItems(ctx context.Context, owner string, limit int, after int64) ([]OrderWithItems, error) {
	orders, err := r.listOrders(ctx, owner, limit, after)
	if err != nil || len(orders) == 0 {
		return orders, err
	}
	if err := r.attachItems(ctx, orders); err != nil {
		return nil, err
	}
	return orders, nil
}

func (r *OrderRepository) listOrders(ctx context.Context, owner string, limit int, after int64) ([]OrderWithItems, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, status FROM orders WHERE owner_id = $3 AND id > $2 ORDER BY id LIMIT $1`, limit, after, owner)
	if err != nil {
		return nil, fmt.Errorf("list orders: %w", err)
	}
	defer func() { _ = rows.Close() }() //nolint:errcheck // STY-004: Close after a read; rows.Err below reports read errors.
	var out []OrderWithItems
	for rows.Next() {
		var o OrderWithItems
		if err := rows.Scan(&o.ID, &o.Status); err != nil {
			return nil, fmt.Errorf("scan order: %w", err)
		}
		out = append(out, o)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list orders: %w", err)
	}
	return out, nil
}

// attachItems loads the items of every order in one statement.
func (r *OrderRepository) attachItems(ctx context.Context, orders []OrderWithItems) error {
	index := make(map[int64]int, len(orders))
	ids := make([]int64, len(orders))
	for i, o := range orders {
		index[o.ID], ids[i] = i, o.ID
	}
	rows, err := r.db.QueryContext(ctx, `SELECT order_id, sku, quantity FROM order_items WHERE order_id = ANY($1) ORDER BY id`, ids)
	if err != nil {
		return fmt.Errorf("list items: %w", err)
	}
	defer func() { _ = rows.Close() }() //nolint:errcheck // STY-004: Close after a read; rows.Err below reports read errors.
	for rows.Next() {
		var orderID int64
		var it Item
		if err := rows.Scan(&orderID, &it.SKU, &it.Quantity); err != nil {
			return fmt.Errorf("scan item: %w", err)
		}
		orders[index[orderID]].Items = append(orders[index[orderID]].Items, it)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("list items: %w", err)
	}
	return nil
}

// ErrIdempotencyConflict means the idempotency key was already used with a
// different request (BE-012).
var ErrIdempotencyConflict = errors.New("idempotency key reused with a different request")

// Create inserts an order once per (scope, idempotency key) (BE-009, BE-011,
// BE-013): the scope is the caller, so two callers may use the same key. A
// repeat with the same fingerprint returns the order the first one created;
// another fingerprint is ErrIdempotencyConflict (BE-012).
func (r *OrderRepository) Create(ctx context.Context, scope, idempotencyKey, fingerprint string, customerID int64) (int64, error) {
	var id int64
	err := r.db.QueryRowContext(ctx,
		`INSERT INTO orders (status, customer_id, owner_id, idempotency_scope, idempotency_key, idempotency_fingerprint)
		 VALUES ('new', $1, $2, $2, $3, $4)
		 ON CONFLICT (idempotency_scope, idempotency_key) DO NOTHING RETURNING id`,
		customerID, scope, idempotencyKey, fingerprint).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !isNoRows(err) {
		return 0, fmt.Errorf("create order: %w", err)
	}
	var stored sql.NullString
	err = r.db.QueryRowContext(ctx,
		`SELECT id, idempotency_fingerprint FROM orders WHERE idempotency_scope = $1 AND idempotency_key = $2`,
		scope, idempotencyKey).Scan(&id, &stored)
	if err != nil {
		return 0, fmt.Errorf("find order by idempotency key: %w", err)
	}
	if stored.String != fingerprint {
		return 0, ErrIdempotencyConflict
	}
	return id, nil
}

// ExpireIdempotencyKeys releases the idempotency keys of orders created more
// than ttl ago (BE-014), batch rows per statement so no statement holds many
// row locks; it returns how many keys it released. The order itself is kept.
func (r *OrderRepository) ExpireIdempotencyKeys(ctx context.Context, ttl time.Duration, batch int) (int64, error) {
	var total int64
	for {
		res, err := r.db.ExecContext(ctx,
			`UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL
			 WHERE id IN (
			   SELECT id FROM orders
			   WHERE idempotency_key IS NOT NULL AND created_at < now() - make_interval(secs => $1)
			   ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)`,
			ttl.Seconds(), batch)
		if err != nil {
			return total, fmt.Errorf("expire idempotency keys: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return total, fmt.Errorf("expire idempotency keys: %w", err)
		}
		total += n
		if n < int64(batch) {
			return total, nil
		}
	}
}

// isNoRows reports that ON CONFLICT DO NOTHING inserted nothing.
func isNoRows(err error) bool { return errors.Is(err, sql.ErrNoRows) }
