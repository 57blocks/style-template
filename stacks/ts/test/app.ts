// Starts the real AppModule, guard included, for the API tests; only the
// database pool is the test's.
import { Test } from "@nestjs/testing";
import { Pool } from "pg";

import { AppModule } from "../src/app.module.js";

// Listens on a free port, runs run with the app's URL, and closes the app
// whatever run does.
export async function withAppUrl(
  pool: Pool,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Pool)
    .useValue(pool)
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0);
  try {
    await run(await app.getUrl());
  } finally {
    await app.close();
  }
}
