// Package httpx builds the only HTTP clients the service uses: every outbound
// call goes through one, so none runs without a timeout.
package httpx

import (
	"net/http"
	"time"
)

// NewClient returns a client with a total request timeout.
func NewClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout}
}
