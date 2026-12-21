package runtime

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// unscopedRegions lists regions without the subtree filter: every region in
// the table, paged correctly. BE-020 must catch it.
type unscopedRegions struct {
	*repository.RegionRepository
	db repository.DBTX
	// scopedUnlessFiltered keeps the subtree for a plain list and drops it
	// only when a parent filter is given, the way a filter bolted on later does.
	scopedUnlessFiltered bool
	// depthFromTop counts depth from the top of the tree instead of from the
	// caller's covered regions, as if depth were a property of the tree alone.
	depthFromTop bool
	// keysetByCode orders by the requested sort but always pages with
	// code > after: right for sort=code, wrong for every other order.
	keysetByCode bool
	// likeSearch searches with LIKE '%' || q || '%' and no escaping, so % and _
	// in the keyword are wildcards; scope and paging are right.
	likeSearch bool
}

func (u unscopedRegions) ListSubtree(ctx context.Context, covered []string, f repository.RegionFilter) ([]repository.Region, error) {
	if u.likeSearch {
		return u.like(ctx, covered, f)
	}
	if u.keysetByCode {
		return u.byCode(ctx, covered, f)
	}
	if u.depthFromTop {
		return u.fromTop(ctx, covered, f)
	}
	if u.scopedUnlessFiltered && f.Parent == "" {
		return u.RegionRepository.ListSubtree(ctx, covered, f)
	}
	rows, err := u.db.QueryContext(ctx,
		`SELECT code, coalesce(parent, '') FROM regions WHERE code > $1 AND ($3 = '' OR parent = $3) ORDER BY code LIMIT $2`,
		f.AfterCode, f.Limit, f.Parent)
	if err != nil {
		return nil, fmt.Errorf("list: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []repository.Region
	for rows.Next() {
		var r repository.Region
		if err := rows.Scan(&r.Code, &r.Parent); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func TestBadListRegionsUnscoped(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(unscopedRegions{repository.NewRegionRepository(db), db, false, false, false, false}), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	n := 0
	create := func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create: %v", err)
		}
		return code
	}
	ordertest.AssertRowScoped(t, "listRegions", create, func(scopes []string, code string) (int, bool) {
		h := map[string]string{"X-User-Id": "rae", "X-User-Roles": "region-admin"}
		if len(scopes) > 0 {
			h["X-User-Region"] = strings.Join(scopes, ",")
		}
		page := ordertest.GetPageAs(router, "/admin/regions", "limit=100", "code", h)
		return page.Status, slices.Contains(page.Keys, code)
	})
}

// TestBadListRegionsFilterUnscoped keeps the plain list scoped but answers a
// parent filter from the whole table (WHERE parent = $1): a filter that
// widens the scope. BE-020 must catch it.
func TestBadListRegionsFilterUnscoped(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(unscopedRegions{repository.NewRegionRepository(db), db, true, false, false, false}), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	n := 0
	create := func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create: %v", err)
		}
		return code
	}
	ordertest.AssertScopedFilter(t, "listRegions", "parent", create, func(scopes []string, query string) ordertest.PageResponse {
		h := map[string]string{"X-User-Id": "rae", "X-User-Roles": "region-admin"}
		if len(scopes) > 0 {
			h["X-User-Region"] = strings.Join(scopes, ",")
		}
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", h)
	})
}

