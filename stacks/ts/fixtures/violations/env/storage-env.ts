// A config module named for what it configures (`*-env.ts`): reading the environment is its job.
// `// expect-clean: XXX` means the rule must not fire on the next line.
export function storageBucket(): string {
  // expect-clean: STY-007
  return process.env.RESULT_BUCKET ?? "";
}
