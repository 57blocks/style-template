// Type stubs so these fixtures compile without installing every database
// library BE-001 knows about. Only the import matters to the rule.
declare module "drizzle-orm/node-postgres" {
  export function drizzle(url: string): unknown;
}
