package http_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
	"example.com/styletemplate/internal/service"
)

// regionAPI drives /admin/regions through router as a region admin.
func regionAPI(t *testing.T, router http.Handler, db *sql.DB) ordertest.RegionAPI {
	return ordertest.RegionAPI{
		Send: func(method, code, body string, scopes []string) int {
			req := httptest.NewRequestWithContext(context.Background(), method, "/admin/regions/"+code, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set(orderhttp.CallerHeader, "rae")
			req.Header.Set(orderhttp.RolesHeader, orderhttp.RoleRegionAdmin)
			if len(scopes) > 0 {
				req.Header.Set(orderhttp.RegionHeader, strings.Join(scopes, ","))
			}
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			return rec.Code
		},
		Parent: func(code string) (string, bool) {
			var parent sql.NullString
			err := db.QueryRowContext(context.Background(), `SELECT parent FROM regions WHERE code = $1`, code).Scan(&parent)
			if errors.Is(err, sql.ErrNoRows) {
				return "", false
			}
			if err != nil {
				t.Fatalf("parent: %v", err)
			}
			return parent.String, true
		},
		AddOrder: func(region string) {
			if _, err := db.ExecContext(context.Background(), `INSERT INTO orders (status, owner_id, region) VALUES ('new', 'alice', $1)`, region); err != nil {
				t.Fatalf("add order: %v", err)
			}
		},
	}
}

func TestRegionTreeIntegrity(t *testing.T) {
	router, db := newRouter(t)
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	ordertest.AssertTreeIntegrity(t, "putRegion", "deleteRegion", regionAPI(t, router, db))
}

func TestRegionScopedWrites(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertScopedWrites(t, "putRegion", "deleteRegion", regionAPI(t, router, db))
}

func TestRegionWritesNaturallyIdempotent(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertNaturallyIdempotent(t, "putRegion", "deleteRegion", regionAPI(t, router, db))
}

func TestRegionConcurrentWrites(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertConcurrentTreeWrites(t, "putRegion", "deleteRegion", regionAPI(t, router, db))
}

// regionAdmin is the headers of a region admin covering scopes (none = no region header).
func regionAdmin(scopes []string) map[string]string {
	h := map[string]string{orderhttp.CallerHeader: "rae", orderhttp.RolesHeader: orderhttp.RoleRegionAdmin}
	if len(scopes) > 0 {
		h[orderhttp.RegionHeader] = strings.Join(scopes, ",")
	}
	return h
}

func TestListRegionsPaging(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertPageBounds(t, "listRegions", service.MaxPageSize, service.DefaultPageSize,
		func(n int) { ordertest.SeedRegions(t, db, n) },
		func(query string) ordertest.PageResponse {
			return ordertest.GetPageAs(router, "/admin/regions", query, "code", regionAdmin([]string{ordertest.SeedRoot}))
		})
}

func TestListRegionsQueryBudget(t *testing.T) {
	db, counter := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.ResetRegions(t, db)
	regions := service.NewRegionService(repository.NewRegionRepository(db))
	ordertest.AssertQueryBudget(t, "listRegions", 1, counter, func(n int) { ordertest.SeedRegions(t, db, n) }, func() int {
		page, err := regions.List(context.Background(), []string{ordertest.SeedRoot}, service.ListQuery{Limit: service.MaxPageSize, Depth: service.NoDepth})
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		return len(page.Items)
	})
}

// regionsCreateIn adds a new region under parent, as another admin would, and returns its code.
func regionsCreateIn(t *testing.T, db *sql.DB) func(parent string) string {
	n := 0
	return func(parent string) string {
		n++
		code := fmt.Sprintf("%s-rs%d", parent, n)
		if _, err := db.ExecContext(context.Background(), `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, parent); err != nil {
			t.Fatalf("create region: %v", err)
		}
		return code
	}
}

func TestListRegionsRowScoped(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertRowScoped(t, "listRegions", regionsCreateIn(t, db), func(scopes []string, code string) (int, bool) {
		page := ordertest.GetPageAs(router, "/admin/regions", "limit=100", "code", regionAdmin(scopes))
		return page.Status, slices.Contains(page.Keys, code)
	})
}

// rootAPI drives /admin/root-regions through router as a region-root-admin.
func rootAPI(router http.Handler) ordertest.RootAPI {
	return ordertest.RootAPI{Put: rootSend(router, http.MethodPut), Delete: rootSend(router, http.MethodDelete)}
}

func rootSend(router http.Handler, method string) func(code string) int {
	return func(code string) int {
		req := httptest.NewRequestWithContext(context.Background(), method, "/admin/root-regions/"+code, nil)
		req.Header.Set(orderhttp.CallerHeader, "rory")
		req.Header.Set(orderhttp.RolesHeader, orderhttp.RoleRegionRootAdmin)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code
	}
}

func TestRootRegionWrites(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertRootRegionWrites(t, "putRootRegion", "deleteRootRegion", rootAPI(router), regionAPI(t, router, db))
}

func TestListRegionsParentFilterScoped(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertScopedFilter(t, "listRegions", "parent", regionsCreateIn(t, db), func(scopes []string, query string) ordertest.PageResponse {
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", regionAdmin(scopes))
	})
}

func TestListRegionsDepthFilterScoped(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertDepthFilter(t, "listRegions", "depth", regionsCreateIn(t, db), func(scopes []string, query string) ordertest.PageResponse {
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", regionAdmin(scopes))
	})
}

func TestListRegionsSortedPaging(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertSortedPaging(t, "listRegions", "sort", regionsCreateIn(t, db), func(scopes []string, query string) ordertest.PageResponse {
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", regionAdmin(scopes))
	})
}

func TestListRegionsSearch(t *testing.T) {
	router, db := newRouter(t)
	ordertest.ResetRegions(t, db)
	ordertest.AssertSearchFilter(t, "listRegions", "q", regionsCreateIn(t, db), func(scopes []string, query string) ordertest.PageResponse {
		return ordertest.GetPageAs(router, "/admin/regions", query, "code", regionAdmin(scopes))
	})
}
