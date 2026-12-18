// Breaks backend rules on purpose. `// expect: XXX` applies to the next line.
import {
  Body,
  Controller,
  InternalServerErrorException,
  Logger,
  Param,
  Post,
} from "@nestjs/common";
// expect: BE-001
import { Pool } from "pg";

@Controller("orders")
export class OrdersController {
  private readonly logger = new Logger(OrdersController.name);

  constructor(private readonly pool: Pool) {}

  @Post(":status")
  async byStatus(@Param("status") status: string): Promise<unknown[]> {
    // expect: BE-002
    const result = await this.pool.query(`SELECT id FROM orders WHERE status = '${status}'`);
    return result.rows;
  }

  @Post("login")
  async login(@Body() body: { user: string; password: string }): Promise<void> {
    const { password } = body;
    // expect: BE-004
    this.logger.log({ user: body.user, password }, "login attempt");
    try {
      // expect: BE-003
      await fetch("https://auth.example.com");
    } catch (err) {
      // expect: BE-005
      throw new InternalServerErrorException((err as Error).message);
    }
  }
}
