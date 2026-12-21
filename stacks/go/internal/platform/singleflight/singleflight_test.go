package singleflight_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"testing"

	"example.com/styletemplate/internal/platform/singleflight"
	"example.com/styletemplate/internal/repository/ordertest"
)

// TestRunIsSingleFlight runs the probe job through Run: it must skip while
// another session holds the probe's lock, run when the lock is free, and
// leave the lock free afterwards.
func TestRunIsSingleFlight(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ctx := context.Background()
	seed, pending := ordertest.ProbeSeed(t, db), ordertest.ProbePending(t, db)
	ordertest.AssertSingleFlight(t, ordertest.ProbeJob, db, ordertest.ProbeLock, seed, pending,
		func() bool {
			ran, err := singleflight.Run(ctx, db, ordertest.ProbeLock, func(ctx context.Context, conn *sql.Conn) error {
				if _, err := conn.ExecContext(ctx, `DELETE FROM orders WHERE owner_id = $1`, ordertest.ProbeOwner); err != nil {
					return fmt.Errorf("delete probe orders: %w", err)
				}
				return nil
			})
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			return ran
		})
}
