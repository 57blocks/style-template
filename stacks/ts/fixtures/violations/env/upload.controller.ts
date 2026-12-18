// STY-007 outside the config module: a reasoned exception, an empty one, and none.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
function Throttle(limit: number): MethodDecorator {
  return () => {
    void limit;
  };
}

export class UploadController {
  // STY-007: a decorator argument is evaluated at module load, before the config module is injected.
  // expect-clean: STY-007
  @Throttle(Number(process.env.UPLOAD_RATE_LIMIT ?? 60))
  upload(): string {
    // STY-007:
    // expect: STY-007
    const region = process.env.AWS_REGION ?? "";
    // expect: STY-007
    return `${region}:${process.env.BUCKET ?? ""}`;
  }
}
