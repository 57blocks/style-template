// Package user is the golden example for Go code style.
package user

import (
	"context"
	"fmt"
	"log/slog"

	"example.com/styletemplate/internal/config"
)

// Store persists users.
type Store interface {
	Save(ctx context.Context, name string) error
}

// Service creates users.
type Service struct {
	store Store
	log   *slog.Logger
	cfg   config.Config
}

// NewService wires a Service.
func NewService(store Store, log *slog.Logger, cfg config.Config) *Service {
	return &Service{store: store, log: log, cfg: cfg}
}

// CreateUser saves a user and logs the result.
// TODO(USR-42): validate name length against the product spec.
func (s *Service) CreateUser(ctx context.Context, name string) error {
	if err := s.store.Save(ctx, name); err != nil {
		return fmt.Errorf("save user %q: %w", name, err)
	}
	s.log.InfoContext(ctx, "user created", "name", name)
	return nil
}
