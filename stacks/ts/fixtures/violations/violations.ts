// Breaks one style rule per marked line, on purpose.
// A `// expect: STY-xxx` comment applies to the next line.
// expect: STY-002
import { logger } from "../../src/logger.js";
import type { Config } from "../../src/config.js";

// expect: STY-003
export function Get_user(cfg: Config): string {
  return cfg.databaseUrl;
}

async function save(): Promise<void> {
  logger.info({}, "saved");
}

export function dropError(): void {
  // expect: STY-005
  save();
}

export function sayHello(): void {
  // expect: STY-006
  console.log("hello");
}

export function readEnv(): string | undefined {
  // expect: STY-007
  return process.env.HOME;
}

// expect: STY-009
export function untyped(x: number): any {
  return x;
}

export function suppressed(): void {
  // expect: STY-004
  // eslint-disable-next-line no-console
  console.log("x");
}

// expect: STY-010
// TODO fix this later
export function later(): void {}

// expect: STY-008
export function complexBranching(a: number, b: number, c: number): number {
  let n = 0;
  if (a > 0) {
    if (b > 0) {
      if (c > 0) n++;
      else if (c < -10) n--;
      else if (c < -20) n -= 2;
    } else if (b < -10) {
      for (let i = 0; i < a; i++) {
        if (i % 2 === 0 && i % 3 === 0) n += i;
        else if (i % 5 === 0) n -= i;
      }
    }
  } else if (a < -5) {
    n = 7;
  }
  return n;
}
