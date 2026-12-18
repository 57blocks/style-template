// The process entrypoint: build the app and listen. It has no test branch:
// tests never import it, they build the app themselves (createApp with
// logger: false, or Test.createTestingModule to override providers).
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = await createApp({ logger: ["log", "warn", "error"] });
await app.listen(config.port);
