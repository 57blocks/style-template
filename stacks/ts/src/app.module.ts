// The application module: every controller, with the auth guard applied to
// all of them (BE-017). Tests load this module, so they test this wiring.
import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Pool } from "pg";

import { CallerGuard } from "./auth/caller.guard.js";
import { loadConfig } from "./config.js";
import { AdminController } from "./orders/admin.controller.js";
import { OrdersController } from "./orders/orders.controller.js";
import { OrdersRepository } from "./orders/orders.repository.js";
import { OrdersService } from "./orders/orders.service.js";
import { SupportController } from "./orders/support.controller.js";
import { PaymentsController } from "./payments/payments.controller.js";
import { PaymentsRepository } from "./payments/payments.repository.js";
import { PaymentsService } from "./payments/payments.service.js";
import {
  RegionsController,
  RootRegionsController,
} from "./regions/regions.controller.js";
import { RegionsRepository } from "./regions/regions.repository.js";
import { RegionsService } from "./regions/regions.service.js";

@Module({
  controllers: [
    OrdersController,
    AdminController,
    SupportController,
    RegionsController,
    RootRegionsController,
    PaymentsController,
  ],
  providers: [
    OrdersService,
    OrdersRepository,
    RegionsService,
    RegionsRepository,
    PaymentsService,
    PaymentsRepository,
    {
      provide: Pool,
      useFactory: () =>
        new Pool({ connectionString: loadConfig().databaseUrl }),
    },
    { provide: APP_GUARD, useClass: CallerGuard },
  ],
})
export class AppModule {}
