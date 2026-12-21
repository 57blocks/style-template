// Paging every list operation shares: limit's default and maximum, as
// contracts/api/openapi.yaml declares them.
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

// A list request the service refuses: a limit or cursor out of bounds, or a
// filter or sort the operation doesn't accept.
export class InvalidPageError extends Error {}

// Whether limit lies within 1..MAX_PAGE_SIZE.
export function validLimit(limit: number): boolean {
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_PAGE_SIZE;
}

// A query parameter as an integer: undefined when absent, NaN when not an integer.
export function intParam(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
}
