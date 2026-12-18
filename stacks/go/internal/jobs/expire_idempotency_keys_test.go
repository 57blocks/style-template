package jobs_test

import (
	"context"
	"os"
	"testing"
	"time"

	"example.com/styletemplate/internal/jobs"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

func TestExpireIdempotencyKeysSingleFlight(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ctx := context.Background()
	ttl := 24 * time.Hour
	ordertest.AssertSingleFlight(t, "expire-idempotency-keys", db, jobs.ExpireIdempotencyKeysLock,
		func() {
			if _, err := repository.NewOrderRepository(db).Create(ctx, "alice", "job-old", "fingerprint", 1); err != nil {
				t.Fatalf("seed: %v", err)
			}
			if _, err := db.ExecContext(ctx, `UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'`); err != nil {
				t.Fatalf("age: %v", err)
			}
		},
		func() int {
			var n int
			if err := db.QueryRowContext(ctx, `SELECT count(*) FROM orders WHERE idempotency_key = 'job-old'`).Scan(&n); err != nil {
				t.Fatalf("count: %v", err)
			}
			return n
		},
		func() bool {
			res, err := jobs.ExpireIdempotencyKeys(ctx, db, ttl, 1000)
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			return res.Ran
		})
}
