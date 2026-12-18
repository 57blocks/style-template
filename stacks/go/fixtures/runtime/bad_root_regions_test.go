package runtime

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository/ordertest"
)

// TestBadRootRegionsUpsert creates roots with an upsert that never looks at
// the existing row (a code that lives under a parent is silently moved to the
// top) and deletes them with a plain DELETE (any region, sub-regions included;
// a region in use is a 500, not a 409). BE-021 must catch both.
func TestBadRootRegionsUpsert(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	ordertest.ResetRegions(t, db)
	gin.SetMode(gin.TestMode)
	sloppyRoot := gin.New()
	sloppyRoot.PUT("/admin/root-regions/:code", func(c *gin.Context) {
		var created bool
		err := db.QueryRowContext(c.Request.Context(),
			`INSERT INTO regions (code, parent) VALUES ($1, NULL) ON CONFLICT (code) DO UPDATE SET parent = NULL RETURNING (xmax = 0)`,
			c.Param("code")).Scan(&created)
		switch {
		case err != nil:
			c.Status(http.StatusBadRequest)
		case created:
			c.Status(http.StatusCreated)
		default:
			c.Status(http.StatusOK)
		}
	})
	sloppyRoot.DELETE("/admin/root-regions/:code", func(c *gin.Context) {
		res, err := db.ExecContext(c.Request.Context(), `DELETE FROM regions WHERE code = $1`, c.Param("code"))
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			c.Status(http.StatusNotFound)
			return
		}
		c.Status(http.StatusNoContent)
	})
	send := func(method string) func(code string) int {
		return func(code string) int {
			rec := httptest.NewRecorder()
			sloppyRoot.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), method, "/admin/root-regions/"+code, nil))
			return rec.Code
		}
	}
	roots := ordertest.RootAPI{Put: send(http.MethodPut), Delete: send(http.MethodDelete)}
	ordertest.AssertRootRegionWrites(t, "putRootRegion", "deleteRootRegion", roots, regionHarness(t, golden))
}
