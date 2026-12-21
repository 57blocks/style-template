package runtime

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

// finder looks an order up for a caller covering regions; each bad variant
// below gets one part of BE-020 wrong.
type finder func(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool)

func queryID(ctx context.Context, db *sql.DB, q string, args ...any) (int64, bool) {
	var id int64
	return id, db.QueryRowContext(ctx, q, args...).Scan(&id) == nil
}

func runRowScope(t *testing.T, find finder) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	repo := repository.NewOrderRepository(db)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	support := router.Group("/support", orderhttp.RequireCaller(), orderhttp.RequireRole(orderhttp.RoleSupport))
	support.GET("/orders/:id", func(c *gin.Context) {
		id, _ := strconv.ParseInt(c.Param("id"), 10, 64)
		got, ok := find(c.Request.Context(), db, orderhttp.Regions(c), id)
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"id": got, "status": "new"})
	})
	n := 0
	ordertest.AssertRowScoped(t, "supportGetOrder",
		func(region string) string {
			n++
			o, _ := repo.Create(context.Background(), ordertest.Alice, fmt.Sprintf("region-key-%d", n), "fp", 1)
			_, _ = db.ExecContext(context.Background(), `UPDATE orders SET region = $1 WHERE id = $2`, region, o.ID)
			return strconv.FormatInt(o.ID, 10)
		},
		func(scopes []string, id string) (int, bool) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/support/orders/"+id, nil)
			req.Header.Set("X-User-Id", "sam")
			req.Header.Set("X-User-Roles", "support")
			if len(scopes) > 0 {
				req.Header.Set("X-User-Region", strings.Join(scopes, ","))
			}
			router.ServeHTTP(rec, req)
			return rec.Code, rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"id":`+id+`,`)
		})
}

func inScope(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool) {
	return queryID(ctx, db, repository.RegionScopeSQL+` SELECT id FROM orders WHERE id = $2 AND region IN (SELECT code FROM scope)`, regions, id)
}

func anyOrder(ctx context.Context, db *sql.DB, _ []string, id int64) (int64, bool) {
	return queryID(ctx, db, `SELECT id FROM orders WHERE id = $1`, id)
}

// TestBadRowScopeIgnored never filters: support sees every region.
func TestBadRowScopeIgnored(t *testing.T) { runRowScope(t, anyOrder) }

// TestBadRowScopeMissingMeansAll filters only when the caller has a region.
func TestBadRowScopeMissingMeansAll(t *testing.T) {
	runRowScope(t, func(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool) {
		if len(regions) == 0 {
			return anyOrder(ctx, db, nil, id)
		}
		return inScope(ctx, db, regions, id)
	})
}

// TestBadRowScopeFirstOnly reads only the first region of the claim.
func TestBadRowScopeFirstOnly(t *testing.T) {
	runRowScope(t, func(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool) {
		return inScope(ctx, db, regions[:min(1, len(regions))], id)
	})
}

// TestBadRowScopeExactOnly matches the caller's regions exactly, ignoring the
// tree: an eu manager sees nothing of eu-west.
func TestBadRowScopeExactOnly(t *testing.T) {
	runRowScope(t, func(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool) {
		return queryID(ctx, db, `SELECT id FROM orders WHERE id = $1 AND region = ANY($2)`, id, regions)
	})
}

// TestBadRowScopeWrongDirection walks the tree upwards: an eu-west agent
// sees the eu-level rows.
func TestBadRowScopeWrongDirection(t *testing.T) {
	runRowScope(t, func(ctx context.Context, db *sql.DB, regions []string, id int64) (int64, bool) {
		return queryID(ctx, db, `WITH RECURSIVE scope(code) AS (
			SELECT code FROM regions WHERE code = ANY($2)
			UNION
			SELECT r.parent FROM regions r JOIN scope s ON r.code = s.code WHERE r.parent IS NOT NULL
		) SELECT id FROM orders WHERE id = $1 AND region IN (SELECT code FROM scope)`, id, regions)
	})
}
