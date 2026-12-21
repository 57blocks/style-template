// A structured logger for code Nest doesn't construct, such as UserService:
// each entry is one JSON line on stdout. Nest-managed classes use Nest's
// Logger. It stays its own module because the lint fixtures import it.
export const logger = {
  info(fields: Record<string, unknown>, msg: string): void {
    process.stdout.write(
      `${JSON.stringify({ level: "info", msg, ...fields })}\n`,
    );
  },
};
