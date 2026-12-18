// Breaks STY-012, STY-013 and STY-014 on purpose; each `expect:` marker
// applies to the next line.

export type Status = "open" | "paid" | "void";

export function label(n: number): string {
  // expect: STY-012
  return n > 0 ? "positive" : n < 0 ? "negative" : "zero";
}

export function retryDelay(attempt: number): number {
  // expect: STY-013
  return attempt * 250;
}

export function describe(status: Status): string {
  // expect: STY-014
  switch (status) {
    case "open":
      return "open";
    case "paid":
      return "paid";
  }
  return "unknown";
}

export function parity(n: number): string {
  // expect: STY-014
  switch (n % 2) {
    case 0:
      return "even";
  }
  return "odd";
}

// What the rules accept: names for numbers, one branch per function, every case handled.
const RETRY_STEP_MS = 250;

export function retryDelayNamed(attempt: number): number {
  return attempt * RETRY_STEP_MS;
}

export function describeAll(status: Status): string {
  switch (status) {
    case "open":
      return "open";
    case "paid":
      return "paid";
    case "void":
      return "void";
  }
}
