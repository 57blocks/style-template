-- BE-024: an order's region must exist, so deleting a region can't race an
-- order being filed into it. NOT VALID: the constraint applies to new writes
-- at once without scanning (and locking) the existing rows; V11 validates them.
-- Postgres has no ADD CONSTRAINT IF NOT EXISTS, so the DO block makes the
-- migration safe to run again.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_region_fkey') THEN
        ALTER TABLE orders
            ADD CONSTRAINT orders_region_fkey FOREIGN KEY (region) REFERENCES regions (code) NOT VALID;
    END IF;
END
$$;
