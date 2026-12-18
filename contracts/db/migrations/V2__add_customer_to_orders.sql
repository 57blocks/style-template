-- BE-006: a new column on a live table is added as nullable (no table rewrite,
-- no long lock); a backfill and a NOT NULL constraint come in later migrations.
-- The index is built CONCURRENTLY so writes keep flowing.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id bigint;

CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_id_idx ON orders (customer_id);
