-- BE-012: the fingerprint (sha256 of the canonical request) stored with the
-- idempotency key, so a reused key with a different request is detected.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_fingerprint text;
