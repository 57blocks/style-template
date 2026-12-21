package service

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"example.com/styletemplate/internal/repository"
)

// Errors of region management. Handlers map them to 404, 409 and 400.
var (
	// ErrRegionNotFound: the region or parent is outside the caller's scope,
	// or doesn't exist. One error for both, so scope can't be probed.
	ErrRegionNotFound = errors.New("region not found")
	// ErrRegionConflict: the write would break the tree.
	ErrRegionConflict = errors.New("region conflict")
	// ErrInvalidRegion: a malformed code or a missing parent.
	ErrInvalidRegion = errors.New("invalid region")
)

var regionCode = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}$`)

// RegionStore is the repository the region service needs: every write runs
// in its tree lock.
type RegionStore interface {
	InTreeLock(ctx context.Context, fn func(tx *repository.RegionRepository) error) error
	ListSubtree(ctx context.Context, covered []string, f repository.RegionFilter) ([]repository.Region, error)
}

// ListQuery is a listRegions request: Limit rows, sorted by Sort ("" =
// "code"), after the opaque cursor After ("" = from the start), optionally
// only Parent's direct sub-regions or only Depth levels (nil = all).
type ListQuery struct {
	Limit  int
	After  string
	Parent string
	Depth  *int
	Sort   string
	// Search keeps only regions whose code contains it, case ignored; nil =
	// no search. An empty one is refused, as the spec's minLength says.
	Search *string
}

// RegionDTO is a region as the API returns it; Parent is null for a top-level region.
type RegionDTO struct {
	Code   string  `json:"code"`
	Parent *string `json:"parent"`
}

// RegionPage is one page of regions. NextAfter is the opaque cursor of the
// next page, valid only with the sort that issued it; nil on the last one.
type RegionPage struct {
	Items     []RegionDTO `json:"items"`
	NextAfter *string     `json:"nextAfter"`
}

// List returns a page of the caller's subtree: the covered
// regions and everything below them, or with q.Parent only that region's
// direct sub-regions within the subtree, or with q.Depth only the regions at
// most that many levels below a covered one; nothing for a caller who covers
// no region. The page's NextAfter is an opaque cursor bound to q.Sort.
func (s *RegionService) List(ctx context.Context, covered []string, q ListQuery) (RegionPage, error) {
	f, ok := toFilter(q)
	if !ok {
		return RegionPage{}, ErrInvalidPage
	}
	page := RegionPage{Items: []RegionDTO{}}
	if len(covered) == 0 {
		return page, nil
	}
	rows, err := s.regions.ListSubtree(ctx, covered, f)
	if err != nil {
		return RegionPage{}, fmt.Errorf("list regions: %w", err)
	}
	for _, r := range rows {
		dto := RegionDTO{Code: r.Code}
		if r.Parent != "" {
			dto.Parent = &r.Parent
		}
		page.Items = append(page.Items, dto)
	}
	if len(rows) == f.Limit {
		last := rows[len(rows)-1]
		next := encodeCursor(f.Sort, last.Parent, last.Code)
		page.NextAfter = &next
	}
	return page, nil
}

// RegionService manages the regions tree for region admins.
//
// A region admin covering regions R may write only strictly below R: the
// target and any new parent must lie in the subtree of R, and the regions in R
// themselves are read-only to them. Writes keep the tree a tree: no region
// may become its own ancestor, and a region with sub-regions or orders can't
// be deleted. Each write checks and changes the tree inside one tree lock, so
// concurrent writes can't combine into a broken tree.
type RegionService struct {
	regions RegionStore
}

// NewRegionService wires the service.
func NewRegionService(regions RegionStore) *RegionService {
	return &RegionService{regions: regions}
}

// writable is the caller's subtree, each region marked with whether they may change it.
func writable(ctx context.Context, tx *repository.RegionRepository, covered []string) (map[string]bool, error) {
	if len(covered) == 0 {
		return map[string]bool{}, nil
	}
	sub, err := tx.Subtree(ctx, covered)
	if err != nil {
		return nil, fmt.Errorf("scope: %w", err)
	}
	out := map[string]bool{}
	for _, c := range sub {
		out[c] = !slices.Contains(covered, c)
	}
	return out, nil
}

// PutRoot creates code as a top-level region, for a region-root-admin; it
// reports whether it created it. Repeating it is a
// no-op; a code that exists under a parent is ErrRegionConflict, never moved
// to the top: moves are Put's, inside a region admin's scope.
func (s *RegionService) PutRoot(ctx context.Context, code string) (bool, error) {
	if !regionCode.MatchString(code) {
		return false, ErrInvalidRegion
	}
	var created bool
	err := s.regions.InTreeLock(ctx, func(tx *repository.RegionRepository) error {
		parent, exists, err := tx.Lookup(ctx, code)
		switch {
		case err != nil:
			return err //nolint:wrapcheck // STY-004: the repository already says which region.
		case exists && parent != "":
			return ErrRegionConflict
		case exists:
			return nil
		}
		created = true
		return tx.InsertRoot(ctx, code)
	})
	if err != nil {
		return false, fmt.Errorf("put root region %s: %w", code, err)
	}
	return created, nil
}

// DeleteRoot removes an empty top-level region, for a region-root-admin. A
// code that isn't a top-level region is
// ErrRegionNotFound: sub-regions are Delete's, inside a region admin's scope.
func (s *RegionService) DeleteRoot(ctx context.Context, code string) error {
	err := s.regions.InTreeLock(ctx, func(tx *repository.RegionRepository) error {
		parent, exists, err := tx.Lookup(ctx, code)
		switch {
		case err != nil:
			return err //nolint:wrapcheck // STY-004: the repository already says which region.
		case !exists || parent != "":
			return ErrRegionNotFound
		}
		if err := deleteEmpty(ctx, tx, code); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("delete root region %s: %w", code, err)
	}
	return nil
}

// deleteEmpty deletes code unless it has sub-regions or orders; a row filed
// into it since the check is refused by a foreign key, also ErrRegionConflict.
func deleteEmpty(ctx context.Context, tx *repository.RegionRepository, code string) error {
	used, err := tx.InUse(ctx, code)
	if err != nil {
		return fmt.Errorf("delete region: %w", err)
	}
	if used {
		return ErrRegionConflict
	}
	err = tx.Delete(ctx, code)
	if errors.Is(err, repository.ErrRegionInUse) {
		return ErrRegionConflict
	}
	return err //nolint:wrapcheck // STY-004: the repository already says which region.
}

// Put creates code under parent or moves it there; it reports whether it
// created the region.
func (s *RegionService) Put(ctx context.Context, covered []string, code, parent string) (bool, error) {
	if !regionCode.MatchString(code) || parent == "" {
		return false, ErrInvalidRegion
	}
	var created bool
	err := s.regions.InTreeLock(ctx, func(tx *repository.RegionRepository) error {
		scope, err := writable(ctx, tx, covered)
		if err != nil {
			return err
		}
		// The parent may be a covered region itself (creating a child of it).
		if _, ok := scope[parent]; !ok {
			return ErrRegionNotFound
		}
		if err := checkMove(ctx, tx, scope, code, parent); err != nil {
			return err
		}
		created, err = tx.Upsert(ctx, code, parent)
		return err //nolint:wrapcheck // STY-004: the repository already says which region.
	})
	if err != nil {
		return false, fmt.Errorf("put region %s: %w", code, err)
	}
	return created, nil
}

// checkMove refuses touching an existing region outside the writable scope,
// and a move that would make code its own ancestor.
func checkMove(ctx context.Context, tx *repository.RegionRepository, scope map[string]bool, code, parent string) error {
	_, exists, err := tx.Lookup(ctx, code)
	if err != nil {
		return fmt.Errorf("put region: %w", err)
	}
	if !exists {
		return nil
	}
	if !scope[code] {
		return ErrRegionNotFound
	}
	below, err := tx.Subtree(ctx, []string{code})
	if err != nil {
		return fmt.Errorf("put region: %w", err)
	}
	if slices.Contains(below, parent) {
		return ErrRegionConflict
	}
	return nil
}

// Delete removes an empty region strictly below the caller's regions.
func (s *RegionService) Delete(ctx context.Context, covered []string, code string) error {
	err := s.regions.InTreeLock(ctx, func(tx *repository.RegionRepository) error {
		return deleteLocked(ctx, tx, covered, code)
	})
	if err != nil {
		return fmt.Errorf("delete region %s: %w", code, err)
	}
	return nil
}

// deleteLocked is Delete's checks and write, run inside the tree lock.
func deleteLocked(ctx context.Context, tx *repository.RegionRepository, covered []string, code string) error {
	scope, err := writable(ctx, tx, covered)
	if err != nil {
		return err
	}
	if !scope[code] {
		return ErrRegionNotFound
	}
	return deleteEmpty(ctx, tx, code)
}

// MaxRegionDepth is the deepest depth filter listRegions accepts (contracts/api/openapi.yaml).
const MaxRegionDepth = 10

// MaxSearchLength is the longest keyword listRegions accepts (contracts/api/openapi.yaml).
const MaxSearchLength = 30

// regionSorts are the orders listRegions offers (contracts/api/openapi.yaml).
var regionSorts = []string{"code", "-code", "parent", "-parent"}

// toFilter checks q and turns it into the repository's filter: a limit within
// 1..MaxPageSize; a parent that is "" or a region code; a depth that is absent
// or within 0..MaxRegionDepth, and not together with a parent; a search that
// is absent or 1..MaxSearchLength characters; a known sort; and a cursor that
// is "" or one this sort issued.
func toFilter(q ListQuery) (repository.RegionFilter, bool) {
	f := repository.RegionFilter{Parent: q.Parent, Depth: q.Depth, Limit: q.Limit, Sort: q.Sort, Search: q.Search}
	if f.Sort == "" {
		f.Sort = "code"
	}
	if !validBounds(q) || !slices.Contains(regionSorts, f.Sort) {
		return f, false
	}
	if q.After == "" {
		return f, true
	}
	var ok bool
	f.AfterParent, f.AfterCode, ok = decodeCursor(q.After, f.Sort)
	return f, ok
}

// validBounds checks the sizes and combinations of q's parameters.
func validBounds(q ListQuery) bool {
	switch {
	case q.Limit < 1 || q.Limit > MaxPageSize:
		return false
	case q.Search != nil && (*q.Search == "" || utf8.RuneCountInString(*q.Search) > MaxSearchLength):
		return false
	case q.Depth != nil && (*q.Depth < 0 || *q.Depth > MaxRegionDepth || q.Parent != ""):
		return false
	}
	return q.Parent == "" || regionCode.MatchString(q.Parent)
}

// encodeCursor makes the opaque cursor after the row (parent, code) in sort.
func encodeCursor(sort, parent, code string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(sort + "|" + parent + "|" + code))
}

// decodeCursor reads a cursor; false unless it is well formed and was issued
// for sort, so a cursor from another order can't skip or repeat rows.
func decodeCursor(cursor, sort string) (string, string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", "", false
	}
	parts := strings.Split(string(raw), "|")
	if len(parts) != 3 || parts[0] != sort || !regionCode.MatchString(parts[2]) || (parts[1] != "" && !regionCode.MatchString(parts[1])) {
		return "", "", false
	}
	return parts[1], parts[2], true
}
