"""Scheduled jobs declared in contracts/deploy/jobs.yaml. Each run takes a Postgres
advisory lock first and skips when another run holds it (BE-015)."""
