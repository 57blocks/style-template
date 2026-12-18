// Builds the application. The caller decides how it logs: the process
// entrypoint passes a real logger, a test passes `false`. Nothing in here asks
// whether it runs under test (STY-007: no NODE_ENV branch in production code).
import type { INestApplication, LogLevel } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

import { AppModule } from "./app.module.js";

export interface AppOptions {
  logger: false | LogLevel[];
}

export function createApp(options: AppOptions): Promise<INestApplication> {
  return NestFactory.create(AppModule, { logger: options.logger });
}
