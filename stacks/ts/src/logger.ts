// Minimal structured logger stand-in; a real service would use pino.
export const logger = {
  info(fields: Record<string, unknown>, msg: string): void {
    process.stdout.write(
      `${JSON.stringify({ level: "info", msg, ...fields })}\n`,
    );
  },
};
