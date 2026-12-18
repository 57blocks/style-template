package runtime

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"

	"example.com/styletemplate/internal/repository"
	"example.com/styletemplate/internal/repository/ordertest"
)

// TestBadKeyExpiryComparisonReversed runs the expiry contract against a
// cleanup job with its comparison the wrong way round (created_at > now() -
// ttl): it releases the live keys and keeps the expired ones. BE-014 must
// catch it.
func TestBadKeyExpiryComparisonReversed(t *testing.T) {
	db, _ := ordertest.Open(t, os.Getenv("STYLE_TEST_DATABASE_URL"))
	ordertest.Reset(t, db)
	repo := repository.NewOrderRepository(db)
	ctx := context.Background()
	ordertest.AssertKeyExpiry(t, "createOrder", 24*time.Hour, ordertest.Expiry{
		Create: func(key string) string {
			id, err := repo.Create(ctx, "alice", key, "fingerprint", 1)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			return strconv.FormatInt(id, 10)
		},
		Age: func(key string, by time.Duration) {
			_, _ = db.ExecContext(ctx, `UPDATE orders SET created_at = now() - make_interval(secs => $1) WHERE idempotency_key = $2`, by.Seconds(), key)
		},
		Expire: func(ttl time.Duration) {
			_, _ = db.ExecContext(ctx, `UPDATE orders SET idempotency_scope = NULL, idempotency_key = NULL, idempotency_fingerprint = NULL
				WHERE idempotency_key IS NOT NULL AND created_at > now() - make_interval(secs => $1)`, ttl.Seconds())
		},
		Stored: storedCount(db),
	})
}
