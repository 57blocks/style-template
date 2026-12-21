package runtime

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	orderhttp "example.com/styletemplate/internal/http"
	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

// sloppy is a region handler that skips some of the golden checks.
type sloppy struct {
	repo         *repository.RegionRepository
	db           *sql.DB
	scope        bool // confine writes to the caller's subtree
	protectRoots bool // the covered regions themselves are read-only
	integrity    bool // refuse cycles and deleting regions in use
	upsert       bool // PUT creates or moves; false = plain INSERT
	lock         bool // check and write inside the tree lock
	pause        time.Duration
}

// locked runs fn on a repository bound to the tree lock's transaction when
// s.lock, else straight on the pool.
func (s sloppy) locked(ctx context.Context, fn func(tx *repository.RegionRepository) int) int {
	if !s.lock {
		return fn(s.repo)
	}
	status := http.StatusInternalServerError
	_ = s.repo.InTreeLock(ctx, func(tx *repository.RegionRepository) error {
		status = fn(tx)
		if status >= 300 {
			return errors.New("refused")
		}
		return nil
	})
	return status
}

func (s sloppy) writable(ctx context.Context, repo *repository.RegionRepository, covered []string, code string) bool {
	if !s.scope {
		return true
	}
	sub, _ := repo.Subtree(ctx, covered)
	return slices.Contains(sub, code) && (!s.protectRoots || !slices.Contains(covered, code))
}

func (s sloppy) put(c *gin.Context) {
	ctx, code := c.Request.Context(), c.Param("code")
	var body struct {
		Parent string `json:"parent"`
	}
	if c.ShouldBindJSON(&body) != nil || body.Parent == "" {
		c.Status(http.StatusBadRequest)
		return
	}
	covered := orderhttp.Regions(c)
	c.Status(s.locked(ctx, func(repo *repository.RegionRepository) int {
		sub, _ := repo.Subtree(ctx, covered)
		_, exists, _ := repo.Lookup(ctx, code)
		if s.scope && (!slices.Contains(sub, body.Parent) || (exists && !s.writable(ctx, repo, covered, code))) {
			return http.StatusNotFound
		}
		if s.integrity && exists {
			below, _ := repo.Subtree(ctx, []string{code})
			if slices.Contains(below, body.Parent) {
				return http.StatusConflict
			}
		}
		time.Sleep(s.pause) // the latency between check and write in production
		if !s.upsert {
			if _, err := s.db.ExecContext(ctx, `INSERT INTO regions (code, parent) VALUES ($1, $2)`, code, body.Parent); err != nil {
				return http.StatusInternalServerError
			}
			return http.StatusCreated
		}
		created, err := repo.Upsert(ctx, code, body.Parent)
		switch {
		case err != nil:
			return http.StatusInternalServerError
		case created:
			return http.StatusCreated
		default:
			return http.StatusOK
		}
	}))
}

func (s sloppy) del(c *gin.Context) {
	ctx, code := c.Request.Context(), c.Param("code")
	covered := orderhttp.Regions(c)
	c.Status(s.locked(ctx, func(repo *repository.RegionRepository) int {
		_, exists, _ := repo.Lookup(ctx, code)
		if !exists || !s.writable(ctx, repo, covered, code) {
			return http.StatusNotFound
		}
		if used, _ := repo.InUse(ctx, code); s.integrity && used {
			return http.StatusConflict
		}
		time.Sleep(s.pause)
		if err := repo.Delete(ctx, code); err != nil {
			return http.StatusInternalServerError
		}
		return http.StatusNoContent
	}))
}

func regionHarness(t *testing.T, s sloppy) ordertest.RegionAPI {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	s.repo, s.db = repository.NewRegionRepository(db), db
	gin.SetMode(gin.TestMode)
	router := gin.New()
	admin := router.Group("/admin/regions", orderhttp.RequireCaller(), orderhttp.RequireRole(orderhttp.RoleRegionAdmin))
	admin.PUT("/:code", s.put)
	admin.DELETE("/:code", s.del)
	return ordertest.RegionAPI{
		Send: func(method, code, body string, scopes []string) int {
			req := httptest.NewRequestWithContext(context.Background(), method, "/admin/regions/"+code, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-User-Id", "rae")
			req.Header.Set("X-User-Roles", "region-admin")
			if len(scopes) > 0 {
				req.Header.Set("X-User-Region", strings.Join(scopes, ","))
			}
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			return rec.Code
		},
		Parent: func(code string) (string, bool) {
			var p sql.NullString
			err := db.QueryRowContext(context.Background(), `SELECT parent FROM regions WHERE code = $1`, code).Scan(&p)
			return p.String, !errors.Is(err, sql.ErrNoRows)
		},
		AddOrder: func(region string) {
			_, _ = db.ExecContext(context.Background(), `INSERT INTO orders (status, owner_id, region) VALUES ('new', 'alice', $1)`, region)
		},
	}
}

var golden = sloppy{scope: true, protectRoots: true, integrity: true, upsert: true, lock: true}

// TestBadRegionsNoIntegrity allows cycles and deleting regions in use. BE-021.
func TestBadRegionsNoIntegrity(t *testing.T) {
	s := golden
	s.integrity = false
	ordertest.AssertTreeIntegrity(t, "putRegion", "deleteRegion", regionHarness(t, s))
}

// TestBadRegionsNoScope lets any region admin write anywhere. BE-022.
func TestBadRegionsNoScope(t *testing.T) {
	s := golden
	s.scope = false
	ordertest.AssertScopedWrites(t, "putRegion", "deleteRegion", regionHarness(t, s))
}

// TestBadRegionsRootsWritable lets an admin move or delete the very regions
// they cover, escaping their subtree. BE-022.
func TestBadRegionsRootsWritable(t *testing.T) {
	s := golden
	s.protectRoots = false
	ordertest.AssertScopedWrites(t, "putRegion", "deleteRegion", regionHarness(t, s))
}

// TestBadRegionsInsertNotUpsert creates with a plain INSERT: a repeated PUT
// fails. BE-023.
func TestBadRegionsInsertNotUpsert(t *testing.T) {
	s := golden
	s.upsert = false
	ordertest.AssertNaturallyIdempotent(t, "putRegion", "deleteRegion", regionHarness(t, s))
}

// TestRegionsHarnessIsGolden checks the harness itself with every check on,
// so a failing variant fails because of its one missing check.
func TestRegionsHarnessIsGolden(t *testing.T) {
	api := regionHarness(t, golden)
	ordertest.AssertTreeIntegrity(t, "putRegion", "deleteRegion", api)
}

// TestBadRegionsNoLock checks and writes without the tree lock, with the
// production latency between the two: racing moves both pass the cycle check,
// and a delete races a child's creation. BE-024 must catch it.
func TestBadRegionsNoLock(t *testing.T) {
	s := golden
	s.lock, s.pause = false, 50*time.Millisecond
	ordertest.AssertConcurrentTreeWrites(t, "putRegion", "deleteRegion", regionHarness(t, s))
}

// TestRegionsHarnessLockedWithPause is the same pause with the lock on, and
// must pass: what makes the difference is the lock, not luck.
func TestRegionsHarnessLockedWithPause(t *testing.T) {
	s := golden
	s.pause = 50 * time.Millisecond
	ordertest.AssertConcurrentTreeWrites(t, "putRegion", "deleteRegion", regionHarness(t, s))
}
