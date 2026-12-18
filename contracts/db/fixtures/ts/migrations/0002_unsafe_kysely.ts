// Lock-unsafe DDL in a kysely migration (BE-006), the TypeScript side of
// contracts/db/fixtures/violations. `// expect: XXX` applies to the next line.
import { type Kysely } from "kysely";

// expect: BE-006
export async function up(db: Kysely<unknown>): Promise<void> {
  // An existing table: a plain index build blocks writes until it is done.
  // expect: BE-006
  await db.schema.createIndex("settlements_catalog_key_idx").on("settlements").column("catalog_key").execute();

  // Validates every row while holding a lock on both tables.
  // expect: BE-006
  await db.schema
    .alterTable("settlements")
    .addForeignKeyConstraint("settlements_server_fk", ["server_id"], "resource_server", ["id"])
    .execute();

  // A full scan under an ACCESS EXCLUSIVE lock.
  // expect: BE-006
  await db.schema.alterTable("resource_server").alterColumn("owner_id", (c) => c.setNotNull()).execute();

  // Rewrites the whole table.
  // expect: BE-006
  await db.schema.alterTable("settlements").alterColumn("amount", (c) => c.setDataType("numeric")).execute();
}
