// The process entrypoint: load the config once, build the app and listen. It
// has no test branch: tests never import it, they load AppModule themselves
// through Test.createTestingModule, with their own Pool (test/app.ts).
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = await createApp({
  logger: ["log", "warn", "error"],
  databaseUrl: config.databaseUrl,
});
await app.listen(config.port);
