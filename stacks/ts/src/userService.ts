// Golden example for TypeScript code style.
import type { Config } from "./config.js";
import { logger } from "./logger.js";

export interface UserStore {
  save(name: string): Promise<void>;
}

export class UserService {
  constructor(
    private readonly store: UserStore,
    private readonly config: Config,
  ) {}

  // TODO(USR-42): validate name length against the product spec.
  async createUser(name: string): Promise<void> {
    await this.store.save(name);
    logger.info({ user: name }, "user created");
  }
}
