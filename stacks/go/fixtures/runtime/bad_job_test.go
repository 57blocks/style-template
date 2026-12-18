package runtime

import (
	"context"
	"database/sql"
	"os"
	"testing"
	"time"

	"example.com/styletemplate/internal/jobs"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

func seedExpiredKey(t *testing.T, db *sql.DB) (func(), func() int) {
	ctx := context.Background()
	return func() {
			_, _ = repository.NewOrderRepository(db).Create(ctx, "alice", "job-old", "fingerprint", 1)
			_, _ = db.ExecContext(ctx, `UPDATE orders SET created_at = now() - interval '25 hours' WHERE idempotency_key = 'job-old'`)
		}, func() int {
			var n int
			_ = db.QueryRowContext(ctx, `SELECT count(*) FROM orders WHERE idempotency_key = 'job-old'`).Scan(&n)
			return n
		}
}

// TestBadJobWithoutLock runs the cleanup with no advisory lock: every instance
// runs it at once. BE-015 must catch it.
func TestBadJobWithoutLock(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	seed, pending := seedExpiredKey(t, db)
	ordertest.AssertSingleFlight(t, "expire-idempotency-keys", db, jobs.ExpireIdempotencyKeysLock, seed, pending, func() bool {
		_, _ = repository.NewOrderRepository(db).ExpireIdempotencyKeys(context.Background(), 24*time.Hour, 1000)
		return true
	})
}

// TestBadJobLeaksLock takes the lock but never unlocks it: the session lock
// stays on the pooled connection and every later run skips. BE-015 must catch it.
func TestBadJobLeaksLock(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	seed, pending := seedExpiredKey(t, db)
	ctx := context.Background()
	ordertest.AssertSingleFlight(t, "expire-idempotency-keys", db, jobs.ExpireIdempotencyKeysLock, seed, pending, func() bool {
		conn, _ := db.Conn(ctx)
		defer func() { _ = conn.Close() }()
		var ok bool
		_ = conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, jobs.ExpireIdempotencyKeysLock).Scan(&ok)
		if !ok {
			return false
		}
		_, _ = repository.NewOrderRepository(conn).ExpireIdempotencyKeys(ctx, 24*time.Hour, 1000)
		return true // forgot pg_advisory_unlock
	})
}