// fromTop answers a depth filter from the tree's top-level regions, ignoring
// covered: the scoped list without depth is right, the depth filter leaks.
func (u unscopedRegions) fromTop(ctx context.Context, covered []string, f repository.RegionFilter) ([]repository.Region, error) {
	if f.Depth == nil {
		return u.RegionRepository.ListSubtree(ctx, covered, f)
	}
	rows, err := u.db.QueryContext(ctx, `WITH RECURSIVE t(code, parent, depth) AS (
		SELECT code, parent, 0 FROM regions WHERE parent IS NULL
		UNION ALL SELECT r.code, r.parent, t.depth + 1 FROM regions r JOIN t ON r.parent = t.code
	) SELECT code, coalesce(parent, '') FROM t WHERE depth <= $3 AND code > $1 ORDER BY code LIMIT $2`, f.AfterCode, f.Limit, f.Depth)
	if err != nil {
		return nil, fmt.Errorf("list: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []repository.Region
	for rows.Next() {
		var r repository.Region
		if err := rows.Scan(&r.Code, &r.Parent); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// TestBadListRegionsDepthFromTop counts depth from the top of the tree, not
// from the caller's regions: a caller covering eu-west sees eu, us and their
// children. BE-020 must catch it.
func TestBadListRegionsDepthFromTop(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(unscopedRegions{repository.NewRegionRepository(db), db, false, true, false, false}), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	n := 0
	create := func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create: %v", err)
		}
		return code
	}
	ordertest.AssertDepthFilter(t, "listRegions", "depth", create, func(scopes []string, query string) ordertest.PageResponse {
		h := map[string]string{"X-User-Id": "rae", "X-User-Roles": "region-admin"}
		if len(scopes) > 0 {
			h["X-User-Region"] = strings.Join(scopes, ",")
		}
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", h)
	})
}

// byCode lists the subtree in f.Sort order but pages it as if it were sorted
// by code.
func (u unscopedRegions) byCode(ctx context.Context, covered []string, f repository.RegionFilter) ([]repository.Region, error) {
	rows, err := u.db.QueryContext(ctx, `WITH RECURSIVE scope(code, parent) AS (
		SELECT code, parent FROM regions WHERE code = ANY($1)
		UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code
	) SELECT code, coalesce(parent, '') AS parent FROM scope WHERE $2 = '' OR code > $2
	ORDER BY CASE WHEN $4 = 'code' THEN code END, CASE WHEN $4 = '-code' THEN code END DESC,
	         CASE WHEN $4 = 'parent' THEN coalesce(parent, '') END, CASE WHEN $4 = 'parent' THEN code END,
	         CASE WHEN $4 = '-parent' THEN coalesce(parent, '') END DESC, CASE WHEN $4 = '-parent' THEN code END DESC
	LIMIT $3`, covered, f.AfterCode, f.Limit, f.Sort)
	if err != nil {
		return nil, fmt.Errorf("list: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []repository.Region
	for rows.Next() {
		var r repository.Region
		if err := rows.Scan(&r.Code, &r.Parent); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// TestBadListRegionsKeysetByCode sorts as asked but pages with code > after
// whatever the order: -code and both parent orders repeat or skip rows.
// BE-016 must catch it.
func TestBadListRegionsKeysetByCode(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(unscopedRegions{RegionRepository: repository.NewRegionRepository(db), db: db, keysetByCode: true}), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	n := 0
	create := func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create: %v", err)
		}
		return code
	}
	ordertest.AssertSortedPaging(t, "listRegions", "sort", create, func(scopes []string, query string) ordertest.PageResponse {
		h := map[string]string{"X-User-Id": "rae", "X-User-Roles": "region-admin"}
		if len(scopes) > 0 {
			h["X-User-Region"] = strings.Join(scopes, ",")
		}
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", h)
	})
}

// like lists the subtree in code order, searching with an unescaped LIKE.
func (u unscopedRegions) like(ctx context.Context, covered []string, f repository.RegionFilter) ([]repository.Region, error) {
	rows, err := u.db.QueryContext(ctx, `WITH RECURSIVE scope(code, parent) AS (
		SELECT code, parent FROM regions WHERE code = ANY($1)
		UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code
	) SELECT code, coalesce(parent, '') FROM scope
	WHERE ($4::text IS NULL OR code LIKE '%' || lower($4) || '%') AND code > $2 ORDER BY code LIMIT $3`, covered, f.AfterCode, f.Limit, f.Search)
	if err != nil {
		return nil, fmt.Errorf("list: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []repository.Region
	for rows.Next() {
		var r repository.Region
		if err := rows.Scan(&r.Code, &r.Parent); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// TestBadListRegionsLikeSearch searches with an unescaped LIKE: "_" and "%"
// match every region in scope. BE-025 must catch it.
func TestBadListRegionsLikeSearch(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	orderhttp.Register(router,
		orderhttp.NewOrderHandler(service.NewOrderService(repository.NewOrderRepository(db)), log),
		orderhttp.NewRegionHandler(service.NewRegionService(unscopedRegions{RegionRepository: repository.NewRegionRepository(db), db: db, likeSearch: true}), log),
		orderhttp.NewPaymentHandler(service.NewPaymentService(repository.NewPaymentRepository(db)), log))
	n := 0
	create := func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create: %v", err)
		}
		return code
	}
	ordertest.AssertSearchFilter(t, "listRegions", "q", create, func(scopes []string, query string) ordertest.PageResponse {
		h := map[string]string{"X-User-Id": "rae", "X-User-Roles": "region-admin"}
		if len(scopes) > 0 {
			h["X-User-Region"] = strings.Join(scopes, ",")
		}
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", h)
	})
}
