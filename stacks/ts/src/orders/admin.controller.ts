// Support endpoints: every route needs the admin role (BE-019).
import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
} from "@nestjs/common";

import { ROLE_ADMIN, Roles } from "../auth/caller.guard.js";
import {
  type OrderDto,
  OrderNotFoundError,
  OrdersService,
} from "./orders.service.js";

@Controller("admin")
@Roles(ROLE_ADMIN)
export class AdminController {
  constructor(private readonly orders: OrdersService) {}

  // Any caller's order.
  @Get("orders/:id")
  async get(@Param("id", ParseIntPipe) id: number): Promise<OrderDto> {
    try {
      return await this.orders.getAny(id);
    } catch (err) {
      if (err instanceof OrderNotFoundError)
        throw new NotFoundException("order not found");
      throw err;
    }
  }
}
