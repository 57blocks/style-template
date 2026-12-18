// Authentication and roles (BE-017, BE-019): a global guard, so every route
// needs a caller unless it is marked @Public(), and the roles in @Roles(...).
// X-User-Id and X-User-Roles stand in for a real auth scheme.
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";

const PUBLIC = "public-route";
const ROLES = "required-roles";

export const ROLE_ADMIN = "admin";
export const ROLE_SUPPORT = "support";

// The roles a controller or route requires (BE-019); the spec lists the same
// roles in its x-roles. A signed-in caller without them gets 403.
export const Roles = (...roles: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES, roles);

// Opts a route out of the guard. It must also be `security: []` with an
// x-public-reason in contracts/api/openapi.yaml.
export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(PUBLIC, true);

interface CallerRequest {
  headers: Record<string, string | string[] | undefined>;
  caller?: string;
  regions?: string[];
}

@Injectable()
export class CallerGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(
      PUBLIC,
      [context.getHandler(), context.getClass()],
    );
    if (isPublic === true) return true;
    const req = context.switchToHttp().getRequest<CallerRequest>();
    const caller = req.headers["x-user-id"];
    if (typeof caller !== "string" || caller === "") {
      throw new UnauthorizedException();
    }
    req.caller = caller;
    const region = req.headers["x-user-region"];
    req.regions = (typeof region === "string" ? region : "")
      .split(",")
      .map((r) => r.trim())
      .filter((r) => r !== "");
    const required =
      this.reflector.getAllAndOverride<string[] | undefined>(ROLES, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const header = req.headers["x-user-roles"];
    const held = new Set(
      (typeof header === "string" ? header : "")
        .split(",")
        .map((r) => r.trim()),
    );
    if (!required.every((r) => held.has(r))) {
      throw new ForbiddenException();
    }
    return true;
  }
}

// The authenticated caller the guard stored on the request.
export const Caller = createParamDecorator(
  (_: unknown, context: ExecutionContext): string =>
    context.switchToHttp().getRequest<CallerRequest>().caller ?? "",
);

// The regions the caller covers (none if absent; X-User-Region, comma-separated,
// stands in for a token claim).
export const CallerRegions = createParamDecorator(
  (_: unknown, context: ExecutionContext): string[] =>
    context.switchToHttp().getRequest<CallerRequest>().regions ?? [],
);
