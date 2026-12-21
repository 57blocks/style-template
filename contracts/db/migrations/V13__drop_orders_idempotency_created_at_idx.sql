-- Idempotency keys stay on the order they created and are never released, so
-- nothing scans orders by created_at among rows that hold a key.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

DROP INDEX CONCURRENTLY IF EXISTS orders_idempotency_created_at_idx;
