package repository_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strconv"
	"testing"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

func seedOrders(t *testing.T, db *sql.DB) func(n int) {
	return func(n int) {
		t.Helper()
		ordertest.Reset(t, db)
		for i := range n {
			seedOrder(t, db, i)
		}
	}
}

// seedOrder inserts one order with three items.
func seedOrder(t *testing.T, db *sql.DB, i int) {
	t.Helper()
	ctx := context.Background()
	var id int64
	if err := db.QueryRowContext(ctx, `INSERT INTO orders (status, owner_id) VALUES ('new', $1) RETURNING id`, ordertest.Alice).Scan(&id); err != nil {
		t.Fatalf("seed order: %v", err)
	}
	for j := range 3 {
		if _, err := db.ExecContext(ctx, `INSERT INTO order_items (order_id, sku, quantity) VALUES ($1, $2, 1)`, id, fmt.Sprintf("sku-%d-%d", i, j)); err != nil {
			t.Fatalf("seed item: %v", err)
		}
	}
}

func TestListOrdersQueryBudget(t *testing.T) {
	db, counter := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	repo := repository.NewOrderRepository(db)
	ordertest.AssertQueryBudget(t, "listOrders", 2, counter, seedOrders(t, db), func() int {
		orders, err := repo.ListWithItems(context.Background(), ordertest.Alice, 100, 0)
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		return len(orders)
	})
}

func TestCreateOrderIdempotent(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	repo := repository.NewOrderRepository(db)
	ctx := context.Background()
	ordertest.AssertIdempotent(t, "createOrder",
		func(key string) string {
			o, err := repo.Create(ctx, ordertest.Alice, key, "fingerprint", 1)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			return strconv.FormatInt(o.ID, 10)
		},
		func(key string) int {
			var n int
			if err := db.QueryRowContext(ctx, `SELECT count(*) FROM orders WHERE idempotency_key = $1`, key).Scan(&n); err != nil {
				t.Fatalf("count: %v", err)
			}
			return n
		})
}
