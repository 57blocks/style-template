-- BE-018: every order belongs to the caller who created it; reads filter by it.
-- The (owner_id, id) index serves the owner's keyset-paged list.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS owner_id text;

CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_owner_id_id_idx ON orders (owner_id, id);
