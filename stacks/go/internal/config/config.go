// Package config is the only place that reads the environment (STY-007).
package config

import (
	"fmt"
	"os"
)

// Config holds every setting the service reads from the environment.
type Config struct {
	DatabaseURL string
}

// Load reads the environment once at startup.
func Load() (Config, error) {
	url, ok := os.LookupEnv("DATABASE_URL")
	if !ok {
		return Config{}, fmt.Errorf("DATABASE_URL is not set")
	}
	return Config{DatabaseURL: url}, nil
}
