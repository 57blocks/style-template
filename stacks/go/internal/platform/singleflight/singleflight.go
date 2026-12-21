// Package singleflight runs a scheduled job's work under a Postgres advisory
// lock. Every scheduled job runs its work through Run, so runs never overlap
// across instances: a run that finds the lock taken skips.
package singleflight

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"

	"example.com/styletemplate/internal/repository"
)

// Run pins one connection, takes the session advisory lock lockID on it and
// runs work on that same connection; the lock, the work and the unlock must
// share a session. It returns false, nil when another session holds the lock.
func Run(ctx context.Context, db *sql.DB, lockID int64, work func(ctx context.Context, conn *sql.Conn) error) (ran bool, err error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return false, fmt.Errorf("pin connection: %w", err)
	}
	defer func() { err = errors.Join(err, release(conn)) }()

	locks := repository.NewLockRepository(conn)
	locked, err := locks.TryLock(ctx, lockID)
	if err != nil {
		return false, fmt.Errorf("single-flight: %w", err)
	}
	if !locked {
		return false, nil // another instance is running it
	}
	// Unlock even when ctx is cancelled: a lock left on a pooled connection
	// would make every later run skip.
	defer func() { err = errors.Join(err, unlock(context.WithoutCancel(ctx), conn, locks, lockID)) }()

	if err := work(ctx, conn); err != nil {
		return true, fmt.Errorf("run job: %w", err)
	}
	return true, nil
}

// unlock releases lockID. When that fails the session may still hold the
// lock, so the connection is discarded instead of going back to the pool,
// where it would make every later run skip; closing the session frees it.
func unlock(ctx context.Context, conn *sql.Conn, locks *repository.LockRepository, lockID int64) error {
	err := locks.Unlock(ctx, lockID)
	if err == nil {
		return nil
	}
	return errors.Join(fmt.Errorf("single-flight: %w", err), discard(conn))
}

// discard closes conn's session and drops it from the pool: database/sql
// discards a connection whose Raw callback reports driver.ErrBadConn.
func discard(conn *sql.Conn) error {
	err := conn.Raw(func(any) error { return driver.ErrBadConn })
	if errors.Is(err, driver.ErrBadConn) {
		return nil
	}
	return fmt.Errorf("discard connection: %w", err)
}

// release hands conn back to the pool; a connection already discarded is
// already gone.
func release(conn *sql.Conn) error {
	if err := conn.Close(); err != nil && !errors.Is(err, sql.ErrConnDone) {
		return fmt.Errorf("release connection: %w", err)
	}
	return nil
}
