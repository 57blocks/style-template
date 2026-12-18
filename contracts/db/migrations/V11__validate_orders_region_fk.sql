-- BE-024: check the existing rows against orders_region_fkey (V10). VALIDATE
-- takes only a SHARE UPDATE EXCLUSIVE lock, so reads and writes go on, and
-- validating an already valid constraint is a no-op, so it can run again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE orders VALIDATE CONSTRAINT orders_region_fkey;
COMMIT;
