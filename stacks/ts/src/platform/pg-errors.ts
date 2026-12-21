// Postgres error codes the repositories map to domain errors.
const FOREIGN_KEY_VIOLATION = "23503";

// Whether err is Postgres refusing a write because a foreign key doesn't hold.
export function isForeignKeyViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === FOREIGN_KEY_VIOLATION;
}
