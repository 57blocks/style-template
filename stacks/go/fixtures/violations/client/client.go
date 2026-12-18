// Package client breaks backend rules on purpose.
package client

import (
	"fmt"
	"net/http"
)

// Fetch uses a client with no timeout.
func Fetch(url string) (*http.Response, error) {
	// expect: BE-003
	c := &http.Client{}
	resp, err := c.Get(url)
	if err != nil {
		return nil, fmt.Errorf("fetch: %w", err)
	}
	return resp, nil
}

// FetchDefault uses the package-level helper, which has no timeout.
func FetchDefault(url string) (*http.Response, error) {
	// expect: BE-003
	resp, err := http.Get(url)
	if err != nil {
		return nil, fmt.Errorf("fetch: %w", err)
	}
	return resp, nil
}
