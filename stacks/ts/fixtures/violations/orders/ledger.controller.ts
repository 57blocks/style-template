// BE-001 beyond pg: query builders and ORMs are the database too. A type-only
// import from a repository is not a dependency on it, so it stays clean.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
import { Controller, Get } from "@nestjs/common";
// expect: BE-001
import { Kysely } from "kysely";
// expect: BE-001
import { drizzle } from "drizzle-orm/node-postgres";

// expect-clean: BE-001
import type { OrderRow } from "./orders.repository.js";

@Controller("ledger")
export class LedgerController {
  constructor(private readonly db: Kysely<{ orders: OrderRow }>) {}

  @Get()
  describe(): string {
    return `${String(this.db)} ${String(drizzle)}`;
  }
}
