-- BE-020: regions form a tree. A caller scoped to a region sees its whole
-- subtree (an "eu" manager sees eu-west and eu-central), never its parent.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS regions (
    code text PRIMARY KEY,
    parent text REFERENCES regions (code)
);

CREATE INDEX CONCURRENTLY IF NOT EXISTS regions_parent_idx ON regions (parent);

INSERT INTO regions (code, parent) VALUES
    ('eu', NULL),
    ('us', NULL),
    ('eu-west', 'eu'),
    ('eu-central', 'eu'),
    ('us-east', 'us')
ON CONFLICT (code) DO NOTHING;
