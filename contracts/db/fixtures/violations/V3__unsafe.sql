-- Breaks BE-006 on purpose. `-- expect: XXX` applies to the next line.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

-- expect: BE-006
ALTER TABLE orders ADD COLUMN IF NOT EXISTS region text NOT NULL;

-- expect: BE-006
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders (created_at);

-- expect: BE-006
ALTER TABLE orders DROP COLUMN IF EXISTS status;
