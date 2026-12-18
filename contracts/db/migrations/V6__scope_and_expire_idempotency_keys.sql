-- BE-013: an idempotency key is unique per caller, not globally: two callers
-- may pick the same key. BE-014: keys older than their TTL are released by a
-- cleanup job, which scans by created_at among rows that still hold a key.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_scope text;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS orders_idempotency_scope_key_idx
    ON orders (idempotency_scope, idempotency_key);

CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_idempotency_created_at_idx
    ON orders (created_at) WHERE idempotency_key IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS orders_idempotency_key_idx;
