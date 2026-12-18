// Package runtime runs the BE-008/BE-009 contract against a deliberately broken
// repository. `make verify` requires these tests to FAIL with both rule ids:
// that proves the helpers catch N+1 and non-idempotent writes.
package runtime

import (
	"context"
	"database/sql"
	"os"
	"strconv"
	"testing"

	"example.com/styletemplate/internal/repository/ordertest"
)

// listN1 loads items with one query per order: the N+1 BE-008 must catch.
func listN1(ctx context.Context, db *sql.DB) (int, error) {
	rows, err := db.QueryContext(ctx, `SELECT id FROM orders ORDER BY id`)
	if err != nil {
		return 0, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return 0, err
		}
		ids = append(ids, id)
	}
	_ = rows.Close()
	for _, id := range ids {
		var n int
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM order_items WHERE order_id = $1`, id).Scan(&n); err != nil {
			return 0, err
		}
	}
	return len(ids), nil
}

// createIgnoringKey inserts on every call: the duplicate BE-009 must catch.
func createIgnoringKey(ctx context.Context, db *sql.DB) (int64, error) {
	var id int64
	err := db.QueryRowContext(ctx, `INSERT INTO orders (status) VALUES ('new') RETURNING id`).Scan(&id)
	return id, err
}

func TestBadListOrdersQueryBudget(t *testing.T) {
	db, counter := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	seed := func(n int) {
		ordertest.Reset(t, db)
		for range n {
			var id int64
			_ = db.QueryRowContext(context.Background(), `INSERT INTO orders (status) VALUES ('new') RETURNING id`).Scan(&id)
		}
	}
	ordertest.AssertQueryBudget(t, "listOrders", 2, counter, seed, func() int {
		n, err := listN1(context.Background(), db)
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		return n
	})
}

func TestBadCreateOrderIdempotent(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ctx := context.Background()
	ordertest.AssertIdempotent(t, "createOrder",
		func(string) string {
			id, err := createIgnoringKey(ctx, db)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			return strconv.FormatInt(id, 10)
		},
		func(key string) int {
			var n int
			_ = db.QueryRowContext(ctx, `SELECT count(*) FROM orders WHERE idempotency_key = $1`, key).Scan(&n)
			return n
		})
}
