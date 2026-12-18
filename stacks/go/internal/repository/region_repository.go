package repository

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5/pgconn"
)

// RegionTreeLock is the advisory lock every write to the regions tree takes
// first (BE-024), so concurrent writes check and change the tree one at a time.
const RegionTreeLock int64 = 4815162343

// ErrRegionInUse means an order still references the region (orders_region_fkey).
var ErrRegionInUse = errors.New("region in use")

// RegionRepository reads and writes the regions tree (BE-020..024).
type RegionRepository struct {
	db DBTX
}

// InTreeLock runs fn in one transaction holding RegionTreeLock (BE-024): the
// checks fn makes (is it in scope? would it make a cycle? is it in use?) and
// the write it then does see a tree nobody else is changing. Two admins
// moving a and b under each other at once would otherwise both pass the
// cycle check and make a cycle together. Tree writes are rare, so one lock
// for the whole tree costs nothing that matters.
func (r *RegionRepository) InTreeLock(ctx context.Context, fn func(tx *RegionRepository) error) (err error) {
	db, ok := r.db.(*sql.DB)
	if !ok {
		return errors.New("InTreeLock needs a *sql.DB to start its transaction")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback() //nolint:errcheck // STY-004: the error being returned matters more than a failed rollback.
		}
	}()
	if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, RegionTreeLock); err != nil {
		return fmt.Errorf("tree lock: %w", err)
	}
	if err = fn(&RegionRepository{db: tx}); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// NewRegionRepository wires the repository to a database handle.
func NewRegionRepository(db DBTX) *RegionRepository {
	return &RegionRepository{db: db}
}

