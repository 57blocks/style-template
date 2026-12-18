// STY-003 on names a codebase doesn't choose, and STY-011.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.

// A decorator factory is PascalCase by convention.
// expect-clean: STY-003
export function IsShortText(): PropertyDecorator {
  return () => undefined;
}

// A payload whose field names come from an external protocol and an SDK.
export interface KernelCall {
  // expect-clean: STY-003
  pay_to: string;
  // expect-clean: STY-003
  TagKey: string;
  // expect-clean: STY-003
  RRF_WEIGHT_BM25: number;
}

// A DTO class whose fields are environment variables and wire fields.
export class JobEnv {
  // expect-clean: STY-003
  NODE_ENV = "production";
  // expect-clean: STY-003
  job_id = "";

  // Methods are ours: still camelCase.
  // expect: STY-003
  load_job(): string {
    return this.job_id;
  }
}

// Nest options and DTOs are classes filled from object literals.
export class ContextOptions {
  logger = false;
}
export function makeContext(options: ContextOptions): boolean {
  return options.logger;
}
// expect-clean: STY-009
export const quiet = makeContext({ logger: false });

// A constructor built by a factory is used like a class, so it is named like one.
class GeneratedClient {
  readonly name = "credentials";
}
function makeClientConstructor(): typeof GeneratedClient {
  return GeneratedClient;
}
// expect-clean: STY-003
export const CredentialsClient = makeClientConstructor();

// A constant holding a function is a function: camelCase or PascalCase, not UPPER_CASE.
// expect: STY-003
export const NOT_FOUND = (): number => 404;

// Our own functions are still camelCase.
// expect: STY-003
export function load_kernel_call(): KernelCall {
  return { pay_to: "", TagKey: "", RRF_WEIGHT_BM25: 0 };
}

// STY-011: an object in a template string prints "[object Object]".
export function describe(call: KernelCall): string {
  // expect: STY-011
  return `call ${call}`;
}
