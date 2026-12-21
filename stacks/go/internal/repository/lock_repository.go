package repository

import (
	"context"
	"errors"
	"fmt"
)

// LockRepository takes and releases Postgres session advisory locks. Build it
// on a pinned *sql.Conn: a session lock belongs to the connection that took it.
type LockRepository struct {
	db DBTX
}

// NewLockRepository wires the repository to the connection that holds the lock.
func NewLockRepository(db DBTX) *LockRepository {
	return &LockRepository{db: db}
}

// TryLock takes the advisory lock id without waiting; false means another
// session holds it.
func (r *LockRepository) TryLock(ctx context.Context, id int64) (bool, error) {
	var locked bool
	if err := r.db.QueryRowContext(ctx, `SELECT pg_try_advisory_lock($1)`, id).Scan(&locked); err != nil {
		return false, fmt.Errorf("take lock %d: %w", id, err)
	}
	return locked, nil
}

// ErrLockNotHeld means Unlock found no lock id held by this session to release.
var ErrLockNotHeld = errors.New("advisory lock not held by this session")

// Unlock releases the advisory lock id held by this session. Postgres answers
// false, not an error, when this session doesn't hold it: that is
// ErrLockNotHeld, since the lock may still be held somewhere.
func (r *LockRepository) Unlock(ctx context.Context, id int64) error {
	var released bool
	if err := r.db.QueryRowContext(ctx, `SELECT pg_advisory_unlock($1)`, id).Scan(&released); err != nil {
		return fmt.Errorf("release lock %d: %w", id, err)
	}
	if !released {
		return fmt.Errorf("release lock %d: %w", id, ErrLockNotHeld)
	}
	return nil
}
