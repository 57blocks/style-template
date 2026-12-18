// Command expire-idempotency-keys runs the key cleanup job once and exits.
// The scheduler in contracts/deploy/jobs.yaml runs it; see internal/jobs.
package main

import (
	"context"
	"database/sql"
	"log/slog"
	"os"

	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" database/sql driver

	"example.com/styletemplate/internal/config"
	"example.com/styletemplate/internal/jobs"
	"example.com/styletemplate/internal/service"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if err := run(context.Background(), log); err != nil {
		log.Error("expire-idempotency-keys failed", "err", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err //nolint:wrapcheck // STY-004: config.Load's message already names the missing setting.
	}
	db, err := sql.Open("pgx", cfg.DatabaseURL)
	if err != nil {
		return err //nolint:wrapcheck // STY-004: top level; the error is logged as is.
	}
	defer func() { _ = db.Close() }() //nolint:errcheck // STY-004: process exit follows.
	res, err := jobs.ExpireIdempotencyKeys(ctx, db, service.IdempotencyTTL, 1000)
	if err != nil {
		return err //nolint:wrapcheck // STY-004: the job wraps its own errors.
	}
	log.InfoContext(ctx, "expire-idempotency-keys done", "ran", res.Ran, "released", res.Released)
	return nil
}
