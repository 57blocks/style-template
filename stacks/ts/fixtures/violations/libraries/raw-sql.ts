// Breaks BE-002 on purpose with each library's raw SQL entry points.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
import { sql as drizzleSql } from "drizzle-orm";
import type { Knex } from "knex";
import { type Kysely, sql } from "kysely";
import type postgres from "postgres";
import { literal } from "sequelize";
import type { DataSource } from "typeorm";

const ORDER_COLUMNS = "id, status";

// Prisma's client is generated per schema; these are the two calls that matter.
declare const Prisma: { raw(query: string): unknown };
interface PrismaClient {
  $queryRaw(query: unknown): Promise<unknown[]>;
  $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
}

export async function raw(knex: Knex, db: Kysely<unknown>, pg: postgres.Sql, prisma: PrismaClient, typeorm: DataSource, id: string, column: string): Promise<unknown[]> {
  return [
    // expect: BE-002
    await knex("orders").whereRaw(`id = '${id}'`),
    // expect-clean: BE-002
    await knex("orders").whereRaw("id = ?", [id]),
    // expect: BE-002
    await knex("orders").orderByRaw(`${column} desc`),
    // expect: BE-002
    await sql`select * from orders ${sql.raw(`order by ${column}`)}`.execute(db),
    // expect-clean: BE-002
    await sql`select * from orders where id = ${id}`.execute(db),
    // expect: BE-002
    sql.lit(`${column}`),
    // expect: BE-002
    drizzleSql.raw(`select * from orders where id = '${id}'`),
    // expect: BE-002
    await pg.unsafe(`select * from orders where id = '${id}'`),
    // expect-clean: BE-002
    await pg`select * from orders where id = ${id}`,
    // expect: BE-002
    literal(`status = '${id}'`),
    // expect: BE-002
    await typeorm.createQueryBuilder().select(ORDER_COLUMNS).from("orders", "o").where(`o.id = '${id}'`).getRawMany(),
    // expect-clean: BE-002
    await typeorm.createQueryBuilder().select(ORDER_COLUMNS).from("orders", "o").where("o.id = :id", { id }).getRawMany(),
    // expect: BE-002
    await prisma.$queryRaw(Prisma.raw(`select * from orders where id = '${id}'`)),
    // expect-clean: BE-002
    await prisma.$queryRaw`select * from orders where id = ${id}`,
  ];
}

// A generic tagged template binds its values like a plain one: tree-sitter reads
// sql<string>`…` as comparisons, which must not look like concatenation.
export function typed(db: Kysely<unknown>, email: string): unknown {
  // expect-clean: BE-002
  return sql<string>`lower(${email})`.execute(db);
}
