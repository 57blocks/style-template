// Safe kysely DDL that BE-006 must leave alone: an index on a table created in
// the same migration is built before anyone can write to it.
// `// expect-clean: XXX` means the rule must not fire on the next line.
import { sql, type Kysely } from "kysely";

// expect-clean: BE-006
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`SET lock_timeout = '5s'`.execute(db);
  await db.schema.createTable("settlements").addColumn("catalog_key", "text").execute();
  // expect-clean: BE-006
  await db.schema.createIndex("settlements_catalog_key_idx").on("settlements").column("catalog_key").execute();
}
