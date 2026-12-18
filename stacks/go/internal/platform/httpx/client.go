// Package httpx builds the only HTTP clients the service uses (BE-003).
package httpx

import (
	"net/http"
	"time"
)

// NewClient returns a client with a total request timeout.
func NewClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout}
}
