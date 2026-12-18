// Lock-unsafe DDL in a Sequelize migration (BE-006). `// expect: XXX` applies to
// the next line; `// expect-clean: XXX` means it must not fire there.
import type { QueryInterface } from "sequelize";

export async function up(queryInterface: QueryInterface): Promise<void> {
  await queryInterface.sequelize.query("SET lock_timeout = '5s'");
  // expect: BE-006
  await queryInterface.addIndex("orders", ["status"]);
  // expect-clean: BE-006
  await queryInterface.addIndex("orders", ["region"], { concurrently: true });
  // expect: BE-006
  await queryInterface.changeColumn("orders", "region", { type: "TEXT", allowNull: false });
  // expect: BE-006
  await queryInterface.addColumn("orders", "channel", { type: "TEXT", allowNull: false });
  // expect-clean: BE-006
  await queryInterface.addColumn("orders", "source", { type: "TEXT", allowNull: false, defaultValue: "web" });
  // expect: BE-006
  await queryInterface.addConstraint("orders", { fields: ["customer_id"], type: "foreign key", references: { table: "customers", field: "id" } });
}
