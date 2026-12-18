-- BE-020: the region an order is fulfilled from. Support staff see only the
-- orders of their own region; the region is set by fulfilment, not by the client.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS region text;
