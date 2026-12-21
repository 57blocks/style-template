"""Authentication and roles for the API, applied as router dependencies."""

from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import Depends, Header, HTTPException


async def require_caller(
    x_user_id: Annotated[str | None, Header(alias="X-User-Id")] = None,
) -> str:
    """The authenticated caller. X-User-Id stands in for a real auth scheme. As a
    router-level dependency it refuses every anonymous request with 401 before
    any endpoint runs; endpoints read it through Caller (FastAPI resolves it once)."""
    if not x_user_id:
        raise HTTPException(status_code=401, detail="unauthenticated")
    return x_user_id


Caller = Annotated[str, Depends(require_caller)]


ROLE_ADMIN = "admin"


def require_role(role: str) -> Callable[..., Awaitable[None]]:
    """A dependency refusing an authenticated caller without role with 403. Put it
    after require_caller; the spec lists the role in x-roles.
    X-User-Roles (comma-separated) stands in for the roles of a real auth scheme."""

    async def check(
        _caller: Annotated[str, Depends(require_caller)],
        x_user_roles: Annotated[str, Header(alias="X-User-Roles")] = "",
    ) -> None:
        if role not in {r.strip() for r in x_user_roles.split(",")}:
            raise HTTPException(status_code=403, detail="forbidden")

    return check


ROLE_SUPPORT = "support"


async def caller_regions(
    x_user_region: Annotated[str, Header(alias="X-User-Region")] = "",
) -> list[str]:
    """The regions the caller covers (none if absent). X-User-Region,
    comma-separated, stands in for a token claim."""
    return [r.strip() for r in x_user_region.split(",") if r.strip()]


Regions = Annotated[list[str], Depends(caller_regions)]
