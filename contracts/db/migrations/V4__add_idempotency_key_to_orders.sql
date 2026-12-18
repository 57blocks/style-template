-- BE-009: createOrder is idempotent per client-supplied key. The unique index
-- makes a repeated request a no-op (INSERT ... ON CONFLICT DO NOTHING).
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS orders_idempotency_key_idx ON orders (idempotency_key);
