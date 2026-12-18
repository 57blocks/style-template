// Support endpoints: the support role, and only the agent's own region (BE-019, BE-020).
import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
} from "@nestjs/common";

import { CallerRegions, ROLE_SUPPORT, Roles } from "../auth/caller.guard.js";
import {
  type OrderDto,
  OrderNotFoundError,
  OrdersService,
} from "./orders.service.js";

@Controller("support")
@Roles(ROLE_SUPPORT)
export class SupportController {
  constructor(private readonly orders: OrdersService) {}

  // An order in the caller's scope; out of scope is 404, like a missing one.
  @Get("orders/:id")
  async get(
    @CallerRegions() regions: string[],
    @Param("id", ParseIntPipe) id: number,
  ): Promise<OrderDto> {
    try {
      return await this.orders.getInRegion(regions, id);
    } catch (err) {
      if (err instanceof OrderNotFoundError)
        throw new NotFoundException("order not found");
      throw err;
    }
  }
}
