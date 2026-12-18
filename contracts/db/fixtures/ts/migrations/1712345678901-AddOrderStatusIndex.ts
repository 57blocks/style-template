// A TypeORM migration: its DDL is SQL text in queryRunner.query(), which
// check-sql takes out and gives to squawk (BE-006). Not an ast-grep fixture.
import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddOrderStatusIndex1712345678901 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET lock_timeout = '5s'`);
    await queryRunner.query(`SET statement_timeout = '60s'`);
    await queryRunner.query(`CREATE INDEX "IDX_orders_status" ON "orders" ("status")`);
  }
}
