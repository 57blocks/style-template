// Package http breaks backend rules on purpose.
// A `// expect: XXX` comment applies to the next line.
package http

import (
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	// expect: BE-001
	"example.com/styletemplate/internal/repository"
)

// Handler talks to the repository directly.
type Handler struct {
	repo *repository.OrderRepository
	log  *slog.Logger
}

// Get leaks the internal error and logs a password.
func (h *Handler) Get(c *gin.Context) {
	password := c.GetHeader("X-Password")
	// expect: BE-004
	h.log.Info("login attempt", "password", password)
	o, err := h.repo.FindByID(c.Request.Context(), "alice", 1)
	if err != nil {
		// expect: BE-005
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, o)
}
