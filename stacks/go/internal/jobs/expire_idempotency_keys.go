// Package jobs holds the scheduled jobs declared in contracts/deploy/jobs.yaml. A
// scheduler runs each one's entrypoint (cmd/...) on every instance or from a
// CronJob; each run takes a Postgres advisory lock first and skips when
// another run holds it, so runs never overlap (BE-015).
package jobs

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"example.com/styletemplate/internal/repository"
)

// ExpireIdempotencyKeysLock is the advisory lock id of the key cleanup job:
// lockId in contracts/deploy/jobs.yaml, shared by every stack.
const ExpireIdempotencyKeysLock int64 = 4815162342

// Result says whether a run did the work and how many keys it released.
type Result struct {
	Ran      bool
	Released int64
}

// ExpireIdempotencyKeys runs the key cleanup once (BE-014), single-flight
// (BE-015). The lock is a session lock, so the run pins one connection: the
// lock, every batch and the unlock all happen on it, and each batch commits on
// its own.
func ExpireIdempotencyKeys(ctx context.Context, db *sql.DB, ttl time.Duration, batch int) (Result, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("pin connection: %w", err)
	}
	defer func() { _ = conn.Close() }() //nolint:errcheck // STY-004: returning the connection to the pool; nothing to do on error.

	var locked bool
	if err := conn.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, ExpireIdempotencyKeysLock).Scan(&locked); err != nil {
		return Result{}, fmt.Errorf("take lock: %w", err)
	}
	if !locked {
		return Result{}, nil // another instance is running it
	}
	// Unlock even when ctx is cancelled: a lock left on a pooled connection
	// would make every later run skip.
	defer func() {
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock($1)`, ExpireIdempotencyKeysLock) //nolint:errcheck // STY-004: closing the session releases it anyway.
	}()

	released, err := repository.NewOrderRepository(conn).ExpireIdempotencyKeys(ctx, ttl, batch)
	if err != nil {
		return Result{Ran: true, Released: released}, fmt.Errorf("expire idempotency keys: %w", err)
	}
	return Result{Ran: true, Released: released}, nil
}
