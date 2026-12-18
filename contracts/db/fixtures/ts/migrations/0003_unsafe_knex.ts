// Lock-unsafe DDL in a Knex migration (BE-006). `// expect: XXX` applies to the
// next line; `// expect-clean: XXX` means it must not fire there.
import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.raw("SET lock_timeout = '5s'");
  await knex.schema.alterTable("orders", (t) => {
    // expect: BE-006
    t.index(["status"]);
    // expect: BE-006
    t.string("region").notNullable().alter();
    // expect: BE-006
    t.string("channel").notNullable();
    // expect-clean: BE-006
    t.string("source").notNullable().defaultTo("web");
    // expect: BE-006
    t.foreign("customer_id").references("customers.id");
  });
  await knex.schema.createTable("refunds", (t) => {
    t.string("id").primary();
    // expect-clean: BE-006
    t.string("order_id").notNullable().references("orders.id");
    // expect-clean: BE-006
    t.index(["order_id"]);
  });
}
