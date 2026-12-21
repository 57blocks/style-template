package runtime

import (
	"context"
	"os"
	"testing"

	"example.com/styletemplate/internal/repository/ordertest"
)

// TestBadJobWithoutLock does the work with no advisory lock: every instance
// runs it at once. BE-015 must catch it.
func TestBadJobWithoutLock(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	seed, pending := ordertest.ProbeSeed(t, db), ordertest.ProbePending(t, db)
	ordertest.AssertSingleFlight(t, ordertest.ProbeJob, db, ordertest.ProbeLock, seed, pending, func() bool {
		_, _ = db.ExecContext(context.Background(), `DELETE FROM orders WHERE owner_id = $1`, ordertest.ProbeOwner)
		return true
	})
}

// TestBadJobLeaksLock takes the lock but never unlocks it: the session lock
// stays on the pooled connection and every later run skips. BE-015 must catch it.
func TestBadJobLeaksLock(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	seed, pending := ordertest.ProbeSeed(t, db), ordertest.ProbePending(t, db)
	ctx := context.Background()
	ordertest.AssertSingleFlight(t, ordertest.ProbeJob, db, ordertest.ProbeLock, seed, pending, func() bool {
		conn, _ := db.Conn(ctx)
		defer func() { _ = conn.Close() }()
		var ok bool
		_ = conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, ordertest.ProbeLock).Scan(&ok)
		if !ok {
			return false
		}
		_, _ = conn.ExecContext(ctx, `DELETE FROM orders WHERE owner_id = $1`, ordertest.ProbeOwner)
		return true // forgot pg_advisory_unlock
	})
}
