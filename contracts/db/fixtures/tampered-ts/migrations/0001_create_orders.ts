// expect: BE-007 (this file was edited after its checksum was locked)
// A kysely migration. Applied migrations are immutable whatever language they are written in.
import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`SET lock_timeout = '5s'`.execute(db);
  await db.schema.createTable("orders").addColumn("id", "bigserial", (c) => c.primaryKey()).execute();
  // Added after the migration was applied: environments that ran it never get this table.
  await db.schema.createTable("order_notes").addColumn("id", "bigserial", (c) => c.primaryKey()).execute();
}