// Subtree returns codes and every region below them. Unknown codes and an
// empty list give an empty subtree.
func (r *RegionRepository) Subtree(ctx context.Context, codes []string) ([]string, error) {
	rows, err := r.db.QueryContext(ctx, `WITH RECURSIVE scope(code) AS (
		SELECT code FROM regions WHERE code = ANY($1)
		UNION
		SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code
	) SELECT code FROM scope`, codes)
	if err != nil {
		return nil, fmt.Errorf("subtree: %w", err)
	}
	defer func() { _ = rows.Close() }() //nolint:errcheck // STY-004: Close after a read; rows.Err below reports read errors.
	var out []string
	for rows.Next() {
		var c string
		if err := rows.Scan(&c); err != nil {
			return nil, fmt.Errorf("subtree: %w", err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("subtree: %w", err)
	}
	return out, nil
}

// Region is a row of the regions table; Parent is "" for a top-level region.
type Region struct {
	Code   string
	Parent string
}

// RegionFilter selects a page of a subtree: at most Limit regions in Sort
// order (code, -code, parent, -parent) after the row (AfterParent,
// AfterCode), or from the start when AfterCode is ""; only the direct
// sub-regions of Parent unless it is ""; only regions at most Depth levels
// below a covered region unless it is negative.
type RegionFilter struct {
	Parent      string
	Depth       int
	Limit       int
	Sort        string
	AfterParent string
	AfterCode   string
	// Search keeps only codes containing it ("" = all), compared literally.
	Search string
}

// listSubtreeSQL walks the subtree from the covered regions, counting levels,
// and stops $5 levels down; a region reached from two covered regions (eu and
// eu-west) is listed once. The sort picks one of four fixed orders and the
// keyset condition that matches it: the statement is the same text for every
// request, so no part of the request becomes SQL (BE-002). parent is ""
// for a top-level region, so it sorts and compares like any other value. The
// search uses strpos, a plain substring test: unlike LIKE, a % or _ in the
// keyword is just a character, never a wildcard (BE-025).
const listSubtreeSQL = `WITH RECURSIVE scope(code, parent, depth) AS (
		SELECT code, parent, 0 FROM regions WHERE code = ANY($1)
		UNION ALL
		SELECT r.code, r.parent, s.depth + 1 FROM regions r JOIN scope s ON r.parent = s.code
		WHERE $5::int < 0 OR s.depth < $5::int
	)
	SELECT code, parent FROM (
		SELECT DISTINCT code, coalesce(parent, '') AS parent FROM scope
		WHERE ($4 = '' OR parent = $4) AND ($8 = '' OR strpos(code, lower($8)) > 0)
	) d
	WHERE $2 = ''
	   OR ($6 = 'code' AND code > $2) OR ($6 = '-code' AND code < $2)
	   OR ($6 = 'parent' AND (parent, code) > ($7, $2)) OR ($6 = '-parent' AND (parent, code) < ($7, $2))
	ORDER BY CASE WHEN $6 = 'code' THEN code END,
	         CASE WHEN $6 = '-code' THEN code END DESC,
	         CASE WHEN $6 = 'parent' THEN parent END, CASE WHEN $6 = 'parent' THEN code END,
	         CASE WHEN $6 = '-parent' THEN parent END DESC, CASE WHEN $6 = '-parent' THEN code END DESC
	LIMIT $3`

// ListSubtree returns a page of the subtree of covered in one statement
// (BE-008): keyset paging in the requested order (BE-016), and only regions in
// the caller's subtree (BE-020). The parent and depth filters apply inside
// that subtree, so they narrow the scope and can never widen it. The subtree
// is walked on every page; a regions tree is small enough for that.
func (r *RegionRepository) ListSubtree(ctx context.Context, covered []string, f RegionFilter) ([]Region, error) {
	rows, err := r.db.QueryContext(ctx, listSubtreeSQL, covered, f.AfterCode, f.Limit, f.Parent, f.Depth, f.Sort, f.AfterParent, f.Search)
	if err != nil {
		return nil, fmt.Errorf("list regions: %w", err)
	}
	defer func() { _ = rows.Close() }() //nolint:errcheck // STY-004: Close after a read; rows.Err below reports read errors.
	var out []Region
	for rows.Next() {
		var reg Region
		if err := rows.Scan(&reg.Code, &reg.Parent); err != nil {
			return nil, fmt.Errorf("list regions: %w", err)
		}
		out = append(out, reg)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list regions: %w", err)
	}
	return out, nil
}

// Lookup returns code's parent ("" for a top-level region) and whether code exists.
func (r *RegionRepository) Lookup(ctx context.Context, code string) (string, bool, error) {
	var parent sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT parent FROM regions WHERE code = $1`, code).Scan(&parent)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("lookup region %s: %w", code, err)
	}
	return parent.String, true, nil
}

// InsertRoot adds code as a top-level region.
func (r *RegionRepository) InsertRoot(ctx context.Context, code string) error {
	if _, err := r.db.ExecContext(ctx, `INSERT INTO regions (code, parent) VALUES ($1, NULL)`, code); err != nil {
		return fmt.Errorf("insert root region %s: %w", code, err)
	}
	return nil
}

// Exists reports whether code is a region.
func (r *RegionRepository) Exists(ctx context.Context, code string) (bool, error) {
	var parent sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT parent FROM regions WHERE code = $1`, code).Scan(&parent)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("region %s: %w", code, err)
	}
	return true, nil
}

// Upsert creates code under parent, or moves it there; it reports whether it created it.
func (r *RegionRepository) Upsert(ctx context.Context, code, parent string) (bool, error) {
	var created bool
	err := r.db.QueryRowContext(ctx, `INSERT INTO regions (code, parent) VALUES ($1, $2)
		ON CONFLICT (code) DO UPDATE SET parent = EXCLUDED.parent
		RETURNING (xmax = 0)`, code, parent).Scan(&created)
	if err != nil {
		return false, fmt.Errorf("upsert region %s: %w", code, err)
	}
	return created, nil
}

// Delete removes code. An order filed into it since InUse looked (orders are
// written without the tree lock) makes the foreign key refuse: ErrRegionInUse.
func (r *RegionRepository) Delete(ctx context.Context, code string) error {
	_, err := r.db.ExecContext(ctx, `DELETE FROM regions WHERE code = $1`, code)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" {
		return ErrRegionInUse
	}
	if err != nil {
		return fmt.Errorf("delete region %s: %w", code, err)
	}
	return nil
}

// InUse reports whether code has sub-regions or orders.
func (r *RegionRepository) InUse(ctx context.Context, code string) (bool, error) {
	var used bool
	err := r.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM regions WHERE parent = $1)
		OR EXISTS (SELECT 1 FROM orders WHERE region = $1)`, code).Scan(&used)
	if err != nil {
		return false, fmt.Errorf("region %s in use: %w", code, err)
	}
	return used, nil
}
