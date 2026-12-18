package runtime

import (
	"context"
	"net/http"
	"os"
	"strconv"
	"testing"

	"github.com/gin-gonic/gin"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

// listHandler lists with whatever limit the request asks for, falling back to
// defaultLimit; the bad variants below differ only in that fallback and in
// whether they check the maximum.
func listHandler(repo *repository.OrderRepository, defaultLimit int, checkMax bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		limit := defaultLimit
		if v := c.Query("limit"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || (checkMax && n > 100) {
				c.Status(http.StatusBadRequest)
				return
			}
			limit = n
		}
		after, _ := strconv.ParseInt(c.DefaultQuery("after", "0"), 10, 64)
		if after < 0 {
			c.Status(http.StatusBadRequest)
			return
		}
		rows, err := repo.ListWithItems(context.Background(), "alice", limit, after)
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		items := make([]gin.H, 0, len(rows))
		for _, r := range rows {
			items = append(items, gin.H{"id": r.ID})
		}
		var next *int64
		if len(rows) == limit {
			next = &rows[len(rows)-1].ID
		}
		c.JSON(http.StatusOK, gin.H{"items": items, "nextAfter": next})
	}
}

func runPaging(t *testing.T, defaultLimit int, checkMax bool) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/orders", listHandler(repository.NewOrderRepository(db), defaultLimit, checkMax))
	ordertest.AssertPageBounds(t, "listOrders", 100, 20,
		func(n int) { ordertest.SeedOrders(t, db, n) },
		func(query string) ordertest.PageResponse {
			return ordertest.GetPage(router, "/orders", ordertest.Alice, query)
		})
}

// TestBadPagingNoMaximum accepts any limit: one request can read the whole
// table. BE-016 must catch it.
func TestBadPagingNoMaximum(t *testing.T) { runPaging(t, 20, false) }

// TestBadPagingNoDefault returns everything when the client sends no limit,
// which is what most clients do. BE-016 must catch it.
func TestBadPagingNoDefault(t *testing.T) { runPaging(t, 1_000_000, true) }
