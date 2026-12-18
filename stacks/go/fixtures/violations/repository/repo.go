// Package repository breaks backend rules on purpose.
package repository

import (
	"context"
	"database/sql"
	"fmt"
)

// FindByStatus formats a value into the SQL text.
func FindByStatus(ctx context.Context, db *sql.DB, status string) (*sql.Rows, error) {
	// expect: BE-002
	q := fmt.Sprintf("SELECT id FROM orders WHERE status = '%s'", status)
	rows, err := db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("find: %w", err)
	}
	return rows, nil
}
