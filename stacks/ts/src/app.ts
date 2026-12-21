// Builds the application from what its caller passes in: the process
// entrypoint passes the loaded config and a real logger. Tests don't come
// through here; they load AppModule with their own Pool (test/app.ts). Nothing
// in here reads the environment or asks whether it runs under test.
import type { INestApplication, LogLevel } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

import { AppModule, DATABASE_URL_TOKEN } from "./app.module.js";

export interface AppOptions {
  logger: false | LogLevel[];
  databaseUrl: string;
}

export function createApp(options: AppOptions): Promise<INestApplication> {
  return NestFactory.create(
    {
      module: AppModule,
      providers: [
        { provide: DATABASE_URL_TOKEN, useValue: options.databaseUrl },
      ],
    },
    { logger: options.logger },
  );
}
