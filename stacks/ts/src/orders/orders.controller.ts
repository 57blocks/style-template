// Transport layer: depends on services only (BE-001).
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UnprocessableEntityException,
} from "@nestjs/common";

import { Caller } from "../auth/caller.guard.js";
import {
  type CreateOrder,
  DEFAULT_PAGE_SIZE,
  IdempotencyKeyReusedError,
  InvalidPageError,
  type OrderDto,
  OrderNotFoundError,
  type OrderPage,
  OrdersService,
} from "./orders.service.js";

@Controller("orders")
export class OrdersController {
  private readonly logger = new Logger(OrdersController.name);

  constructor(private readonly orders: OrdersService) {}

  // Errors are logged in full and answered with a fixed public message (BE-005).
  @Get(":id")
  async get(
    @Caller() caller: string,
    @Param("id", ParseIntPipe) id: number,
  ): Promise<OrderDto> {
    try {
      return await this.orders.get(caller, id);
    } catch (err) {
      if (err instanceof OrderNotFoundError) {
        throw new NotFoundException("order not found");
      }
      this.logger.error({ orderId: id, err }, "get order failed");
      throw err;
    }
  }

  // The Idempotency-Key header is required and passed through to the
  // repository, so a retried request returns the first order (BE-010); the
  // same key with another body is 422 (BE-012).
  @Post()
  async create(
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Caller() caller: string,
    @Body() body: unknown,
  ): Promise<OrderDto> {
    if (idempotencyKey === undefined || idempotencyKey === "") {
      throw new BadRequestException("Idempotency-Key header is required");
    }
    const req = parseCreateOrder(body);
    try {
      return await this.orders.create(caller, idempotencyKey, req);
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) {
        throw new UnprocessableEntityException(
          "Idempotency-Key was already used with a different request",
        );
      }
      throw err;
    }
  }

  // GET /orders?limit=&after= (BE-016): limit defaults to DEFAULT_PAGE_SIZE and
  // may not exceed MAX_PAGE_SIZE; after is the previous page's nextAfter.
  @Get()
  async list(
    @Caller() caller: string,
    @Query("limit") limit: string | undefined,
    @Query("after") after: string | undefined,
  ): Promise<OrderPage> {
    try {
      return await this.orders.list(
        caller,
        intParam(limit) ?? DEFAULT_PAGE_SIZE,
        intParam(after) ?? 0,
      );
    } catch (err) {
      if (err instanceof InvalidPageError) {
        throw new BadRequestException(
          "limit must be between 1 and 100, after must be >= 0",
        );
      }
      throw err;
    }
  }
}

// A query parameter as an integer: undefined when absent, NaN when not an integer.
function intParam(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  return /^-?\d+$/.test(v) ? Number(v) : Number.NaN;
}

function parseCreateOrder(body: unknown): CreateOrder {
  const customerId = (body as { customerId?: unknown } | null)?.customerId;
  if (
    typeof customerId !== "number" ||
    !Number.isInteger(customerId) ||
    customerId <= 0
  ) {
    throw new BadRequestException(
      'body must be {"customerId": <positive integer>}',
    );
  }
  return { customerId };
}
