// A test kept next to the code (`*-test.ts`): test-only relaxations apply.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
const cases = new Map<string, number>([["a", 1]]);

export function runCases(): void {
  // expect-clean: STY-006
  console.log("running cases");
  // expect-clean: STY-009
  const first = cases.get("a")!;
  // expect: STY-011
  console.log(`first ${String(first)} of ${cases}`);
}
