// An entrypoint that branches on "are we under test?". The entrypoint is no
// exception to STY-007: split createApp from main instead (see src/app.ts).
// `// expect: XXX` applies to the next line.
function bootstrap(silent: boolean): void {
  void silent;
}

// expect: STY-007
bootstrap(process.env.NODE_ENV === "test");

// expect: STY-007
if (process.env.NODE_ENV !== "test") {
  bootstrap(false);
}
